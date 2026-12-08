import { isIP } from 'node:net';
import { parse as parseDomain } from 'tldts';
import { isSharedOrNonCompanyDomain } from '../discovery/shared-company-domains';

/**
 * 同站 HTTPS 跳转最大跳数（产品负责人 2026-12-08 决定）。
 * 与 `requestPublicHttp` 的 maxRedirects 硬上限（5）对齐；
 * 名录 robots 与制裁名单下载继续沿用 `PLATFORM_ROBOTS_REDIRECT_MAX`（3）。
 */
export const SAME_SITE_REDIRECT_MAX_HOPS = 5 as const;

/** RFC 2606 保留测试后缀（生产默认拒绝，仅线下测试显式开启）。 */
const RFC2606_TEST_SUFFIXES: ReadonlySet<string> = new Set(['example', 'test']);

let allowTestTldsInTests = false;

/**
 * 仅供线下验证脚本显式开启 RFC 2606 测试后缀（`.example` / `.test`）；
 * 生产环境（`NODE_ENV === 'production'`）恒不生效，默认关闭。
 */
export function setAllowTestTldsForTests(enabled: boolean): void {
  if (process.env.NODE_ENV === 'production') {
    allowTestTldsInTests = false;
    return;
  }
  allowTestTldsInTests = enabled;
}

function shouldAllowTestTlds(explicit?: boolean): boolean {
  if (explicit !== undefined) return explicit;
  return process.env.NODE_ENV !== 'production' && allowTestTldsInTests;
}

/**
 * 名称层本地/非公网主机判断（不复用连接器的 `isUnsafeSsrfHost`，避免 `/^\[?fd/iu` 误伤 `fd` 开头的正常公司域名）：
 * - IP 字面量（含带方括号的 IPv6 字面量）统一由 `isIP()` 拦截；
 * - 显式拦截 `localhost`、`.localhost`、`.local`、`.internal`；
 * - 真实 DNS 解析出的私网/ULA/CGNAT 地址拦截交给 `resolvePublicHttpUrl` / `net-guard`。
 */
export function isLocalOrNonPublicHostName(rawHost: string): boolean {
  const host = rawHost
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/gu, '')
    .replace(/\.+$/u, '');
  if (!host) return true;
  if (isIP(host) !== 0) return true;
  return (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host === 'local' ||
    host.endsWith('.local') ||
    host === 'internal' ||
    host.endsWith('.internal')
  );
}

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

