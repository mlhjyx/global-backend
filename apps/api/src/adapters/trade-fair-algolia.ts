/**
 * 展会参展商 —— RX(Reed Exhibitions)/Algolia 平台模板。
 * 大展会官网是 JS-SPA，参展商目录由 Algolia 托管搜索驱动；直接打其 public 搜索 API
 * （client-side search-only key，网站本就公开使用）分页取全部参展商结构化 JSON，
 * 绕开 JS 渲染。返回：公司名 / 官网 / 邮箱 / 电话 / 国家 / 展位 / 描述 / 产品。
 *
 * 合规：查询的是展会公开发布、其官网前端同一 public API 暴露的参展商名录（公开商业
 * 信息，非个人数据）；用官方 search-only key、尊重限流、分页有上限。
 *
 * ⚠️ apiKey / eventEditionId / indexName **按届变化**（EuroBLECH 2026 vs 2028）；
 * 换届需重跑网络抓取刷新模板（见 scripts/discover-fair-algolia.mjs 思路：crawl4ai
 * capture_network_requests 抓 *.algolianet.com 请求的 app-id/api-key/index/filter）。
 */

import {
  PLATFORM_ACQUISITION_SOURCE_FETCH_ITEM_MAX,
  PLATFORM_ALGOLIA_ITEMS_PER_PAGE_MAX,
  PLATFORM_ALGOLIA_PAGES_PER_SOURCE_MAX,
  PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES,
} from '../platform-authority/platform-execution-contract';
import { normalizeCountryValue } from '../discovery/company-normalization';
import { splitRegistrableDomain } from '../discovery/corporate-group-domains';
import { normalizeCompanyName, normalizeDomain } from '../discovery/identity';
import {
  decodeJsonBytes,
  readFetchResponseBodyBounded,
} from './bounded-fetch-response';
import type { DispatchPhysicalWire } from './guarded-http';

export interface AlgoliaFairConfig {
  appId: string;
  apiKey: string; // public search-only key
  indexName: string;
  eventEditionId: string;
  locale?: string; // 默认 en-gb
}

export interface FairTechnologySector {
  code?: string;
  label: string;
}

export interface FairProductDetail {
  name: string;
  description?: string;
  isNew?: boolean;
  isInnovative?: boolean;
}

export interface FairExhibitor {
  externalId: string;
  companyName: string;
  website?: string;
  email?: string;
  phone?: string;
  country?: string;
  hall?: string;
  stand?: string;
  description?: string;
  showObjective?: string;
  technologySectors?: FairTechnologySector[];
  ppsAnswers?: string[];
  products: string[];
  productDetails?: FairProductDetail[];
  representedBrands?: string[];
  isNewExhibitor?: boolean;
  productLaunch?: boolean;
  productLaunchLabels?: string[];
  hiring?: boolean;
}

export interface AlgoliaHit {
  objectID?: string;
  id?: string;
  companyName?: string;
  exhibitorName?: string;
  website?: string;
  email?: string;
  phone?: string;
  countryName?: string;
  standReference?: string;
  exhibitorDescription?: string;
  showObjective?: string;
  ppsAnswers?: string[];
  representedBrands?: string[];
  isNew?: boolean;
  exhibitorFeatures?: string[];
  products?: {
    name?: string;
    description?: string;
    isNew?: boolean;
    isInnovative?: boolean;
  }[];
  exhibitorFilters?: Record<string, { lvl0?: string[]; lvl1?: string[] }>;
}

/**
 * 分页拉取一个展会全部（或 limit 上限内）参展商。
 * filters 固定为 recordType:exhibitor + locale + eventEditionId（与官网前端一致）。
 */
