import { getDomain } from 'tldts';

/**
 * 同站 HTTPS 跳转最大跳数（产品负责人 2026-12-08 决定）。
 * 与 `requestPublicHttp` 的 maxRedirects 硬上限（5）对齐；
 * 名录 robots 与制裁名单下载继续沿用 `PLATFORM_ROBOTS_REDIRECT_MAX`（3）。
 */
export const SAME_SITE_REDIRECT_MAX_HOPS = 5 as const;

function parseHttpUrl(input: string | URL): URL | null {
  let parsed: URL | null;
  if (input instanceof URL) {
    parsed = input;
  } else if (typeof input === 'string') {
    parsed = URL.parse(input.trim());
  } else {
    return null;
  }
  if (!parsed) return null;
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.username || parsed.password) return null;
  if (!parsed.hostname || parsed.hostname.startsWith('.') || parsed.hostname.includes('..')) return null;
  return parsed;
}

/**
 * 按完整 PSL（含私有后缀段 `allowPrivateDomains: true`）提取站点级可注册域，
 * 使 `alice.github.io` / `bob.github.io`、`*.myshopify.com`、`*.wixsite.com`、
 * `*.s3.amazonaws.com` 等托管平台的不同租户子域被视为跨站，同时不改动既有
 * `registeredDomainForHost` 的默认口径。
 */
function registrableDomainWithPrivateSuffix(url: URL): string | null {
  const normalized = url.hostname.toLowerCase().replace(/\.+$/u, '');
  if (!normalized || !normalized.includes('.')) return null;
  const reg = getDomain(normalized, { allowPrivateDomains: true });
  return reg ? reg.toLowerCase() : null;
}

/**
 * 判断一次跳转是否满足「同注册域名 + 目标协议为 https」口径：
 * - `fromUrl` 必须是 http/https 且无凭据；
 * - `toUrl` 必须是 https 且无凭据（允许 http -> https 升级，拒绝 https -> http 降级与 http -> http 跨主机）；
 * - 两者按完整 PSL（含私有后缀段）解析出的可注册域非空且相同（拒绝跨站、托管平台跨租户、IP、非法主机）。
 *
 * 本函数只做纯 URL 口径判定，不替代 SSRF/公网 IP 解析闸；每一跳仍须经过 `requestPublicHttp` 的 resolver。
 */
export function isAdmissibleSameSiteRedirect(
  fromUrl: string | URL,
  toUrl: string | URL,
): boolean {
  const from = parseHttpUrl(fromUrl);
  const to = parseHttpUrl(toUrl);
  if (!from || !to) return false;
  if (to.protocol !== 'https:') return false;
  const fromDomain = registrableDomainWithPrivateSuffix(from);
  const toDomain = registrableDomainWithPrivateSuffix(to);
  return fromDomain !== null && fromDomain === toDomain;
}

export type SameSiteHttpsRewriteMode = 'robots' | 'page';

/**
 * 将同站 `http://` 跳转目标改写为 `https://` 目标（只改写，不发任何明文 HTTP 请求）：
 * - 仅接受 `http:`、无凭据、默认端口 80（`port === ''`）或误配 `:443` 的目标；显式非默认端口（如 `:8080`）返回 `null`；
 * - 改写后的 `https://` 目标必须通过 `isAdmissibleSameSiteRedirect(fromUrl, upgraded)`（同 PSL 注册域含私有后缀）；
 * - `mode === 'robots'`：固定改写为 `https://<host>/robots.txt`（避免裸域 301 到 `http://www.<域>` 丢路径）；
 * - `mode === 'page'`：保留原路径与查询串，剥离 fragment。
 *
 * 本函数只做纯 URL 改写与同站判定，不替代 SSRF/公网 IP 解析闸、robots 门禁与 Crawl-delay 预约。
 */
export function rewriteSameSiteHttpRedirectToHttps(
  fromUrl: string | URL,
  toUrl: string | URL,
  mode: SameSiteHttpsRewriteMode = 'page',
): string | null {
  const from = parseHttpUrl(fromUrl);
  const to = parseHttpUrl(toUrl);
  if (!from || !to || to.protocol !== 'http:') return null;
  if (to.port && to.port !== '443') return null;
  const upgraded = new URL(to.href);
  upgraded.protocol = 'https:';
  upgraded.port = '';
  upgraded.hash = '';
  if (mode === 'robots') {
    upgraded.pathname = '/robots.txt';
    upgraded.search = '';
  }
  return isAdmissibleSameSiteRedirect(from, upgraded) ? upgraded.href : null;
}