function normalizeHostInput(hostOrUrl: string | URL): string | null {
  if (hostOrUrl instanceof URL) {
    return hostOrUrl.hostname.toLowerCase().replace(/\.+$/u, '') || null;
  }
  const trimmed = hostOrUrl.trim();
  if (!trimmed) return null;
  if (/^https?:\/\//iu.test(trimmed)) {
    const parsed = parseHttpUrl(trimmed);
    return parsed ? parsed.hostname.toLowerCase().replace(/\.+$/u, '') || null : null;
  }
  if (/[/?#@\s]/u.test(trimmed)) return null;
  const unwrapped = trimmed.toLowerCase().replace(/^\[|\]$/gu, '').replace(/\.+$/u, '');
  if (!unwrapped || unwrapped.startsWith('.') || unwrapped.includes('..')) return null;
  // Reject bare host:port strings and raw IPv6 literals cleanly.
  if (unwrapped.includes(':')) return null;
  return unwrapped;
}

function stripLeadingWww(host: string): string {
  return host.replace(/^www\./u, '');
}

/**
 * 按完整 PSL（含私有后缀段 `allowPrivateDomains: true`）与仓内共享平台清单
 * （`isSharedOrNonCompanyDomain`，覆盖 `DIRECTORY_WEBSITE_NOISE_DOMAINS` 及多租户建站/B2B 店铺平台）
 * 提取站点级可注册域：
 * - 普通独立企业域名返回 PSL 可注册域（使同站子域跳转可按可注册域跟随）；
 * - 落在共享/多租户平台（如 `*.myshopify.com`、`*.wordpress.com`、`*.business.site`、
 *   `*.mystrikingly.com`、`*.en.made-in-china.com`、`sites.google.com` 等）时，
 *   退回主机级比较（剥除单一前导 `www.`），只认同一主机和它的 `www.`，严禁跨租户合站；
 * - 拒绝 IP 字面量、`localhost`/`.local`/`.internal` 以及非 ICANN/Private PSL 伪后缀。
 */
export function registrableSiteDomain(
  hostOrUrl: string | URL,
  options: { readonly allowTestTlds?: boolean } = {},
): string | null {
  const normalized = normalizeHostInput(hostOrUrl);
  if (!normalized || !normalized.includes('.')) return null;
  if (isLocalOrNonPublicHostName(normalized)) return null;
  const parsed = parseDomain(normalized, { allowPrivateDomains: true });
  if (!parsed.domain || !parsed.publicSuffix) return null;
  const suffixAllowed =
    parsed.isIcann === true ||
    parsed.isPrivate === true ||
    (shouldAllowTestTlds(options.allowTestTlds) && RFC2606_TEST_SUFFIXES.has(parsed.publicSuffix));
  if (!suffixAllowed) return null;

  const domain = parsed.domain.toLowerCase();
  if (isSharedOrNonCompanyDomain(domain) || isSharedOrNonCompanyDomain(normalized)) {
    return stripLeadingWww(normalized);
  }
  return domain;
}

export interface CompanyWebsiteEvidenceOptions {
  /** 为 true 时仅放行 `https:`；默认兼容调用方在协议校验前的 `http:`/`https:` 检查。 */
  readonly requireHttps?: boolean;
  /**
   * 可选的公司已核实规范 origin 列表（仅限该公司 `web_origins` 中 `status === 'LIVE'` 的 primary 或 alternates）。
   * 仅放行与公司域名同可注册域、且主机与已核实 origin 相同（含其 `www.`）的页面。
   */
  readonly verifiedOrigins?: readonly string[];
  readonly allowTestTlds?: boolean;
}

/**
 * 证据归属口径（页面能不能算作这家公司的证据）：
 * - 必须是无凭据、无显式非默认端口的公网域名 URL（拒绝 IP / localhost / .local / .internal / 非 PSL 伪后缀）；
 * - 默认只认同一主机及其 `www.`（与 main 一致，不把未核实的兄弟子域如 `health.ucsd.edu` 归入 `be.ucsd.edu`）；
 * - 当传入该公司 `web_origins` 中已核实（LIVE）的 primary 或 alternates origin 时，一并放行对应主机（须同可注册域且隔离共享平台跨租户）。
 */
export function isCompanyWebsiteEvidenceUrl(
  url: string,
  domainOrHost: string,
  options: CompanyWebsiteEvidenceOptions = {},
): boolean {
  const parsed = parseHttpUrl(url);
  if (!parsed) return false;
  if (options.requireHttps && parsed.protocol !== 'https:') return false;
  if (parsed.port) return false;

  const siteHost = normalizeHostInput(domainOrHost);
  const pageHost = normalizeHostInput(parsed);
  if (!siteHost || !pageHost) return false;

  const siteReg = registrableSiteDomain(siteHost, options);
  const pageReg = registrableSiteDomain(pageHost, options);
  if (!siteReg || !pageReg) return false;

  if (stripLeadingWww(pageHost) === stripLeadingWww(siteHost)) {
    return true;
  }

  if (options.verifiedOrigins?.length && pageReg === siteReg) {
    for (const origin of options.verifiedOrigins) {
      const verified = parseHttpUrl(origin);
      if (!verified || verified.protocol !== 'https:' || verified.port) continue;
      const verifiedHost = normalizeHostInput(verified);
      if (!verifiedHost) continue;
      if (registrableSiteDomain(verifiedHost, options) !== siteReg) continue;
      if (stripLeadingWww(pageHost) === stripLeadingWww(verifiedHost)) {
        return true;
      }
    }
  }
  return false;
}

/** `isCompanyWebsiteEvidenceUrl` 别名，保持外部只读引用兼容。 */
export const isAdmittedCompanyWebsiteUrl = isCompanyWebsiteEvidenceUrl;

/**
 * 跳转跟随口径（判断一次跳转能不能跟随）：
 * - `fromUrl` 必须是 http/https、无凭据、无显式非默认端口；
 * - `toUrl` 必须是 https、无凭据、无显式非默认端口（拒绝 https -> http 降级与非默认端口如 `:8443`）；
 * - 两者按完整 PSL（含私有后缀段与共享平台主机级退回）解析出的站点域非空且相同。
 *
 * 本函数只做纯 URL 口径判定，不替代 SSRF/公网 IP 解析闸；每一跳仍须经过 `requestPublicHttp` 的 resolver。
 */
export function isAdmissibleSameSiteRedirect(
  fromUrl: string | URL,
  toUrl: string | URL,
  options: { readonly allowTestTlds?: boolean } = {},
): boolean {
  const from = parseHttpUrl(fromUrl);
  const to = parseHttpUrl(toUrl);
  if (!from || !to) return false;
  if (from.port || to.port) return false;
  if (to.protocol !== 'https:') return false;
  const fromDomain = registrableSiteDomain(from, options);
  const toDomain = registrableSiteDomain(to, options);
  return fromDomain !== null && fromDomain === toDomain;
}

export type SameSiteHttpsRewriteMode = 'robots' | 'page';

/**
 * 将同站 `http://` 跳转目标改写为 `https://` 目标（只改写，不发任何明文 HTTP 请求）：
 * - `fromUrl` 无显式非默认端口；`toUrl` 仅接受 `http:`、无凭据、默认端口 80（`port === ''`）或误配 `:443` 的目标；显式非默认端口（如 `:8080`）返回 `null`；
 * - 改写后的 `https://` 目标必须通过 `isAdmissibleSameSiteRedirect(fromUrl, upgraded)`；
 * - `mode === 'robots'`：固定改写为 `https://<host>/robots.txt`（避免裸域 301 到 `http://www.<域>` 丢路径）；
 * - `mode === 'page'`：保留原路径与查询串，剥离 fragment。
 *
 * 本函数只做纯 URL 改写与同站判定，不替代 SSRF/公网 IP 解析闸、robots 门禁与 Crawl-delay 预约。
 */
export function rewriteSameSiteHttpRedirectToHttps(
  fromUrl: string | URL,
  toUrl: string | URL,
  mode: SameSiteHttpsRewriteMode = 'page',
  options: { readonly allowTestTlds?: boolean } = {},
): string | null {
  const from = parseHttpUrl(fromUrl);
  const to = parseHttpUrl(toUrl);
  if (!from || !to || to.protocol !== 'http:') return null;
  if (from.port) return null;
  if (to.port && to.port !== '443') return null;
  const upgraded = new URL(to.href);
  upgraded.protocol = 'https:';
  upgraded.port = '';
  upgraded.hash = '';
  if (mode === 'robots') {
    upgraded.pathname = '/robots.txt';
    upgraded.search = '';
  }
  return isAdmissibleSameSiteRedirect(from, upgraded, options) ? upgraded.href : null;
}