export async function queryAlgoliaExhibitors(
  cfg: AlgoliaFairConfig,
  limit = 1000,
  beforeRequest?: () => Promise<void>,
  beforePhysicalWire?: () => Promise<void>,
  dispatchPhysicalWire?: DispatchPhysicalWire,
): Promise<FairExhibitor[]> {
  if (!Number.isSafeInteger(limit) || limit < 1) {
    throw new Error('ALGOLIA_LIMIT_INVALID');
  }
  const boundedLimit = Math.min(
    limit,
    PLATFORM_ACQUISITION_SOURCE_FETCH_ITEM_MAX,
  );
  const locale = cfg.locale ?? 'en-gb';
  const endpoint =
    `https://${cfg.appId.toLowerCase()}-dsn.algolia.net/1/indexes/${encodeURIComponent(cfg.indexName)}/query` +
    `?x-algolia-application-id=${cfg.appId}&x-algolia-api-key=${cfg.apiKey}`;
  const filters = `recordType:exhibitor AND locale:${locale} AND eventEditionId:${cfg.eventEditionId}`;

  const out: FairExhibitor[] = [];
  const seen = new Set<string>();
  const perPage = Math.min(PLATFORM_ALGOLIA_ITEMS_PER_PAGE_MAX, boundedLimit);
  const pageLimit = Math.min(
    PLATFORM_ALGOLIA_PAGES_PER_SOURCE_MAX,
    Math.ceil(boundedLimit / perPage),
  );
  for (let page = 0; page < pageLimit && out.length < boundedLimit; page++) {
    const params = `query=&page=${page}&hitsPerPage=${perPage}` + `&filters=${encodeURIComponent(filters)}`;
    await beforeRequest?.();
    await beforePhysicalWire?.();
    const executePhysicalWire = async () => {
      const res = await fetch(endpoint, {
        method: 'POST',
        redirect: 'error',
        headers: {
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: JSON.stringify({ params }),
        signal: AbortSignal.timeout(25_000),
      });
      const responseBytes = await readFetchResponseBodyBounded(
        res, PLATFORM_JSON_TRANSPORT_RESPONSE_MAX_BYTES, 'ALGOLIA_RESPONSE_TOO_LARGE',
      );
      return { res, responseBytes };
    };
    const { res, responseBytes } = dispatchPhysicalWire
      ? await dispatchPhysicalWire(executePhysicalWire)
      : await executePhysicalWire();
    if (!res.ok) {
      const detail = new TextDecoder('utf-8', { fatal: false })
        .decode(responseBytes)
        .slice(0, 160);
      throw new Error(`algolia ${res.status}: ${detail}`);
    }
    const json = decodeJsonBytes<{
      hits?: AlgoliaHit[];
      nbPages?: number;
    }>(responseBytes, 'ALGOLIA_RESPONSE_INVALID');
    if (
      (json.hits !== undefined && !Array.isArray(json.hits)) ||
      (json.nbPages !== undefined &&
        (!Number.isSafeInteger(json.nbPages) || json.nbPages < 0))
    ) {
      throw new Error('ALGOLIA_RESPONSE_INVALID');
    }
    const hits = json.hits ?? [];
    if (hits.length > perPage) {
      throw new Error('ALGOLIA_RESPONSE_ITEM_BOUND_EXCEEDED');
    }
    for (const h of hits) {
      const rec = mapAlgoliaExhibitor(h);
      if (!rec || seen.has(rec.externalId)) continue;
      seen.add(rec.externalId);
      out.push(rec);
      if (out.length >= boundedLimit) break;
    }
    if (!hits.length || page + 1 >= (json.nbPages ?? 1)) break;
  }
  return out;
}

const MAX_DESCRIPTION_CHARS = 700;
const MAX_SHOW_OBJECTIVE_CHARS = 350;
const MAX_TECHNOLOGY_SECTORS = 12;
const MAX_PPS_ANSWERS = 16;
const MAX_PRODUCTS = 10;
const MAX_PRODUCT_DESCRIPTION_CHARS = 300;
const MAX_REPRESENTED_BRANDS = 20;
const MAX_PRODUCT_LAUNCH_LABELS = 8;

const EXTRA_BRAND_LEGAL_NOISE_RE =
  /(?<!\p{L})(?:con\s+socio\s+unico|socio\s+unico|unipersonale|s\.?\s*p\.?\s*a\.?|s\.?\s*r\.?\s*l\.?|s\.?\s*a\.?\s*s\.?|s\.?\s*n\.?\s*c\.?|s\.?\s*a\.?\s*r\.?\s*l\.?|deutschland|germany|italia|italy|france|spain|espana|uk|usa|europe|europa|international|intl|global|group|gruppe|gruppo|groupe)(?!\p{L})/giu;

const BRAND_STOP_TOKENS = new Set([
  'the', 'and', 'for', 'of', 'de', 'di', 'du', 'la', 'le', 'el', 'van', 'von', 'und', 'et', 'en',
]);

function cleanText(raw: unknown, maxChars: number): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const normalized = raw
    .replace(/\0/gu, '')
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!normalized) return undefined;
  const sliced = Array.from(normalized).slice(0, maxChars).join('').trim();
  return sliced ? sliced.normalize('NFC') : undefined;
}

