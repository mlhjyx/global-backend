import type {
  ChannelManifestDocument,
  HtmlDirectoryManifestConfig,
} from '@global/contracts';
import {
  hostAllowed,
  isSafePublicHttpsUrl,
  isSafeRegexPattern,
  parseChannelManifest,
  resolveManifestDriver,
} from '../connector/channel-manifest';
import {
  nodeText,
  selectAll,
  selectAllInNode,
  selectInNode,
  selectText,
  type HtmlNode,
} from '../html-select';
import {
  sanitizeToRawEntityEnvelope,
  type PiiViolation,
  type RawEntityEnvelope,
} from './raw-entity-envelope';

export interface HtmlDirectoryExtractionResult {
  readonly envelopes: readonly RawEntityEnvelope[];
  readonly totalCandidates: number;
  readonly skippedCount: number;
  readonly piiStrippedCount: number;
  readonly piiViolations: readonly PiiViolation[];
  readonly fieldFillRates: Readonly<Record<string, number>>;
  readonly completenessScore: number;
  readonly nextPageUrl: string | null;
  readonly llmCallsUsed: 0;
}

const DEFAULT_JSON_LD_TYPES = new Set([
  'organization',
  'corporation',
  'localbusiness',
  'company',
  'consortium',
  'manufacturer',
]);

function absolutizeSafeUrl(rawHref: string | null | undefined, baseUrl: string): string | null {
  if (!rawHref) return null;
  try {
    const resolved = new URL(rawHref.trim(), baseUrl);
    if (resolved.protocol === 'http:') resolved.protocol = 'https:';
    if (resolved.protocol !== 'https:' || resolved.username || resolved.password) return null;
    resolved.hash = '';
    return resolved.toString();
  } catch {
    return null;
  }
}

interface RawExtractedDirectoryCandidate {
  readonly name: string;
  readonly website?: string | null;
  readonly country?: string | null;
  readonly industry?: string | null;
  readonly city?: string | null;
  readonly products?: readonly string[];
  readonly keywords?: readonly string[];
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly linkedinUrl?: string | null;
  readonly socialLinks?: readonly string[];
  readonly sourceUrl: string;
}

function readNodeList(node: HtmlNode, selector?: string): string[] {
  if (!selector) return [];
  return selectAllInNode(node, selector)
    .map((child) => nodeText(child))
    .filter(Boolean)
    .slice(0, 20);
}

function extractCssCandidates(
  html: string,
  pageUrl: string,
  manifest: ChannelManifestDocument,
): RawExtractedDirectoryCandidate[] {
  const dir = manifest.htmlDirectory;
  const itemSelector = dir?.itemSelector ?? manifest.crawl?.list.itemSelector;
  if (!itemSelector) return [];
  const fields = {
    ...(manifest.crawl?.detail?.fields ?? {}),
    ...(dir?.fields ?? {}),
  };
  const nodes = selectAll(html, itemSelector).slice(0, 500);
  const out: RawExtractedDirectoryCandidate[] = [];
  for (const node of nodes) {
    const name = fields.name ? selectInNode(node, fields.name) : nodeText(node);
    if (!name || name.trim().length < 2) continue;
    const rawWeb = fields.website ? selectInNode(node, fields.website) : selectInNode(node, 'a::attr(href)');
    const website = rawWeb ? absolutizeSafeUrl(rawWeb, pageUrl) : null;
    const country = fields.country ? selectInNode(node, fields.country) : dir?.defaultCountry ?? null;
    const industry = fields.industry ? selectInNode(node, fields.industry) : dir?.defaultIndustry ?? null;
    const city = 'city' in fields && typeof fields.city === 'string' ? selectInNode(node, fields.city) : null;
    out.push({
      name: name.trim(),
      website,
      country,
      industry,
      city,
      products: readNodeList(node, fields.products),
      keywords: readNodeList(node, fields.keywords),
      sourceUrl: pageUrl,
    });
  }
  return out;
}

