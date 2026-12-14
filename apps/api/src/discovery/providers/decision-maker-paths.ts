import { chunkPageHtml } from '../page-person-contact-chunker';
import { captureCompanyContactNavigation } from '../../adapters/company-contact-navigation';
import { extractHttpFirstPageFromHtml } from '../../adapters/http-first-fetch';
/**
 * 决策人抓页多语种固定路径与 HTTP-first 快速探测辅助（Batch 1.4-D）：
 * 按公司国别/ccTLD 选出匹配语种的固定路径，对未在首页发现的盲猜路径先用轻量 `http.get`
 * 探测（400/404/410 与 401/403/429/robots 拒绝立刻跳过，200 且正文充足直接免开浏览器）。
 * 主机入口与 `www.` 归一化已统一收口至 `web-origin` 模块。
 */
import { inferCountryFromCcTld } from '../domain-country';
import { isPublicHttpTransportFailure } from '../../adapters/guarded-http';
import { findDomainCircuitBlockedError } from '../../adapters/robots-allowlist';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { isCrawlRateLimitDeferredError } from '../../execution-limits/crawl-rate-limit-fence';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import {
  classifyHttpGetHealthOutcome,
  isBreakerDomainBlockSignal,
  type BreakerDomainBlockReason,
  type SourceDomainHealthTracker,
} from '../source-domain-health';
import { resolveRuntimePacks } from '../pack-runtime-bridge';
import { extractStructuredTeamPageText } from './team-context-title';
import { websiteHtmlEmailLinks } from './website-mailbox';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';

/**
 * 按公司国别或明确 ccTLD 从声明式 Market Pack（Tier 1 30 国 + Tier 0 195 国基线）解析法定公示与团队页路径
 * （德/奥/瑞/意/西/法/比/荷/巴等存量路径 100% 兼容，同时覆盖捷克/日/韩/北欧/中东/亚太等全球市场）。
 */
export function fixedPathsForCompany(domain: string, country?: string | null): readonly string[] {
  const iso = (country ?? '').trim().toUpperCase() || inferCountryFromCcTld(domain) || '';
  return resolveRuntimePacks({ markets: iso ? [iso] : [] }).l2RoleHints.legalPagePaths;
}

export function stripHtmlToVisibleText(html: string): string {
  return extractStructuredTeamPageText(html);
}

export function httpFirstMinChars(env: NodeJS.ProcessEnv = process.env): number {
  const parsed = Number.parseInt((env.HTTP_FIRST_MIN_CHARS ?? '').trim(), 10);
  return Number.isSafeInteger(parsed) && parsed >= 100 && parsed <= 5000 ? parsed : 300;
}

// Keep a cursor into the assembled text. HTML byte offsets cannot be used to resume decoded text.
export function peoplePageText(html: string, url: string, markdown = '') {
  const bounded = html.slice(0, 3_000_000).replace(/[ \t]{128,}/gu, ' ');
  const visible = stripHtmlToVisibleText(bounded);
  const sections = new Set<string>();
  try {
    const { atomicBlocks } = chunkPageHtml({ pageId: 'page', pageUrl: url, html: bounded });
    for (const b of atomicBlocks) {
      if (b.isDocumentFooter || (!b.nameElementTexts?.length && !b.tableHeader &&
          !b.signalSummary.hasEmail && !b.signalSummary.hasPhoneOrExt && !b.blockKind.includes('json'))) continue;
      const text = [b.tableHeader, b.verbatimText].filter(Boolean).join('\n');
      if (!visible.includes(text) || visible.length > 30_000) sections.add(text);
    }
  } catch { /* Preserve the original readable page when structured extraction fails. */ }
  if (visible) sections.add(visible);
  if (markdown && !visible.includes(markdown)) sections.add(markdown);
  const assembled = [...sections].join('\n\n');
  return {
    text: assembled.slice(0, 30_000),
    truncatedChars: Math.max(0, assembled.length - 30_000),
    ...(assembled.length > 30_000 ? { nextOffset: 30_000 } : {}),
  };
}

export type GuessedPageProbeResult =
  | { kind: 'text'; text: string; html?: string; truncatedChars?: number; nextOffset?: number; finalUrl?: string }
  | { kind: 'skip_not_found' }
  | { kind: 'blocked'; blockSignal?: BreakerDomainBlockReason | 'rate_limit' }
  | { kind: 'fallback_browser'; finalUrl?: string };

/**
 * 从 `/sitemap.xml` 提取同站人物页 URL（线性扫描 `<loc>...</loc>`，免回溯正则），
 * 按人物页优先级排序返回最多 4 条真实站点路径，避免在 JS 导航站点上盲猜 404。
 */