export function extractHall(
  features: readonly string[] | undefined,
  stand: string | undefined,
): string | undefined {
  for (const feature of features ?? []) {
    const cleaned = cleanText(feature, 40);
    if (cleaned && /^hall\s+[a-z0-9][a-z0-9._-]{0,20}$/iu.test(cleaned)) {
      return cleaned;
    }
  }
  if (stand) {
    const match = /^([0-9]{1,3}|[A-Z][0-9]{0,2})-[A-Z0-9]+$/iu.exec(stand);
    if (match?.[1]) {
      return `Hall ${match[1].toUpperCase()}`;
    }
  }
  return undefined;
}

function extractTechnologySectors(
  filters: AlgoliaHit['exhibitorFilters'],
): FairTechnologySector[] {
  if (!filters || typeof filters !== 'object') return [];
  const out: FairTechnologySector[] = [];
  const seen = new Set<string>();
  for (const [filterName, bucket] of Object.entries(filters)) {
    if (!/technology\s*sectors?/iu.test(filterName)) continue;
    const rawValues = [...(bucket?.lvl0 ?? []), ...(bucket?.lvl1 ?? [])];
    for (const raw of rawValues) {
      const cleaned = cleanText(raw, 200);
      if (!cleaned) continue;
      const coded = /^([0-9]+(?::[0-9]+)*)\s*:\s*(.+)$/u.exec(cleaned);
      const code = coded?.[1]?.trim().slice(0, 40);
      const label = cleanText(coded ? coded[2] : cleaned, 160);
      if (!label) continue;
      const dedupe = `${code ?? ''}|${label.toLowerCase()}`;
      if (seen.has(dedupe)) continue;
      seen.add(dedupe);
      out.push(code ? { code, label } : { label });
      if (out.length >= MAX_TECHNOLOGY_SECTORS) return out;
    }
  }
  return out;
}

function extractPpsAnswers(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of raw) {
    const cleaned = cleanText(item, 160);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= MAX_PPS_ANSWERS) break;
  }
  return out;
}

function extractProductDetails(
  rawProducts: AlgoliaHit['products'],
): FairProductDetail[] {
  if (!Array.isArray(rawProducts)) return [];
  const byKey = new Map<string, FairProductDetail>();
  for (const item of rawProducts) {
    const name = cleanText(item?.name, 200);
    if (!name) continue;
    const description = cleanText(item?.description, MAX_PRODUCT_DESCRIPTION_CHARS);
    const isNew = item?.isNew === true ? true : undefined;
    const isInnovative = item?.isInnovative === true ? true : undefined;
    const key = name.toLowerCase();
    const existing = byKey.get(key);
    if (existing) {
      if (
        description &&
        (!existing.description || description.length > existing.description.length)
      ) {
        existing.description = description;
      }
      if (isNew) existing.isNew = true;
      if (isInnovative) existing.isInnovative = true;
      continue;
    }
    if (byKey.size >= MAX_PRODUCTS) continue;
    byKey.set(key, {
      name,
      ...(description ? { description } : {}),
      ...(isNew ? { isNew } : {}),
      ...(isInnovative ? { isInnovative } : {}),
    });
  }
  return [...byKey.values()];
}

export function splitRepresentedBrands(
  rawBrands: readonly string[] | undefined,
): string[] {
  if (!Array.isArray(rawBrands)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const entry of rawBrands) {
    if (typeof entry !== 'string') continue;
    for (const part of entry.split(/[|,;/\r\n]+/u)) {
      const cleaned = cleanText(part.replace(/^[\s•·\-–—:;,.|/]+|[\s•·\-–—:;,.|/]+$/gu, ''), 120);
      if (!cleaned || cleaned.length < 2) continue;
      const key = cleaned.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(cleaned);
      if (out.length >= MAX_REPRESENTED_BRANDS) return out;
    }
  }
  return out;
}