function flattenJsonLdNodes(raw: unknown, out: Record<string, unknown>[]): void {
  if (!raw || typeof raw !== 'object') return;
  if (Array.isArray(raw)) {
    for (const item of raw) flattenJsonLdNodes(item, out);
    return;
  }
  const obj = raw as Record<string, unknown>;
  if (Array.isArray(obj['@graph'])) flattenJsonLdNodes(obj['@graph'], out);
  if (Array.isArray(obj.itemListElement)) {
    for (const entry of obj.itemListElement) {
      if (entry && typeof entry === 'object') {
        const rec = entry as Record<string, unknown>;
        flattenJsonLdNodes(rec.item ?? rec, out);
      }
    }
  }
  out.push(obj);
}

function matchesJsonLdType(node: Record<string, unknown>, allowed: ReadonlySet<string>): boolean {
  const rawType = node['@type'];
  const types = Array.isArray(rawType) ? rawType : [rawType];
  return types.some((t) => typeof t === 'string' && allowed.has(t.trim().toLowerCase()));
}

function jsonLdAddressField(node: Record<string, unknown>, key: string): string | null {
  const addr = node.address;
  if (!addr || typeof addr !== 'object' || Array.isArray(addr)) return null;
  const val = (addr as Record<string, unknown>)[key];
  return typeof val === 'string' && val.trim() ? val.trim() : null;
}

function isLinkedinHostUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(/^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`);
    const host = parsed.hostname.toLowerCase();
    return host === 'linkedin.com' || host.endsWith('.linkedin.com');
  } catch {
    return false;
  }
}

function mapJsonLdNodeToCandidate(
  node: Record<string, unknown>,
  pageUrl: string,
  dir: HtmlDirectoryManifestConfig | undefined,
): RawExtractedDirectoryCandidate | null {
  const name = typeof node.name === 'string' ? node.name.trim() : '';
  if (name.length < 2) return null;
  const url = typeof node.url === 'string' ? absolutizeSafeUrl(node.url, pageUrl) : null;
  const sameAs = Array.isArray(node.sameAs) ? node.sameAs : typeof node.sameAs === 'string' ? [node.sameAs] : [];
  const socialLinks = sameAs.filter((u): u is string => typeof u === 'string' && isLinkedinHostUrl(u));
  const desc = typeof node.description === 'string' ? node.description.slice(0, 160) : null;
  return {
    name,
    website: url,
    country: jsonLdAddressField(node, 'addressCountry') ?? dir?.defaultCountry ?? null,
    city: jsonLdAddressField(node, 'addressLocality'),
    industry: desc ?? dir?.defaultIndustry ?? null,
    emails: typeof node.email === 'string' ? [node.email.replace(/^mailto:/iu, '')] : [],
    phones: typeof node.telephone === 'string' ? [node.telephone] : [],
    linkedinUrl: socialLinks[0] ?? null,
    socialLinks,
    sourceUrl: pageUrl,
  };
}

function extractJsonLdCandidates(
  html: string,
  pageUrl: string,
  dir: HtmlDirectoryManifestConfig | undefined,
): RawExtractedDirectoryCandidate[] {
  const allowedTypes = dir?.jsonLdTypes?.length
    ? new Set(dir.jsonLdTypes.map((t) => t.trim().toLowerCase()))
    : DEFAULT_JSON_LD_TYPES;
  const scriptRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu;
  const nodes: Record<string, unknown>[] = [];
  for (const match of html.matchAll(scriptRe)) {
    const body = match[1]?.trim();
    if (!body || body.length > 512_000) continue;
    try {
      flattenJsonLdNodes(JSON.parse(body), nodes);
    } catch {
      // Ignore malformed JSON-LD script blocks cleanly.
    }
  }
  const out: RawExtractedDirectoryCandidate[] = [];
  for (const node of nodes) {
    if (!matchesJsonLdType(node, allowedTypes)) continue;
    const candidate = mapJsonLdNodeToCandidate(node, pageUrl, dir);
    if (candidate) out.push(candidate);
  }
  return out;
}

function compileOptionalRegex(pattern: string | undefined): RegExp | null {
  return pattern && isSafeRegexPattern(pattern) ? new RegExp(pattern, 'iu') : null;
}

function extractRegexCandidates(
  html: string,
  pageUrl: string,
  dir: HtmlDirectoryManifestConfig | undefined,
): RawExtractedDirectoryCandidate[] {
  const patterns = dir?.regexPatterns;
  if (!patterns?.record || !patterns.name) return [];
  if (!isSafeRegexPattern(patterns.record) || !isSafeRegexPattern(patterns.name)) return [];
  const recordRe = new RegExp(patterns.record, 'giu');
  const nameRe = new RegExp(patterns.name, 'iu');
  const webRe = compileOptionalRegex(patterns.website);
  const countryRe = compileOptionalRegex(patterns.country);
  const indRe = compileOptionalRegex(patterns.industry);

  const out: RawExtractedDirectoryCandidate[] = [];
  for (const match of html.matchAll(recordRe)) {
    const block = match[0];
    const name = nameRe.exec(block)?.[1]?.trim();
    if (!name || name.length < 2) continue;
    out.push({
      name,
      website: webRe ? absolutizeSafeUrl(webRe.exec(block)?.[1], pageUrl) : null,
      country: (countryRe ? countryRe.exec(block)?.[1]?.trim() : null) ?? dir?.defaultCountry ?? null,
      industry: (indRe ? indRe.exec(block)?.[1]?.trim() : null) ?? dir?.defaultIndustry ?? null,
      sourceUrl: pageUrl,
    });
    if (out.length >= 500) break;
  }
  return out;
}

/** 计算字段填充率与客观完整度评分（0..1），供 PROBE 门禁与质量观测共用。 */
export function computeEnvelopeCompleteness(envelopes: readonly RawEntityEnvelope[]): {
  readonly fieldFillRates: Readonly<Record<string, number>>;
  readonly completenessScore: number;
} {
  if (envelopes.length === 0) {
    return {
      fieldFillRates: { name: 0, websiteOrRegistryId: 0, country: 0, industryOrTags: 0 },
      completenessScore: 0,
    };
  }
  const n = envelopes.length;
  const nameRate = envelopes.filter((e) => e.legalName.length >= 2).length / n;
  const webOrIdRate = envelopes.filter((e) => Boolean(e.domain || e.website || e.registryId)).length / n;
  const countryRate = envelopes.filter((e) => Boolean(e.country)).length / n;
  const indOrTagRate =
    envelopes.filter((e) => Boolean(e.industry || e.nace || e.products.length > 0 || e.keywords.length > 0)).length / n;
  const round3 = (v: number) => Math.round(v * 1000) / 1000;
  const score = round3(nameRate * 0.4 + webOrIdRate * 0.35 + countryRate * 0.15 + indOrTagRate * 0.1);
  return {
    fieldFillRates: {
      name: round3(nameRate),
      websiteOrRegistryId: round3(webOrIdRate),
      country: round3(countryRate),
      industryOrTags: round3(indOrTagRate),
    },
    completenessScore: score,
  };
}

function resolveNextPageUrl(
  html: string,
  pageUrl: string,
  manifest: ChannelManifestDocument,
): string | null {
  const selector = manifest.htmlDirectory?.pagination?.nextLinkSelector;
  if (!selector) return null;
  const raw = selectText(html, selector);
  const abs = absolutizeSafeUrl(raw, pageUrl);
  if (!abs || !isSafePublicHttpsUrl(abs)) return null;
  const host = new URL(abs).hostname;
  return hostAllowed(host, manifest.transport.allowedHosts ?? []) ? abs : null;
}

/**
 * 确定性 `html_directory` 页面抽取（CSS / JSON-LD / Regex / Hybrid）：
 *  - 运行时 **零 LLM 成本**（`llmCallsUsed: 0`）；
 *  - 自动过滤协会自域噪声；
 *  - 严格执行 ADR-003 零自然人 PII 清洗与去重，产出标准 `RawEntityEnvelope[]`。
 */
export function extractHtmlDirectoryPage(
  rawManifest: ChannelManifestDocument,
  pageUrl: string,
  html: string,
  options: { channelSlug?: string; rejectOnPii?: boolean; now?: Date } = {},
): HtmlDirectoryExtractionResult {
  const manifest = parseChannelManifest(rawManifest);
  if (resolveManifestDriver(manifest) !== 'html_directory') {
    throw new Error('CHANNEL_DRIVER_MISMATCH: expected html_directory manifest');
  }
  const dir = manifest.htmlDirectory;
  const strategy = dir?.strategy ?? 'css';
  const rawCandidates: RawExtractedDirectoryCandidate[] = [];
  if (strategy === 'css') {
    rawCandidates.push(...extractCssCandidates(html, pageUrl, manifest));
  } else if (strategy === 'json_ld') {
    rawCandidates.push(...extractJsonLdCandidates(html, pageUrl, dir));
  } else if (strategy === 'regex') {
    rawCandidates.push(...extractRegexCandidates(html, pageUrl, dir));
  } else {
    rawCandidates.push(
      ...extractJsonLdCandidates(html, pageUrl, dir),
      ...extractCssCandidates(html, pageUrl, manifest),
    );
  }

  const pageHost = new URL(pageUrl).hostname.replace(/^www\./u, '');
  const excludeDomains = [...new Set([pageHost, ...(dir?.excludeSelfDomains ?? [])])];
  const channelSlug = options.channelSlug ?? manifest.meta.name.toLowerCase().replace(/[^a-z0-9]+/gu, '-').slice(0, 64);
  const sourceKind = manifest.meta.category === 'trade_fair' ? 'public_trade_fair' : 'public_directory';
  const now = options.now ?? new Date();

  const envelopes: RawEntityEnvelope[] = [];
  const seenKeys = new Set<string>();
  const piiViolations: PiiViolation[] = [];
  let skippedCount = 0;
  let piiStrippedCount = 0;

  for (const cand of rawCandidates) {
    const res = sanitizeToRawEntityEnvelope({
      driver: 'html_directory',
      channelSlug,
      sourceKind,
      sourceUrl: cand.sourceUrl,
      legalName: cand.name,
      website: cand.website,
      country: cand.country ?? dir?.defaultCountry ?? null,
      industry: cand.industry ?? dir?.defaultIndustry ?? null,
      city: cand.city,
      products: cand.products,
      keywords: cand.keywords,
      emails: cand.emails,
      phones: cand.phones,
      linkedinUrl: cand.linkedinUrl,
      socialLinks: cand.socialLinks,
      excludeDomains,
      rejectOnPii: options.rejectOnPii === true,
      observedAt: now,
    });
    if (!res.accepted) {
      skippedCount += 1;
      if (res.piiViolations) piiViolations.push(...res.piiViolations);
      continue;
    }
    piiStrippedCount += res.piiStrippedCount;
    if (seenKeys.has(res.envelope.dedupeKey)) {
      skippedCount += 1;
      continue;
    }
    seenKeys.add(res.envelope.dedupeKey);
    envelopes.push(res.envelope);
  }

  const { fieldFillRates, completenessScore } = computeEnvelopeCompleteness(envelopes);
  return {
    envelopes,
    totalCandidates: rawCandidates.length,
    skippedCount,
    piiStrippedCount,
    piiViolations,
    fieldFillRates,
    completenessScore,
    nextPageUrl: resolveNextPageUrl(html, pageUrl, manifest),
    llmCallsUsed: 0,
  };
}