export function extractPeopleUrlsFromSitemapXml(
  xml: string,
  host: string,
  scoreUrl: (url: string) => number,
  verifiedOrigins?: readonly string[],
): Array<{ url: string; w: number }> {
  const normalizedRoot = host.trim().toLowerCase().replace(/^www\./u, '');
  if (!normalizedRoot || !xml) return [];
  const bounded = xml.slice(0, 500_000);
  const lower = bounded.toLowerCase();
  const seen = new Set<string>();
  const matches: Array<{ url: string; w: number }> = [];
  let cursor = 0;
  while (cursor < bounded.length) {
    const start = lower.indexOf('<loc>', cursor);
    if (start === -1) break;
    const end = lower.indexOf('</loc>', start + 5);
    if (end === -1) break;
    cursor = end + 6;
    const raw = bounded.slice(start + 5, end).trim();
    if (!raw || raw.length > 512) continue;
    try {
      const parsed = new URL(raw);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if (!/^\?lang=[a-z]{2}(?:-[a-z]{2})?$/iu.test(parsed.search)) parsed.search = '';
      parsed.hash = '';
      const cleanUrl = parsed.toString();
      if (!isCompanyWebsitePageUrl(cleanUrl, normalizedRoot, verifiedOrigins)) continue;
      const w = scoreUrl(cleanUrl);
      if (w <= 0) continue;
      const dedupeKey = cleanUrl.toLowerCase().replace(/^https?:\/\/(www\.)?/u, '').replace(/\/$/u, '');
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      matches.push({ url: cleanUrl, w });
    } catch {
      /* ignore malformed <loc> */
    }
  }
  matches.sort((a, b) => b.w - a.w);
  return matches.slice(0, 4);
}

/** 轻量读取 `/sitemap.xml`（或 robots 宣告的 sitemap）补齐真实人物页路径（404/非 XML 时静默返回空数组）。 */
export async function probeSitemapPeopleUrls(
  broker: ExecutionBroker,
  hostOrOrigin: string,
  toolCtx: ToolContext,
  scoreUrl: (url: string) => number,
  options?: {
    readonly companyDomain?: string;
    readonly sitemapUrls?: readonly string[];
    readonly verifiedOrigins?: readonly string[];
    readonly domainHealth?: SourceDomainHealthTracker;
    readonly onBlocked?: (signal: BreakerDomainBlockReason) => void;
  },
): Promise<Array<{ url: string; w: number }>> {
  const parsedOrigin = hostOrOrigin.startsWith('https://')
    ? URL.parse(hostOrOrigin)?.origin
    : `https://${hostOrOrigin}`;
  if (!parsedOrigin) return [];
  const domain = options?.companyDomain ?? new URL(parsedOrigin).hostname;
  if (options?.domainHealth?.isDomainBlocked(domain)) return [];
  const sitemapUrl =
    options?.sitemapUrls?.find((u) => {
      const parsed = URL.parse(u);
      return Boolean(parsed && parsed.protocol === 'https:' && parsed.origin === parsedOrigin);
    }) ?? `${parsedOrigin}/sitemap.xml`;
  try {
    const res = await broker.invoke<
      { url: string; respectRobots?: true },
      { status?: number; ok?: boolean; text?: string; finalUrl?: string; blocked?: string }
    >('http.get', { url: sitemapUrl, ...(toolCtx.signal ? { respectRobots: true } : {}) }, toolCtx);
    const status = res.data?.status ?? 0;
    const outcome = classifyHttpGetHealthOutcome({
      status,
      ok: res.data?.ok,
      blocked: res.data?.blocked,
      html: res.data?.text,
      url: res.data?.finalUrl || sitemapUrl,
    });
    if (outcome.blockSignal === 'rate_limit') {
      options?.domainHealth?.recordAttempt(domain, outcome);
      return [];
    }
    if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
      options?.domainHealth?.recordAttempt(domain, outcome);
      options?.onBlocked?.(outcome.blockSignal);
      return [];
    }
    if (res.data?.blocked || status < 200 || status >= 300 || !res.data?.text) return [];
    return extractPeopleUrlsFromSitemapXml(
      res.data.text,
      domain,
      scoreUrl,
      options?.verifiedOrigins,
    );
  } catch (err) {
    if (isCrawlRateLimitDeferredError(err)) {
      options?.domainHealth?.recordRateLimit(domain, err.nextRetryAtMs, err.httpStatus, err.attempt);
      return [];
    }
    if (findDomainCircuitBlockedError(err)) return [];
    if (!isPublicHttpTransportFailure(err) && isExecutionControlError(err)) throw err;
    return [];
  }
}

/**
 * 对固定路径盲猜页先走轻量 `http.get`：
 *  - HTTP 400/404/410 明确不存在 → 直接跳过，绝不送进无头浏览器空耗数十秒；
 *  - HTTP 401/403/429 或 WAF/验证码/登录墙或 robots 拒绝 → 立即停止，绝不回退浏览器重试；
 *  - HTTP 200 且剥离 HTML 后正文 ≥ HTTP_FIRST_MIN_CHARS → 直接使用，免开浏览器；
 *  - 薄 JS 壳 → 回退 `crawl4ai.render` / `crawl4ai.fetch`。
 */