function compactBrandKey(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/\p{Mn}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

function normalizeBrandCore(value: string): string {
  const withoutExtra = value.replace(EXTRA_BRAND_LEGAL_NOISE_RE, ' ');
  return normalizeCompanyName(withoutExtra);
}

function brandMeaningfulTokens(core: string): string[] {
  return core
    .split(/\s+/u)
    .map((token) => compactBrandKey(token))
    .filter((token) => token.length >= 2 && !BRAND_STOP_TOKENS.has(token));
}

function extractDomainRootLabel(domain: string | null): string {
  if (!domain) return '';
  const split = splitRegistrableDomain(domain);
  if (split?.root) return split.root;
  const parts = domain.toLowerCase().split('.').filter(Boolean);
  return parts.length >= 2 ? parts[parts.length - 2]! : (parts[0] ?? '');
}

export interface RepresentedBrandsAnalysis {
  readonly ownBrands: string[];
  readonly thirdPartyBrands: string[];
  /**
   * 仅当排除自家品牌/子品牌后剩余不同名第三方品牌 >= 2 且展商未将自家品牌一并列为代理品牌
   * （避免把列出自家多品牌组合的集团制造商如 Stanley Black & Decker 误判为经销商）时置 true。
   */
  readonly distributorCandidate: boolean;
}

/**
 * 代理品牌与经销商候选判定（M5 裁定口径）：
 *  - 先按 `|` / `,` / `;` / `/` 拆分；
 *  - 与公司名或域名的词有重叠、与公司名/域名前缀相同的（含 ABB、3M 等短名）均归为自家品牌或子品牌；
 *  - 剩余不同名第三方品牌 >= 2 且无自家品牌混入（排除集团自有品牌组合）时，标记为 `distributorCandidate`（不写正式 `trade_roles=distributor`）。
 */
export function analyzeRepresentedBrands(args: {
  brands?: readonly string[];
  companyName: string;
  website?: string | null;
  domain?: string | null;
}): RepresentedBrandsAnalysis {
  const parsed = splitRepresentedBrands(args.brands);
  if (parsed.length === 0) {
    return { ownBrands: [], thirdPartyBrands: [], distributorCandidate: false };
  }

  const companyFullCompact = compactBrandKey(args.companyName);
  const companyCore = normalizeBrandCore(args.companyName);
  const companyCoreCompact = compactBrandKey(companyCore);
  const companyTokens = brandMeaningfulTokens(companyCore);
  const companyTokenSet = new Set(companyTokens);
  const companyLeadingToken = companyTokens[0] ?? '';

  const normalizedDomain = normalizeDomain(args.domain ?? args.website);
  const domainRoot = compactBrandKey(extractDomainRootLabel(normalizedDomain));

  const ownBrands: string[] = [];
  const thirdPartyBrands: string[] = [];
  const seenThirdParty = new Set<string>();

  for (const brand of parsed) {
    const brandCore = normalizeBrandCore(brand);
    const brandCompact = compactBrandKey(brandCore || brand);
    if (brandCompact.length < 2) continue;
    const brandTokens = brandMeaningfulTokens(brandCore || brand);
    const brandLeadingToken = brandTokens[0] ?? '';

    const exactOwnMatch =
      (companyFullCompact.length >= 2 && brandCompact === companyFullCompact) ||
      (companyCoreCompact.length >= 2 && brandCompact === companyCoreCompact) ||
      (domainRoot.length >= 2 && brandCompact === domainRoot);

    const prefixOwnMatch =
      (companyLeadingToken.length >= 2 &&
        (brandLeadingToken === companyLeadingToken || brandCompact.startsWith(companyLeadingToken))) ||
      (companyCoreCompact.length >= 2 && brandCompact.startsWith(companyCoreCompact)) ||
      (domainRoot.length >= 2 &&
        (brandLeadingToken === domainRoot || brandCompact.startsWith(domainRoot)));

    const containmentOwnMatch =
      (domainRoot.length >= 4 &&
        brandCompact.length >= 4 &&
        (brandCompact.includes(domainRoot) || domainRoot.includes(brandCompact))) ||
      (companyCoreCompact.length >= 4 &&
        brandCompact.length >= 4 &&
        (brandCompact.includes(companyCoreCompact) || companyCoreCompact.includes(brandCompact)));

    const tokenOverlapOwnMatch = brandTokens.some(
      (token) =>
        companyTokenSet.has(token) ||
        (token.length >= 4 && domainRoot.length >= 4 && domainRoot.includes(token)) ||
        (token.length >= 4 && companyCoreCompact.length >= 4 && companyCoreCompact.includes(token)),
    );

    if (exactOwnMatch || prefixOwnMatch || containmentOwnMatch || tokenOverlapOwnMatch) {
      ownBrands.push(brand);
      continue;
    }

    if (!seenThirdParty.has(brandCompact)) {
      seenThirdParty.add(brandCompact);
      thirdPartyBrands.push(brand);
    }
  }

  const distributorCandidate = thirdPartyBrands.length >= 2 && ownBrands.length === 0;
  return { ownBrands, thirdPartyBrands, distributorCandidate };
}

/**
 * 代理品牌识别：将展会返回的 representedBrands 与本公司名、本公司域名比对，
 * 排除展商自家品牌与子品牌，仅保留第三方代理品牌。
 */
export function extractThirdPartyRepresentedBrands(args: {
  brands?: readonly string[];
  companyName: string;
  website?: string | null;
  domain?: string | null;
}): string[] {
  return analyzeRepresentedBrands(args).thirdPartyBrands;
}

function extractProductLaunchLabels(
  filters: AlgoliaHit['exhibitorFilters'],
): string[] {
  if (!filters || typeof filters !== 'object') return [];
  const labels: string[] = [];
  const seen = new Set<string>();
  for (const [filterName, bucket] of Object.entries(filters)) {
    if (!/product\s*launch/iu.test(filterName)) continue;
    for (const raw of [...(bucket?.lvl0 ?? []), ...(bucket?.lvl1 ?? [])]) {
      const cleaned = cleanText(raw, 160);
      if (!cleaned) continue;
      const coded = /^[0-9]+(?::[0-9]+)*\s*:\s*(.+)$/u.exec(cleaned);
      const label = cleanText(coded ? coded[1] : cleaned, 160);
      if (!label || /^\s*(?:no|none|n\/a)\b/iu.test(label)) continue;
      if (!/\b(?:yes|launch|new|premiere|innovation)\b/iu.test(label)) continue;
      const key = label.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      labels.push(label);
      if (labels.length >= MAX_PRODUCT_LAUNCH_LABELS) return labels;
    }
  }
  return labels;
}

export function mapAlgoliaExhibitor(h: AlgoliaHit): FairExhibitor | null {
  const companyName = cleanText(h.companyName || h.exhibitorName, 500) ?? '';
  const objectID = cleanText(h.objectID || h.id, 200) ?? '';
  if (!companyName || !objectID) return null;
  const website = cleanText(h.website, 2048);
  const email = cleanText(h.email, 320);
  const phone = cleanText(h.phone, 80);
  const hiring =
    Object.values(h.exhibitorFilters ?? {}).some((f) =>
      [...(f.lvl0 ?? []), ...(f.lvl1 ?? [])].some((v) => /hiring|recruit/iu.test(v)),
    ) ||
    (h.exhibitorFeatures ?? []).some((v) => /hiring|recruit/iu.test(v));
  const rawCountry = cleanText(h.countryName, 128);
  const country = normalizeCountryValue(rawCountry) ?? rawCountry;
  const stand = cleanText(h.standReference, 80);
  const hall = extractHall(h.exhibitorFeatures, stand);
  const description = cleanText(h.exhibitorDescription, MAX_DESCRIPTION_CHARS);
  const showObjective = cleanText(h.showObjective, MAX_SHOW_OBJECTIVE_CHARS);
  const technologySectors = extractTechnologySectors(h.exhibitorFilters);
  const ppsAnswers = extractPpsAnswers(h.ppsAnswers);
  const productDetails = extractProductDetails(h.products);
  const products = productDetails.map((p) => p.name);
  const representedBrands = splitRepresentedBrands(h.representedBrands);
  const isNewExhibitor =
    h.isNew === true ||
    (h.exhibitorFeatures ?? []).some((f) => /^new[_ -]?exhibitor$/iu.test(f.trim()));
  const productLaunchLabels = extractProductLaunchLabels(h.exhibitorFilters);
  const productLaunch =
    productLaunchLabels.length > 0 ||
    productDetails.some((p) => p.isNew === true || p.isInnovative === true);

  return {
    externalId: objectID,
    companyName,
    ...(website ? { website } : {}),
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(country ? { country } : {}),
    ...(hall ? { hall } : {}),
    ...(stand ? { stand } : {}),
    ...(description ? { description } : {}),
    ...(showObjective ? { showObjective } : {}),
    ...(technologySectors.length ? { technologySectors } : {}),
    ...(ppsAnswers.length ? { ppsAnswers } : {}),
    products,
    ...(productDetails.length ? { productDetails } : {}),
    ...(representedBrands.length ? { representedBrands } : {}),
    ...(isNewExhibitor ? { isNewExhibitor: true } : {}),
    ...(productLaunch ? { productLaunch: true } : {}),
    ...(productLaunchLabels.length ? { productLaunchLabels } : {}),
    ...(hiring ? { hiring: true } : {}),
  };
}
