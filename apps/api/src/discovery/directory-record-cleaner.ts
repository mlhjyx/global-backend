import { canonicalDomain } from './canonical-domain';
import { isContactFreeText } from './raw-source-provider-normalizer';
/**
 * 名录抽取结果数据清洗与跨名录去重模块（directory → raw_source_record → canonical_company）。
 *
 * 纯函数无 IO：
 *  1. 公司名规范化（去列表编号前缀、会员等级/赞助商/CTA 后缀标签、排版与尾标点规范化）；
 *  2. 剔除协会自身、赞助商、导航栏/页脚/按钮及基础设施噪声条目；
 *  3. 官网域名规范化（剥离 tracking 参数与无效路径，拦截非 HTTP 协议/IP/社媒/CDN/来源站自身域名）；
 *  4. 按抽取位置或名录所属国回填缺失 ISO2 国别（泛欧名录不猜国）；
 *  5. 跨名录同域名 / 同规范公司名去重（有域名记录优先升级并补齐缺失国别，保持 lineage 归属一致）。
 */
import {
  associationDirectoryCountryIso,
  findAssociationDirectoryByDomain,
} from './association-directory-catalog';
import { normalizeCompanyNameTypography } from './company-name-format';
import { normalizeCountryValue } from './company-normalization';
import { normalizeCompanyName, normalizeDomain } from './identity';
import type { ProviderCompanyRecord } from './provider-contract';

/** 名录里绝非目标公司官网的社媒/电商/建站/CDN/分析噪声域。 */
export const DIRECTORY_WEBSITE_NOISE_DOMAINS: readonly string[] = Object.freeze([
  'propakasia.com', 'wikipedia.org', 'youtube.com', 'youtu.be', 'facebook.com', 'fb.com',
  'linkedin.com', 'instagram.com', 'x.com', 'twitter.com', 'xing.com',
  'tiktok.com', 'bsky.app', 'threads.net', 'pinterest.com', 'vimeo.com',
  'amazon.com', 'ebay.com', 'alibaba.com', 'aliexpress.com', 'made-in-china.com',
  'globalsources.com', 'indiamart.com', 'yelp.com', 'trustpilot.com',
  'indeed.com', 'stepstone.de', 'google.com', 'goo.gl', 'gstatic.com',
  'googleapis.com', 'googletagmanager.com', 'google-analytics.com',
  'wordpress.org', 'wordpress.com', 'wp.me', 'wp.com', 'elementor.com',
  'w3.org', 'gmpg.org', 'browsehappy.com', 'gravatar.com', 'cloudflare.com',
  'cookiebot.com', 'cookiedatabase.org', 'iubenda.com', 'typekit.net',
  'fontawesome.com', 'bootstrapcdn.com', 'jsdelivr.net', 'cdnjs.cloudflare.com',
  'unpkg.com', 'cleantalk.org', 'hubspot.com', 'wixstatic.com',
  'squarespace.com', 'squarespace-cdn.com', 'sharepoint.com', 'paypal.com',
  'wa.me', 't.me', 'zoom.us', 'mailchimp.com', 'typeform.com',
]);
const DIRECTORY_WEBSITE_NOISE_DOMAIN_SET: ReadonlySet<string> = new Set(DIRECTORY_WEBSITE_NOISE_DOMAINS);

/** 常见外链追踪参数前缀/键名（解析 URL 时剥离）。 */
const TRACKING_QUERY_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|yclid|mc_cid|mc_eid|ref|ref_src|referrer|source|trk|tracking|_ga|_gl|hsCtaTracking|hsmi|_hsenc|_hsmi|__hsfp|__hssc|__hstc)$/iu;

/** 明显非公司官网主页/介绍页的无效资源或跳转路径。 */
const INVALID_WEBSITE_PATH_RE =
  /(?:\.(?:pdf|png|jpe?g|gif|svg|webp|ico|css|js|zip|docx?|xlsx?|pptx?)$|\/(?:wp-admin|wp-login\.php|wp-content\/uploads|intent\/tweet|sharer(?:\.php)?|share\.php|404)(?:\/|$))/iu;