export async function probeGuessedPeoplePageHttpFirst(
  broker: ExecutionBroker,
  url: string,
  toolCtx: ToolContext,
  useNavigationRecipe = false,
  options?: {
    readonly companyDomain?: string;
    readonly verifiedOrigins?: readonly string[];
    readonly domainHealth?: SourceDomainHealthTracker;
    readonly onBlocked?: (signal: BreakerDomainBlockReason) => void;
  },
): Promise<GuessedPageProbeResult> {
  const targetDomain = options?.companyDomain ?? new URL(url).hostname;
  if (options?.domainHealth?.isDomainBlocked(targetDomain)) {
    return { kind: 'blocked', blockSignal: options.domainHealth.domainBlockReason(targetDomain) };
  }
  try {
    const res = await broker.invoke<
      { url: string; respectRobots?: true },
      { status?: number; ok?: boolean; text?: string; finalUrl?: string; blocked?: string }
    >('http.get', { url, ...(toolCtx.signal ? { respectRobots: true } : {}) }, toolCtx);
    const status = res.data?.status ?? 0;
    const outcome = classifyHttpGetHealthOutcome({
      status,
      ok: res.data?.ok,
      blocked: res.data?.blocked,
      html: res.data?.text,
      url: res.data?.finalUrl || url,
    });
    if (outcome.blockSignal === 'rate_limit') {
      options?.domainHealth?.recordAttempt(targetDomain, outcome);
      return { kind: 'blocked', blockSignal: 'rate_limit' };
    }
    if (isBreakerDomainBlockSignal(outcome.blockSignal)) {
      options?.domainHealth?.recordAttempt(targetDomain, outcome);
      options?.onBlocked?.(outcome.blockSignal);
      return { kind: 'blocked', blockSignal: outcome.blockSignal };
    }
    if (res.data?.blocked === 'robots_disallowed' || status === 400 || status === 404 || status === 410) {
      return { kind: 'skip_not_found' };
    }
    if (res.data?.blocked) {
      return { kind: 'skip_not_found' };
    }
    if (status >= 200 && status < 300) {
      if (
        !res.data.finalUrl ||
        !isCompanyWebsitePageUrl(res.data.finalUrl, targetDomain, options?.verifiedOrigins)
      ) {
        return { kind: 'fallback_browser' };
      }
      const rawHtml = (res.data.text ?? '').slice(0, 3_000_000);
      const htmlForText = rawHtml.replace(/[ \t]{128,}/gu, ' ');
      const isHtml = /<(?:html|body|head|!doctype|div|p|section|article|main|a\b)/iu.test(rawHtml.slice(0, 65_536));
      if (useNavigationRecipe) {
        const page = extractHttpFirstPageFromHtml(htmlForText, res.data.finalUrl, { captureNavigation: captureCompanyContactNavigation });
        if (page) return { kind: 'text', ...peoplePageText(rawHtml, res.data.finalUrl, page.markdown),
          finalUrl: res.data.finalUrl, ...(isHtml ? { html: rawHtml } : {}) };
      }
      const prepared = peoplePageText(htmlForText, res.data.finalUrl);
      const visible = prepared.text;
      if (visible.length >= httpFirstMinChars()) {
        const host = new URL(res.data.finalUrl).hostname.replace(/^www\./iu, '');
        const mailto = websiteHtmlEmailLinks(rawHtml, host).join('\n');
        const text = mailto ? (visible + '\n\n' + mailto).slice(0, 30_000) : visible;
        return { kind: 'text', ...prepared, text, finalUrl: res.data.finalUrl, ...(isHtml ? { html: rawHtml } : {}) };
      }
      const seedParsed = URL.parse(url);
      const finalParsed = URL.parse(res.data.finalUrl);
      const canReuseFinalUrl = Boolean(
        seedParsed &&
        finalParsed &&
        !seedParsed.search &&
        (finalParsed.pathname !== '/' || seedParsed.pathname === '/'),
      );
      return canReuseFinalUrl
        ? { kind: 'fallback_browser', finalUrl: res.data.finalUrl }
        : { kind: 'fallback_browser' };
    }
    return { kind: 'fallback_browser' };
  } catch (err) {
    if (isCrawlRateLimitDeferredError(err)) {
      options?.domainHealth?.recordRateLimit(targetDomain, err.nextRetryAtMs, err.httpStatus, err.attempt);
      return { kind: 'blocked', blockSignal: 'rate_limit' };
    }
    if (findDomainCircuitBlockedError(err)) {
      return { kind: 'blocked', blockSignal: options?.domainHealth?.domainBlockReason(targetDomain) };
    }
    if (err instanceof ToolPolicyDenied) {
      return { kind: 'skip_not_found' };
    }
    if (!isPublicHttpTransportFailure(err) && isExecutionControlError(err)) throw err;
    return { kind: 'fallback_browser' };
  }
}
