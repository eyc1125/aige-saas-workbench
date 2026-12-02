/**
 * 证书续签「闭环」（宝塔只负责签发，剩下两步由我们兜住）
 * ==================================================================
 * 【为什么需要它 —— 真实踩过的坑（2026-12-02 admin.koyca 证书过期）】
 *   在面板点「一键续签」失败，宝塔原话分两层：
 *     ① 「当前项目的服务（Nginx）配置文件被修改不支持文件验证」
 *        → 站点 vhost 被人工改过，缺少宝塔要求的
 *          `include .../nginx/well-known/<站点>.conf;` + `#error_page 404/404.html;`
 *     ② 「配置强制HTTPS后无法使用【文件验证】的方式申请证书」
 *        → 补上 ① 之后才走「lua/if 注入」模式；没走这个模式时宝塔会直接拒绝强制 HTTPS 的站点
 *   还有第三层：签发成功后宝塔把证书写进 `vhost/letsencrypt/<站点>/`，
 *   但**没有部署**到站点 nginx 实际指向的 `vhost/cert/<站点>/`
 *   （同样因为配置不是宝塔标准模板）→ 表面"申请成功"，浏览器仍然报证书过期。
 *
 * 【所以这里做三件事】
 *   1. 续签失败且是「配置类」错误 → 自动补齐 ACME 注入配置（带备份 + nginx -t + reload，失败回滚）
 *   2. 再重试一次签发
 *   3. 签发成功后，把新证书部署到站点配置实际引用的路径并 reload
 *
 * ⚠️ 只动**该站点自己的** vhost 与证书文件，改前一律备份；nginx -t 不过就回滚。
 */
'use strict';

const hostExec = require('./hostExec');
const baotaService = require('./baota');

/** 站点名白名单：证书路径是拼接出来的，必须挡住 / \ .. 之类 */
const SITE_RE = /^[a-zA-Z0-9][a-zA-Z0-9.\-_]*$/;

function assertSite(siteName) {
  const s = String(siteName || '').trim();
  if (!SITE_RE.test(s) || s.includes('..')) {
    throw Object.assign(new Error(`站点名不合法：${siteName}`), { expected: true, status: 400 });
  }
  return s;
}

/** 宝塔「配置类」错误：这类才值得自动修，网络/额度类错误不要乱动配置 */
function isAcmeConfigError(message) {
  return /不支持文件验证|强制HTTPS后无法使用|配置文件被修改/.test(String(message || ''));
}

/**
 * 补齐 ACME 注入配置。
 * @returns {Promise<{changed:boolean, output:string}>}
 */
async function repairAcmeConfig(siteName) {
  const site = assertSite(siteName);

  const script = `
set -u
SITE=${site}
CONF=/www/server/panel/vhost/nginx/$SITE.conf
WELL=/www/server/panel/vhost/nginx/well-known/$SITE.conf
TPL=/www/server/panel/vhost/nginx/well-known/120.53.102.56.conf
NGINX=/www/server/nginx/sbin/nginx

[ -f "$CONF" ] || { echo NO_CONF; exit 2; }
if grep -q "well-known/$SITE.conf" "$CONF"; then echo ALREADY; exit 0; fi

BAK="$CONF.bak.aige-$(date +%Y%m%d%H%M%S)"
cp -a "$CONF" "$BAK" || { echo BACKUP_FAIL; exit 3; }

if [ ! -f "$WELL" ]; then
  if [ -f "$TPL" ]; then cp -a "$TPL" "$WELL" && chmod 600 "$WELL"; else echo NO_TPL; exit 4; fi
fi

awk -v site="$SITE" '
  { print }
  !done && $0 ~ ("server_name[[:space:]]+" site ";") {
    print ""
    print "    # ACME 注入（艾哥 SaaS 工作台自动补，2026-12-02）"
    print "    include /www/server/panel/vhost/nginx/well-known/" site ".conf;"
    print "    #error_page 404/404.html;"
    done=1
  }
' "$CONF" > "$CONF.aige.tmp" || { echo AWK_FAIL; exit 5; }
cat "$CONF.aige.tmp" > "$CONF"
rm -f "$CONF.aige.tmp"

if ! "$NGINX" -t >/dev/null 2>&1; then
  cp -a "$BAK" "$CONF"
  echo NGINX_TEST_FAIL
  exit 6
fi

"$NGINX" -s reload >/dev/null 2>&1 || true
echo REPAIRED
`.trim();

  const r = await hostExec.run({ command: script, cwd: '/www/wwwroot', timeoutSeconds: 90 });
  const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  return { changed: /REPAIRED/.test(output), output };
}