const VALID_PUBLIC_DOMAIN_RE =
  /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,24}$/u;

/** 列表编号或项目符号前缀（如 "1. ", "12) ", "• ", "- ", "#12 - "）。 */
const LIST_ITEM_PREFIX_RE = /^(?:(?:#?\d{1,4}\s*[.)\-–—:]\s+)|(?:[•·▪▫▸►‣⁃\-*+]+\s+))/u;

/** 括号或分隔符包裹的会员等级/赞助商/按钮尾注（仅剥离明确标签，不误伤正常公司名）。 */
const MEMBER_BADGE_SUFFIX_RE =
  /(?:\s*[[(]\s*(?:(?:gold|silver|bronze|platinum|diamond|executive|premium|standard|essential|small business|corporate|founding|associate|full|ordinary|honorary|startup|start-up)\s+)?(?:member|partner|sponsor|supporter|exhibitor|verified|certified)\s*[\])]|\s*[-–—|]\s*(?:visit\s+website|view\s+profile|read\s+more|learn\s+more|more\s+info|website|(?:gold|silver|bronze|platinum|diamond|principal|media|event)\s+(?:sponsor|partner|supporter)|(?:executive|premium|standard|essential|small business|corporate|founding)\s+member))\s*$/iu;

/** 导航栏/页脚/赞助商/CTA 精确短语（规范化为小写单空格后匹配）。 */
const NOISE_EXACT_NAMES: ReadonlySet<string> = new Set([
  'home', 'homepage', 'start', 'startseite', 'ana sayfa', 'inicio', 'início',
  'about', 'about us', 'over ons', 'über uns', 'ueber uns', 'quem somos', 'hakkımızda',
  'contact', 'contact us', 'kontakt', 'iletisim', 'iletişim', 'contato', 'contatti',
  'members', 'our members', 'all members', 'current members', 'member directory',
  'members directory', 'business member directory', 'industry directory', 'directory',
  'mitglieder', 'unsere mitglieder', 'mitgliedersuche', 'mitgliederbereich', 'mitglied werden',
  'leden', 'alle leden', 'onze leden', 'lid worden', 'deelnemers',
  'associados', 'nossos associados', 'associadas', 'associe-se', 'portal do associado',
  'üyeler', 'üyelerimiz', 'kurumsal üyeler', 'küme üyelerimiz', 'üyelik', 'üye girişi',
  'sponsors', 'our sponsors', 'partners', 'our partners', 'media partners', 'supporters',
  'gold sponsor', 'silver sponsor', 'bronze sponsor', 'platinum sponsor', 'diamond sponsor',
  'platinum partner', 'gold partner', 'media partner', 'strategic partner', 'event sponsor',
  'become a member', 'join us', 'join today', 'apply now', 'membership', 'membership benefits',
  'member login', 'login', 'log in', 'sign in', 'register', 'my account', 'member area',
  'privacy', 'privacy policy', 'cookie policy', 'cookies', 'terms', 'terms of use',
  'terms and conditions', 'legal', 'legal notice', 'disclaimer', 'impressum', 'datenschutz',
  'visit website', 'website', 'visitar site', 'read more', 'learn more', 'view more',
  'view profile', 'more info', 'show all', 'filter', 'search', 'reset', 'clear',
  'next', 'next page', 'previous', 'previous page', 'back to top', 'skip to content',
  'skip to main content', 'download pdf', 'pdf download', 'news', 'events', 'blog',
  'careers', 'jobs', 'press', 'board of directors', 'working groups', 'committees',
  'facebook', 'linkedin', 'twitter', 'instagram', 'youtube', 'xing', 'tiktok', 'whatsapp',
]);

/** 赞助商/导航/CTA 整条模式（仅当整条名称都是这类标签时剔除，避免误伤真公司名）。 */
const NOISE_NAME_PATTERN_RE =
  /^(?:(?:gold|silver|bronze|platinum|diamond|principal|founding|strategic|official|media|event|premium|corporate)\s+(?:sponsors?|partners?|supporters?|patrons?|members?)|(?:become|join)\s+(?:a\s+)?member|visit\s+(?:our\s+)?website|click\s+here|page\s+\d+(?:\s+of\s+\d+)?|showing\s+\d+|filter\s+by\b|sort\s+by\b|search\s+for\b|skip\s+to\b|all\s+rights\s+reserved|copyright\s+©?)/iu;

const MAX_CLEAN_NAME_BYTES = 160;
const MAX_CLEAN_NAME_WORDS = 16;

function isNoiseHost(host: string): boolean {
  let cur = host;
  while (cur) {
    if (DIRECTORY_WEBSITE_NOISE_DOMAIN_SET.has(cur)) return true;
    const dot = cur.indexOf('.');
    if (dot < 0) break;
    cur = cur.slice(dot + 1);
  }
  return false;
}

const SOURCE_OWN_DOMAINS_CACHE = new Map<string, readonly string[]>();

function ownDomainsForSource(sourceDirectoryDomain: string): readonly string[] {
  const cached = SOURCE_OWN_DOMAINS_CACHE.get(sourceDirectoryDomain);
  if (cached) return cached;
  const source = normalizeDomain(sourceDirectoryDomain);
  if (!source) return [];
  const entry = findAssociationDirectoryByDomain(source);
  const list = entry ? [entry.domain, ...(entry.selfRelatedDomains ?? [])] : [source];
  if (SOURCE_OWN_DOMAINS_CACHE.size >= 512) SOURCE_OWN_DOMAINS_CACHE.clear();
  SOURCE_OWN_DOMAINS_CACHE.set(sourceDirectoryDomain, list);
  return list;
}

function isSourceHost(host: string, sourceDirectoryDomain?: string): boolean {
  if (!sourceDirectoryDomain) return false;
  const ownDomains = ownDomainsForSource(sourceDirectoryDomain);
  for (let i = 0; i < ownDomains.length; i += 1) {
    const d = ownDomains[i]!;
    if (host === d || host.endsWith(`.${d}`)) return true;
  }
  return false;
}

/**
 * 规范化名录抽取的公司名：
 *  - 剥离列表编号前缀、会员等级/赞助商/CTA 尾注；
 *  - 套用全局排版归一（去 ™/®/引号、折叠破折号与空白、NFKC）；
 *  - 清理尾随孤立标点（`,`、`;`、`|`、`-`）；
 *  - 过短（<2 字符）、纯数字/符号或超界返回 null。
 */
export function cleanDirectoryCompanyName(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw.trim();
  if (!cleaned) return null;
  cleaned = cleaned
    .replace(LIST_ITEM_PREFIX_RE, '')
    .replace(/[-–—|:;,\s]+$/u, '')
    .trim();
  // 连续剥离多层尾部徽章（如 "Acme Solar (Gold Member) | Visit Website"）
  for (let pass = 0; pass < 3; pass += 1) {
    const next = cleaned
      .replace(MEMBER_BADGE_SUFFIX_RE, '')
      .replace(/[-–—|:;,\s]+$/u, '')
      .trim();
    if (next === cleaned) break;
    cleaned = next;
  }
  cleaned = normalizeCompanyNameTypography(cleaned)
    .replace(/^[-–—|:;,.\s]+/u, '')
    .replace(/[-–—|:;,\s]+$/u, '')
    .trim();
  if (cleaned.length < 2) return null;
  if (!/\p{L}/u.test(cleaned)) return null;
  if (
    Buffer.byteLength(cleaned, 'utf8') > MAX_CLEAN_NAME_BYTES ||
    cleaned.split(/\s+/u).length > MAX_CLEAN_NAME_WORDS
  ) {
    return null;
  }
  return cleaned;
}

/**
 * 规范化名录抽取的公司官网域名：
 *  - 拒绝非 http(s) 协议（mailto:/tel:/javascript:/data:/file:）、带认证信息、IP/localhost；
 *  - 剥离 tracking query（utm_* / fbclid / gclid / ref 等）与锚点；
 *  - 拦截明显无效资源路径（.pdf/.png/wp-admin/sharer 等）；
 *  - 拦截社媒/CDN/建站噪声域及名录来源协会自身域名；
 *  - 返回小写、无 www.、无尾点的规范主域名。
 */
export function normalizeDirectoryWebsiteDomain(
  rawWebsite?: string | null,
  sourceDirectoryDomain?: string,
): string | null {
  if (typeof rawWebsite !== 'string') return null;
  const trimmed = rawWebsite.trim().replace(/^[<("'\s]+|[>)"'\s]+$/gu, '');
  if (!trimmed) return null;
  if (/^(?:mailto|tel|javascript|data|ftp|file|sms|whatsapp):/iu.test(trimmed)) {
    return null;
  }
  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  let parsed: URL;
  try {
    parsed = new URL(withScheme);
  } catch {
    return null;
  }
  if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:') || parsed.username || parsed.password || parsed.port) {
    return null;
  }
  // 剥离 tracking 参数与 hash，便于统一检查剩余路径合法性
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING_QUERY_RE.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hash = '';
  if (INVALID_WEBSITE_PATH_RE.test(parsed.pathname)) {
    return null;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./u, '').replace(/\.+$/u, '');
  if (!VALID_PUBLIC_DOMAIN_RE.test(host)) return null;
  if (isNoiseHost(host) || isSourceHost(host, sourceDirectoryDomain)) return null;
  return host;
}

/** Recover a member-name hyperlink even when the extractor omitted the website.
 * Generic "Visit Website" links need an extractor binding and a host present on the page.
 * An ambiguous name or an email domain alone is never a website.
 */
export function directoryMemberWebsites(markdown: string, sourceDomain: string, memberNames: readonly string[]) {
  const nameKey = (name: string) => name.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
  const names = new Set(memberNames.map(nameKey));
  const byName = new Map<string, Set<string>>();
  const seen = new Set<string>();
  let card: string | undefined;
  for (const line of markdown.split('\n')) {
    const heading = /^#{1,6}\s+(.+)/u.exec(line)?.[1]?.trim();
    if (heading && !/^(?:website|contact details)$/iu.test(heading)) {
      const key = nameKey(heading);
      card = names.has(key) ? key : undefined;
    }
    for (const match of line.matchAll(/\[([^\]\n]{1,200})\]\((https?:\/\/[^\s)]+)\)/giu)) {
      const domain = normalizeDirectoryWebsiteDomain(match[2], sourceDomain);
      if (!domain) continue;
      seen.add(domain);
      const label = nameKey(match[1]!);
      const key = names.has(label) ? label : /^(?:visit (?:our )?website|website)$/iu.test(label) ? card : undefined;
      if (!key) continue;
      const matches = byName.get(key) ?? new Set<string>();
      matches.add(domain);
      byName.set(key, matches);
    }
    for (const match of line.matchAll(/(?<![\w@./-])(?:https?:\/\/)?((?:[a-z0-9-]+\.)+[a-z]{2,})(?![\w@.-])/giu)) {
      const domain = normalizeDirectoryWebsiteDomain(match[1], sourceDomain);
      if (domain) seen.add(domain);
    }
  }
  return (name: string, extracted?: string): string | undefined => {
    const links = byName.get(nameKey(name));
    if (links) return links.size === 1 ? [...links][0] : undefined;
    const domain = normalizeDirectoryWebsiteDomain(extracted, sourceDomain);
    return domain && seen.has(domain) ? domain : undefined;
  };
}

/**
 * 判定名录抽取条目是否为协会自身、赞助商或导航栏/页脚/按钮噪声。
 */
export function isDirectoryNoiseEntry(input: {
  name: string;
  domain?: string | null;
  sourceDirectoryDomain: string;
}): boolean {
  const cleanedName = cleanDirectoryCompanyName(input.name);
  if (!cleanedName) return true;

  const lower = cleanedName.toLowerCase().replace(/\s+/gu, ' ').trim();
  if (NOISE_EXACT_NAMES.has(lower) || NOISE_NAME_PATTERN_RE.test(lower)) {
    return true;
  }

  const normalizedDomain = normalizeDomain(input.domain);
  if (normalizedDomain && (isNoiseHost(normalizedDomain) || isSourceHost(normalizedDomain, input.sourceDirectoryDomain))) {
    return true;
  }

  // 协会自身识别：对比名录登记表中的协会名与全部别名
  const entry = findAssociationDirectoryByDomain(input.sourceDirectoryDomain);
  if (entry) {
    const candidateKey = normalizeCompanyName(cleanedName);
    const selfNames = [entry.name, ...entry.aliases];
    for (const selfName of selfNames) {
      if (lower === selfName.toLowerCase()) return true;
      const selfKey = normalizeCompanyName(selfName);
      if (selfKey && candidateKey === selfKey) return true;
    }
  }
  return false;
}

/** Keep the listing's public location segments and discard any contact-bearing segment. */
export function cleanDirectoryListingLocation(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 500) return undefined;
  const parts = raw.normalize('NFKC').replace(/\p{Cf}/gu, '')
    .split(/[,;|\n]+/u)
    .map((part) => part.trim().replace(/\s+/gu, ' '))
    .filter((part) => part && isContactFreeText(part) && !/https?:|www\./iu.test(part));
  const location = parts.join(', ');
  return location && location.length <= 500 ? location : undefined;
}

/**
 * 解析名录公司国别（ISO 3166-1 alpha-2 大写）：
 *  1. 优先从公司抽取的 location 字段解析（整串或末尾段，如 "Munich, Germany" → "DE"）；
 *  2. 缺失或仅含城市时，按名录所属国回填（仅限单国协会名录，泛欧 EU 返回 undefined）。
 */
export function resolveDirectoryCompanyCountry(input: {
  location?: string | null;
  pageUrl?: string | null;
  sourceDirectoryDomain?: string | null;
}): string | undefined {
  if (typeof input.location === 'string' && input.location.trim()) {
    const direct = normalizeCountryValue(input.location);
    if (direct) return direct;
    const segments = input.location
      .split(/[,/|()–—-]+/u)
      .map((part) => part.trim())
      .filter(Boolean)
      .reverse();
    for (const segment of segments) {
      const iso = normalizeCountryValue(segment);
      if (iso) return iso;
    }
  }
  return (
    associationDirectoryCountryIso(input.pageUrl) ??
    associationDirectoryCountryIso(input.sourceDirectoryDomain)
  );
}

export interface DedupeDirectoryRecordItem<C = unknown> {
  readonly record: ProviderCompanyRecord;
  readonly collector: C;
}

function normalizedNameDedupeKey(name: string): string {
  return normalizeCompanyName(name) || name.toLowerCase().trim();
}

function countriesCompatible(left?: string, right?: string): boolean {
  if (!left || !right) return true;
  return left.toUpperCase() === right.toUpperCase();
}

function mergeRecordBackfill(
  primary: ProviderCompanyRecord,
  secondary: ProviderCompanyRecord,
): ProviderCompanyRecord {
  const country = primary.country ?? secondary.country;
  if (country === primary.country) return primary;
  return { ...primary, country };
}

/**
 * 跨名录同域名 / 同公司名去重：
 *  - 同规范域名直接归并（后到记录若补齐缺失 country 则回填到保留记录）；
 *  - 同规范公司名（去多国法律后缀）且国别兼容（同国或一方缺国）归并：
 *    - 若已有记录无域名而新记录有域名，升级为新记录（连同其 collector 一起替换，确保 lineage 与 provenance 一致）；
 *    - 否则保留先到记录并补齐缺失国别。
 */
export function dedupeDirectoryRecords<C>(
  items: readonly DedupeDirectoryRecordItem<C>[],
  preserveCardFields = false,
  keepSamePageDistinctNames = false,
): readonly DedupeDirectoryRecordItem<C>[] {
  const kept: Array<DedupeDirectoryRecordItem<C>> = [];
  const indexByDomain = new Map<string, number>();
  const indexesByName = new Map<string, number[]>();
  const usedExternalIds = keepSamePageDistinctNames ? new Set<string>() : undefined;

  const findNameMatchIndex = (nameKey: string, country?: string): number | undefined => {
    const candidates = indexesByName.get(nameKey);
    if (!candidates) return undefined;
    return candidates.find((idx) => countriesCompatible(kept[idx]!.record.country, country));
  };

  for (const item of items) {
    const domain = item.record.domain?.toLowerCase();
    const nameKey = normalizedNameDedupeKey(item.record.name);
    let domainIdx = domain ? indexByDomain.get(domain) : undefined;
    const nameIdx = findNameMatchIndex(nameKey, item.record.country);
    // On a single directory page in card-detail mode, distinct member cards (e.g. regional offices or
    // subsidiaries with different names) may legitimately share a parent corporate website domain.
    // Do not collapse distinct-name cards from the same source page solely because they share a domain.
    if (keepSamePageDistinctNames && domainIdx !== undefined && nameIdx === undefined) {
      const existingSource = kept[domainIdx]!.record.provenance?.sourceUrl;
      const currentSource = item.record.provenance?.sourceUrl;
      if (existingSource && currentSource && existingSource === currentSource) {
        domainIdx = undefined;
      }
    }
    const matchIdx = domainIdx ?? nameIdx;

    if (matchIdx === undefined) {
      let nextItem = item;
      if (usedExternalIds && usedExternalIds.has(item.record.externalId)) {
        const suffix = nameKey.replace(/[^a-z0-9]+/gu, '-').replace(/^-+|-+$/gu, '').slice(0, 48) || String(kept.length);
        let candidateExtId = `${item.record.externalId}:${suffix}`;
        let seq = 2;
        while (usedExternalIds.has(candidateExtId)) {
          candidateExtId = `${item.record.externalId}:${suffix}-${seq}`;
          seq += 1;
        }
        nextItem = Object.freeze({
          record: { ...item.record, externalId: candidateExtId },
          collector: item.collector,
        });
      }
      const nextIdx = kept.length;
      kept.push(nextItem);
      usedExternalIds?.add(nextItem.record.externalId);
      if (domain && !indexByDomain.has(domain)) indexByDomain.set(domain, nextIdx);
      const list = indexesByName.get(nameKey) ?? [];
      list.push(nextIdx);
      indexesByName.set(nameKey, list);
      continue;
    }

    const existing = kept[matchIdx]!;
    // 先到无域名、后到有域名：升级为带域名记录（连同 collector 保持血缘一致）
    if (!existing.record.domain && domain) {
      kept[matchIdx] = Object.freeze({
        record: preserveCardFields ? item.record : mergeRecordBackfill(item.record, existing.record),
        collector: item.collector,
      });
      indexByDomain.set(domain, matchIdx);
      continue;
    }
    // 否则保留先到记录，仅按需补齐缺失国别
    const merged = preserveCardFields ? existing.record : mergeRecordBackfill(existing.record, item.record);
    if (merged !== existing.record) {
      kept[matchIdx] = Object.freeze({ record: merged, collector: existing.collector });
    }
  }
  return kept;
}

// ---------------------------------------------------------------------------
// Card evidence only (DIRECTORY_CARD_EVIDENCE_ENABLED=1). The functions above are
// the flag-off path and stay exactly as on main.

/** Wider CTA wording, matched against the whole name only. */
const CARD_NOISE_NAME_PATTERN_RE =
  /^(?:(?:(?:gold|silver|bronze|platinum|diamond|principal|founding|strategic|official|media|event|premium|corporate)\s+(?:sponsors?|partners?|supporters?|patrons?|members?)|(?:become|join)\s+(?:a\s+)?member|visit\s+(?:our\s+)?website|(?:click|tap)\s+here|clique\s+aqui|saiba\s+mais|leia\s+mais|veja\s+mais|hier\s+klicken|mehr\s+erfahren|weiterlesen|klik\s+hier|lees\s+meer|meer\s+info|cliquez\s+ici|en\s+savoir\s+plus|(?:haz\s+)?clic\s+aqu[ií]|leer\s+m[aá]s|ver\s+m[aá]s|(?:detayl[ıi]\s+bilgi(?:\s+i[çc]in)?\s*)?t[ıi]klay[ıi]n[ıi]z|find\s+out\s+more|(?:view|more)\s+details|page\s+\d+(?:\s+of\s+\d+)?|all\s+rights\s+reserved)$|showing\s+\d+|filter\s+by\b|sort\s+by\b|search\s+for\b|skip\s+to\b|copyright\s+©?)/iu;

/**
 * Card names are digested on the card and stored in Raw separately, so cleaning
 * must be idempotent: repeat to a fixed point.
 */
export function cleanDirectoryCardName(raw?: string | null): string | null {
  if (typeof raw !== 'string') return null;
  let cleaned = raw;
  for (let pass = 0; ; pass += 1) {
    const next = normalizeCompanyNameTypography(cleaned)
      .replace(/!+/gu, '')
      .replace(/^\(([\p{L}\p{N}]{1,12})\)\s*(?=[\p{L}\p{N}])/u, '$1 ')
      .replace(/^[-–—|:;,.\s]+/u, '')
      .replace(LIST_ITEM_PREFIX_RE, '')
      .replace(MEMBER_BADGE_SUFFIX_RE, '')
      .replace(/[-–—|:;,\s]+$/u, '')
      .trim();
    if (next === cleaned) break;
    if (pass >= 32) return null;
    cleaned = next;
  }
  if (cleaned.length < 2) return null;
  if (!/\p{L}/u.test(cleaned)) return null;
  if (
    Buffer.byteLength(cleaned, 'utf8') > MAX_CLEAN_NAME_BYTES ||
    cleaned.split(/\s+/u).length > MAX_CLEAN_NAME_WORDS
  ) {
    return null;
  }
  return cleaned;
}

/** Same checks as the flag-off normalizer, then every leading `www.` removed (idempotent). */
export function normalizeDirectoryCardWebsiteDomain(
  rawWebsite?: string | null,
  sourceDirectoryDomain?: string,
): string | null {
  const host = normalizeDirectoryWebsiteDomain(rawWebsite, sourceDirectoryDomain);
  return host ? directoryCardWebsiteHost(host, sourceDirectoryDomain) : null;
}

/** Host-level part of the card normalizer: canonical, public, not noise, not the directory itself. */
export function directoryCardWebsiteHost(hostname: string, sourceDirectoryDomain?: string): string | null {
  const host = canonicalDomain(hostname);
  if (!host || !VALID_PUBLIC_DOMAIN_RE.test(host)) return null;
  if (isNoiseHost(host) || isSourceHost(host, sourceDirectoryDomain)) return null;
  return host;
}

export function isDirectoryCardNoiseEntry(input: {
  name: string;
  domain?: string | null;
  sourceDirectoryDomain: string;
}): boolean {
  const cleanedName = cleanDirectoryCardName(input.name);
  if (!cleanedName) return true;
  const lower = cleanedName.toLowerCase().replace(/\s+/gu, ' ').trim();
  if (NOISE_EXACT_NAMES.has(lower) || CARD_NOISE_NAME_PATTERN_RE.test(lower)) return true;
  const normalizedDomain = normalizeDomain(input.domain);
  if (normalizedDomain && (isNoiseHost(normalizedDomain) || isSourceHost(normalizedDomain, input.sourceDirectoryDomain))) {
    return true;
  }
  const entry = findAssociationDirectoryByDomain(input.sourceDirectoryDomain);
  if (entry) {
    const candidateKey = normalizeCompanyName(cleanedName);
    for (const selfName of [entry.name, ...entry.aliases]) {
      if (lower === selfName.toLowerCase()) return true;
      const selfKey = normalizeCompanyName(selfName);
      if (selfKey && candidateKey === selfKey) return true;
    }
  }
  return false;
}