/**
 * 签发成功后，把 `vhost/letsencrypt/<站点>/` 的新证书部署到站点 nginx 实际引用的路径。
 * 不做这一步，宝塔会「申请成功」但站点仍用旧证书（本次踩坑的第三层）。
 */
async function deployCertIfNeeded(siteName) {
  const site = assertSite(siteName);

  const script = `
set -u
SITE=${site}
CONF=/www/server/panel/vhost/nginx/$SITE.conf
SRC=/www/server/panel/vhost/letsencrypt/$SITE/fullchain.pem
SRCKEY=/www/server/panel/vhost/letsencrypt/$SITE/privkey.pem
NGINX=/www/server/nginx/sbin/nginx

[ -f "$CONF" ] || { echo NO_CONF; exit 2; }
[ -f "$SRC" ] || { echo NO_NEW_CERT; exit 0; }

DST=$(grep -m1 -E '^[[:space:]]*ssl_certificate[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
DSTKEY=$(grep -m1 -E '^[[:space:]]*ssl_certificate_key[[:space:]]' "$CONF" | awk '{print $2}' | tr -d ';')
[ -n "$DST" ] || { echo NO_SSL_LINE; exit 0; }

if cmp -s "$SRC" "$DST" 2>/dev/null; then echo SAME; exit 0; fi

cp -a "$DST" "$DST.bak.aige-$(date +%Y%m%d%H%M%S)" 2>/dev/null || true
cp -f "$SRC" "$DST" || { echo COPY_FAIL; exit 3; }
if [ -n "$DSTKEY" ] && [ -f "$SRCKEY" ]; then
  cp -a "$DSTKEY" "$DSTKEY.bak.aige-$(date +%Y%m%d%H%M%S)" 2>/dev/null || true
  cp -f "$SRCKEY" "$DSTKEY" && chmod 600 "$DSTKEY"
fi

if ! "$NGINX" -t >/dev/null 2>&1; then echo NGINX_TEST_FAIL; exit 4; fi
"$NGINX" -s reload >/dev/null 2>&1 || true
echo DEPLOYED:$DST
`.trim();

  const r = await hostExec.run({ command: script, cwd: '/www/wwwroot', timeoutSeconds: 90 });
  const output = `${r.stdout || ''}${r.stderr || ''}`.trim();
  return { deployed: /DEPLOYED:/.test(output), output };
}

/**
 * 续签一个站点：签发 → （失败则修配置重试）→ 部署新证书。
 * @param {string} siteName
 * @param {object} [opts] { domains }
 */
async function renewSite(siteName, opts = {}) {
  const site = assertSite(siteName);
  const baota = baotaService.createClient();
  const notes = [];

  let result;
  try {
    result = await baota.applyLetsEncrypt({ siteName: site, domains: opts.domains });
  } catch (err) {
    if (!isAcmeConfigError(err.message)) throw err;

    // 配置类错误 → 自动补齐 ACME 注入后再试一次
    const fixed = await repairAcmeConfig(site);
    if (!fixed.changed) {
      throw Object.assign(
        new Error(
          `${err.message}（自动修复站点 ACME 配置也没成功：${fixed.output || '未知原因'}）`
        ),
        { expected: true, status: 502 }
      );
    }
    notes.push('已自动补齐站点的 ACME 验证配置');
    result = await baota.applyLetsEncrypt({ siteName: site, domains: opts.domains });
  }

  // 宝塔只签发不部署时，这里补上
  const deployed = await deployCertIfNeeded(site);
  if (deployed.deployed) notes.push('新证书已部署到站点并重载 Nginx');

  return {
    siteName: site,
    ok: true,
    message: `${result.message || '证书已重新签发'}${notes.length ? `；${notes.join('；')}` : ''}`,
    repaired: notes.length > 0,
  };
}

module.exports = { renewSite, repairAcmeConfig, deployCertIfNeeded, isAcmeConfigError };
