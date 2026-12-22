import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { MAX_DISCOVERY_PLAN_QUERIES } from './execution-envelope';
import type { PlanQueryShape } from './icp-to-cpv';
import { resolveMarketPack, resolveRuntimePacks } from './pack-runtime-bridge';
import { GOOGLE_PLACES_KEY_CITIES } from './providers/google-places-grid';
import {
  searchLanguageFor,
  targetCountryCodes,
  tradeRoleFor,
  tradeRoleTerms,
  type SearchLanguage,
} from './search-localization';

/**
 * 查询覆盖账本（Wave 4 Pillar 5.2 — 反重复撞墙与本地下钻）：
 *
 * - 基于现有 `discovery_query_receipt` / `discovery_query_operation_attempt` /
 *   `discovery_company_materialization_query_receipt` / `discovery_query_plan` 历史（零新迁移）
 *   与可选 Redis 快速缓存，按 `(workspaceId, icpId, normalizedQuery)` 追踪每次运行的净新增企业数；
 * - 对边际净新增趋零或持续衰减的饱和/枯竭查询词自动降权或跳过，避免重复燃烧付费搜索额度；
 * - 结合 Wave 3 Market Pack 与目标国工业枢纽城市表，自动向未覆盖子区域/城市与本地同义词下钻；
 * - 全程严格零自然人 PII（键与缓存载荷仅含标准化查询指纹与数值聚合）。
 */

export const DEFAULT_COVERAGE_LOOKBACK_DAYS = 90;
export const DEFAULT_COVERAGE_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const COVERAGE_CACHE_KEY_PREFIX = 'qcov:v1';
const PHONE_SCRUB_RE = /(?:\+?\d[\d\s().-]{7,18}\d)/gu;

/**
 * 二线/扩展子区域与工业城市池（与 `GOOGLE_PLACES_KEY_CITIES` 互补）：
 * 当一线核心城市已覆盖或查询饱和时，自动按目标国下钻到尚未覆盖的工业/分销枢纽。
 */
const EXTENDED_MARKET_SUBREGIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DE: Object.freeze(['Berlin', 'Nürnberg', 'Hannover', 'Leipzig', 'Bremen', 'Dortmund', 'Essen', 'Mannheim', 'Freiburg', 'Augsburg', 'Bayern', 'Baden-Württemberg', 'NRW']),
  AT: Object.freeze(['Innsbruck', 'Klagenfurt', 'Wels', 'Steyr', 'Niederösterreich', 'Oberösterreich']),
  CH: Object.freeze(['Winterthur', 'Luzern', 'St. Gallen', 'Lausanne', 'Aargau']),
  FR: Object.freeze(['Lille', 'Strasbourg', 'Rennes', 'Montpellier', 'Grenoble', 'Nice', 'Auvergne-Rhône-Alpes', 'Occitanie']),
  IT: Object.freeze(['Padova', 'Bergamo', 'Modena', 'Firenze', 'Napoli', 'Vicenza', 'Lombardia', 'Veneto', 'Emilia-Romagna']),
  ES: Object.freeze(['Málaga', 'Murcia', 'Alicante', 'Vigo', 'Valladolid', 'Cataluña', 'Andalucía', 'País Vasco']),
  NL: Object.freeze(['Groningen', 'Breda', 'Nijmegen', 'Zwolle', 'Arnhem', 'Noord-Brabant', 'Zuid-Holland']),
  BE: Object.freeze(['Brugge', 'Liège', 'Namur', 'Kortrijk', 'Vlaanderen']),
  PL: Object.freeze(['Łódź', 'Katowice', 'Szczecin', 'Lublin', 'Bydgoszcz', 'Śląsk']),
  GB: Object.freeze(['Glasgow', 'Edinburgh', 'Sheffield', 'Nottingham', 'Newcastle', 'Cardiff', 'Midlands']),
  CZ: Object.freeze(['Plzeň', 'Olomouc', 'Liberec', 'České Budějovice']),
  SE: Object.freeze(['Uppsala', 'Västerås', 'Linköping', 'Örebro']),
  DK: Object.freeze(['Aalborg', 'Esbjerg', 'Kolding']),
  NO: Object.freeze(['Oslo', 'Bergen', 'Trondheim', 'Stavanger']),
  US: Object.freeze(['Chicago', 'Atlanta', 'Denver', 'Seattle', 'Charlotte', 'San Diego', 'Texas', 'California', 'Florida']),
  CA: Object.freeze(['Edmonton', 'Ottawa', 'Winnipeg', 'Halifax', 'Ontario', 'Alberta']),
  MX: Object.freeze(['Puebla', 'Tijuana', 'León', 'San Luis Potosí', 'Nuevo León']),
  BR: Object.freeze(['Porto Alegre', 'Salvador', 'Fortaleza', 'Goiânia', 'Joinville', 'Minas Gerais', 'Paraná']),
  AU: Object.freeze(['Newcastle', 'Gold Coast', 'Canberra', 'Geelong', 'Queensland', 'Victoria']),
  AE: Object.freeze(['Ras Al Khaimah', 'Ajman', 'Fujairah']),
  SA: Object.freeze(['Khobar', 'Jubail', 'Yanbu']),
  TR: Object.freeze(['Kocaeli', 'Gaziantep', 'Konya', 'Kayseri', 'Adana']),
  JP: Object.freeze(['Yokohama', 'Sapporo', 'Kobe', 'Sendai', 'Hiroshima']),
  KR: Object.freeze(['Daejeon', 'Gwangju', 'Ulsan', 'Suwon', 'Changwon']),
  IN: Object.freeze(['Chennai', 'Delhi NCR', 'Surat', 'Vadodara', 'Coimbatore']),
  MY: Object.freeze(['Shah Alam', 'Ipoh', 'Melaka', 'Selangor']),
  TH: Object.freeze(['Rayong', 'Samut Prakan', 'Nonthaburi', 'Phuket']),
  VN: Object.freeze(['Binh Duong', 'Hai Phong', 'Dong Nai', 'Bac Ninh']),
  ID: Object.freeze(['Semarang', 'Medan', 'Bekasi', 'Tangerang']),
  ZA: Object.freeze(['Pretoria', 'Gqeberha', 'Bloemfontein']),
});

/** 本地化长尾同义词（按目标市场语言补充 Market Pack 的下游买家检索变体）。 */
const LOCALIZED_BUYER_SYNONYMS: Readonly<
  Record<SearchLanguage, Readonly<{ distributor: readonly string[]; manufacturer: readonly string[] }>>
> = Object.freeze({
  de: Object.freeze({
    distributor: ['Fachgroßhandel', 'Systemanbieter', 'Fachbetrieb', 'Projektentwickler', 'Handelspartner'],
    manufacturer: ['Systemhersteller', 'Anlagenbau', 'Industriebetrieb', 'Erstausrüster'],
  }),
  en: Object.freeze({
    distributor: ['wholesale supplier', 'value-added distributor', 'EPC contractor', 'commercial installer', 'system integrator'],
    manufacturer: ['equipment manufacturer', 'OEM producer', 'industrial assembly', 'turnkey builder'],
  }),
  fr: Object.freeze({
    distributor: ['distributeur spécialisé', 'installateur professionnel', 'intégrateur système', 'négoce technique'],
    manufacturer: ['fabricant industriel', 'constructeur équipements', 'concepteur industriel'],
  }),
  it: Object.freeze({
    distributor: ['distributore specializzato', 'rivenditore tecnico', 'installatore impianti', 'system integrator'],
    manufacturer: ['costruttore industriale', 'produttore impianti', 'officina industriale'],
  }),
  es: Object.freeze({
    distributor: ['distribuidor técnico', 'almacenista mayorista', 'instalador autorizado', 'integrador EPC'],
    manufacturer: ['fabricante industrial', 'constructor maquinaria', 'ensamblador OEM'],
  }),
  nl: Object.freeze({
    distributor: ['technische groothandel', 'installatiebedrijf', 'systeemintegrator', 'projectontwikkelaar'],
    manufacturer: ['machinebouwer', 'industrieel fabrikant', 'OEM producent'],
  }),
  pl: Object.freeze({
    distributor: ['hurtownia techniczna', 'instalator przemysłowy', 'generalny wykonawca', 'dystrybutor B2B'],
    manufacturer: ['producent przemysłowy', 'zakład produkcyjny', 'producent OEM'],
  }),
  pt: Object.freeze({
    distributor: ['distribuidor técnico', 'integrador', 'atacadista especializado', 'instalador comercial'],
    manufacturer: ['fabricante industrial', 'indústria OEM', 'montadora industrial'],
  }),
  tr: Object.freeze({
    distributor: ['toptan distribütör', 'EPC yüklenici', 'sistem entegratörü', 'yetkili bayi'],
    manufacturer: ['sanayi üreticisi', 'OEM imalat', 'makine üreticisi'],
  }),
  ar: Object.freeze({
    distributor: ['trading distributor', 'EPC contractor', 'authorized dealer', 'system integrator'],
    manufacturer: ['industrial manufacturer', 'OEM factory', 'equipment fabricator'],
  }),
  ja: Object.freeze({
    distributor: ['専門商社', '販売代理店', 'EPC施工会社', 'システムインテグレーター'],
    manufacturer: ['製造メーカー', '装置メーカー', 'OEM生産'],
  }),
  ko: Object.freeze({
    distributor: ['전문 유통사', '시공 EPC', '공식 대리점', '시스템 통합'],
    manufacturer: ['제조업체', '설비 제조사', 'OEM 생산'],
  }),
  zh: Object.freeze({
    distributor: ['授权代理商', '渠道批发商', '系统集成商', 'EPC工程商'],
    manufacturer: ['设备制造商', '整机工厂', 'OEM代工'],
  }),
  ms: Object.freeze({
    distributor: ['pengedar borong', 'kontraktor EPC', 'penyedia sistem'],
    manufacturer: ['pengilang industri', 'pengeluar OEM'],
  }),
  id: Object.freeze({
    distributor: ['distributor resmi', 'kontraktor EPC', 'integrator sistem'],
    manufacturer: ['pabrik manufaktur', 'produsen OEM'],
  }),
  vi: Object.freeze({
    distributor: ['nhà phân phối', 'tổng thầu EPC', 'đại lý ủy quyền'],
    manufacturer: ['nhà sản xuất', 'nhà máy OEM'],
  }),
  th: Object.freeze({
    distributor: ['ผู้จัดจำหน่าย', 'ผู้รับเหมา EPC', 'ตัวแทนจำหน่าย'],
    manufacturer: ['ผู้ผลิตอุตสาหกรรม', 'โรงงาน OEM'],
  }),
});

export interface NormalizedCoverageQuery {
  readonly normalizedQuery: string;
  readonly normalizedQueryKey: string;
  readonly sourceKey: string;
  readonly countries: readonly string[];
  readonly locations: readonly string[];
  readonly industry: string | null;
  readonly tradeSide: string | null;
  readonly keywords: readonly string[];
}

export interface QueryCoverageObservation {
  readonly normalizedQuery: string;
  readonly normalizedQueryKey: string;
  readonly sourceKey: string;
  readonly countryCode: string | null;
  readonly coveredLocations: readonly string[];
  readonly runCount: number;
  readonly totalRecords: number;
  readonly totalNetNewCompanies: number;
  readonly duplicateCompanies: number;
  /** 从旧到新排列的最近各轮净新增企业数，用于检测边际衰减。 */
  readonly recentRunNetNew: readonly number[];
  readonly costCents?: number;
  readonly lastExecutedAt?: string | null;
}

export type QuerySaturationStatus = 'fresh' | 'cooling' | 'saturated' | 'exhausted';
export type QuerySaturationAction = 'keep' | 'downrank' | 'downrank_and_drill_down' | 'skip_and_drill_down';

export interface QuerySaturationScore {
  readonly normalizedQuery: string;
  readonly normalizedQueryKey: string;
  readonly status: QuerySaturationStatus;
  readonly action: QuerySaturationAction;
  readonly saturationScore: number;
  readonly runCount: number;
  readonly totalRecords: number;
  readonly totalNetNewCompanies: number;
  readonly marginalNetNewRate: number;
  readonly diminishingReturns: boolean;
}

export interface LocalDrillDownSuggestion<Q extends PlanQueryShape = PlanQueryShape> {
  readonly kind: 'sub_region' | 'localized_synonym';
  readonly countryCode: string;
  readonly location: string | null;
  readonly localizedTerms: readonly string[];
  readonly sourceKey: string;
  readonly reason: string;
  readonly suggestedQuery: Q;
}

export interface QueryCoveragePlanResult<Q extends PlanQueryShape = PlanQueryShape> {
  readonly queries: Q[];
  readonly skippedCount: number;
  readonly downrankedCount: number;
  readonly drillDownCount: number;
  readonly evaluations: readonly QuerySaturationScore[];
  readonly drillDownSuggestions: readonly LocalDrillDownSuggestion<Q>[];
}

export interface QueryCoverageCacheRedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxMode: 'PX', ttlMs: number): Promise<unknown>;
}

export interface QueryCoverageCachePort {
  get(workspaceId: string, icpId: string, normalizedQueryKey: string): Promise<QueryCoverageObservation | null>;
  set(workspaceId: string, icpId: string, entry: QueryCoverageObservation): Promise<void>;
}

function asRecord(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function scrubZeroPiiToken(raw: string): string {
  const withoutEmails = raw
    .split(/\s+/u)
    .filter((token) => !token.includes('@'))
    .join(' ');
  return withoutEmails
    .replace(PHONE_SCRUB_RE, '')
    .replace(/[!?.,;:()[\]{}"'«»„“”]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

function normalizeTokenList(raw: unknown, maxItems = 12): string[] {
  const list = Array.isArray(raw) ? raw : typeof raw === 'string' ? [raw] : [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of list) {
    if (typeof item !== 'string') continue;
    const cleaned = scrubZeroPiiToken(item).toLowerCase();
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
    if (out.length >= maxItems) break;
  }
  return out.sort();
}

function nonNegInt(value: number | undefined): number {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return 0;
  return Math.trunc(value);
}

function clamp01(value: number): number {
  if (!Number.isFinite(value)) return 0;
  return Math.max(0, Math.min(1, value));
}

function round4(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function planPriority(priority: unknown): number {
  return typeof priority === 'number' && Number.isFinite(priority) ? priority : 50;
}

/**
 * 将一条计划查询归一化为严格零 PII 的规范查询串与 SHA-256 指纹。
 * 词序变化、大小写差异、国家别名差异（如 `Germany` vs `DE`）均归一化到同一覆盖键。
 */
export function normalizeCoverageQuery(query: PlanQueryShape): NormalizedCoverageQuery {
  const filters = asRecord(query.filters);
  const rawHint = Array.isArray(filters.source_hint)
    ? filters.source_hint.find((x): x is string => typeof x === 'string')
    : filters.source_hint;
  const sourceKey =
    (typeof rawHint === 'string' && rawHint.trim().toLowerCase()) ||
    (typeof query.source_class === 'string' && query.source_class.trim().toLowerCase()) ||
    'unknown';

  const countries = [...new Set(
    targetCountryCodes({ filters: { country: filters.country } }).map((c) => c.toUpperCase()),
  )].sort();

  const locations = normalizeTokenList([
    ...(Array.isArray(filters.cities) ? filters.cities : typeof filters.cities === 'string' ? [filters.cities] : []),
    ...(Array.isArray(filters.city) ? filters.city : typeof filters.city === 'string' ? [filters.city] : []),
    ...(Array.isArray(filters.region) ? filters.region : typeof filters.region === 'string' ? [filters.region] : []),
    ...(Array.isArray(filters.area_name) ? filters.area_name : typeof filters.area_name === 'string' ? [filters.area_name] : []),
  ], 10);

  const industryRaw = typeof filters.industry === 'string' ? scrubZeroPiiToken(filters.industry).toLowerCase() : '';
  const industry = industryRaw || null;
  const tradeSideRaw =
    typeof filters.trade_side === 'string' ? scrubZeroPiiToken(filters.trade_side).toLowerCase() : '';
  const tradeSide = tradeSideRaw || null;
  const keywords = normalizeTokenList(query.keywords, 16);

  const parts = [
    `src=${sourceKey}`,
    `cc=${countries.join(',') || 'GLOBAL'}`,
    ...(locations.length > 0 ? [`loc=${locations.join(',')}`] : []),
    ...(industry ? [`ind=${industry}`] : []),
    ...(tradeSide ? [`role=${tradeSide}`] : []),
    `kw=${keywords.join(',')}`,
  ];
  const normalizedQuery = parts.join('|');
  const normalizedQueryKey = createHash('sha256').update(normalizedQuery, 'utf8').digest('hex');

  return {
    normalizedQuery,
    normalizedQueryKey,
    sourceKey,
    countries,
    locations,
    industry,
    tradeSide,
    keywords,
  };
}

/**
 * 评估一条归一化查询的历史饱和度（0..1）：
 * - 重复执行且每轮净新增企业数持续衰减/归零 -> `saturated` / `exhausted`；
 * - 净新增率高或首次执行 -> `fresh`。
 */
export function scoreQuerySaturation(
  observation: QueryCoverageObservation | undefined,
  fallbackNormalized?: Pick<NormalizedCoverageQuery, 'normalizedQuery' | 'normalizedQueryKey'>,
): QuerySaturationScore {
  const normalizedQuery = observation?.normalizedQuery ?? fallbackNormalized?.normalizedQuery ?? '';
  const normalizedQueryKey = observation?.normalizedQueryKey ?? fallbackNormalized?.normalizedQueryKey ?? '';
  const runCount = nonNegInt(observation?.runCount);
  const totalRecords = nonNegInt(observation?.totalRecords);
  const totalNetNewCompanies = nonNegInt(observation?.totalNetNewCompanies);

  if (!observation || runCount === 0) {
    return {
      normalizedQuery,
      normalizedQueryKey,
      status: 'fresh',
      action: 'keep',
      saturationScore: 0,
      runCount: 0,
      totalRecords: 0,
      totalNetNewCompanies: 0,
      marginalNetNewRate: 1,
      diminishingReturns: false,
    };
  }

  const recent = observation.recentRunNetNew.map((n) => nonNegInt(n));
  const marginalNetNewRate = totalRecords > 0 ? Math.min(1, totalNetNewCompanies / totalRecords) : 0;
  const lastRunNetNew = recent.length > 0 ? recent[recent.length - 1]! : totalNetNewCompanies;
  const firstRunNetNew = recent.length > 0 ? recent[0]! : totalNetNewCompanies;

  const diminishingReturns =
    (recent.length >= 2 && lastRunNetNew < firstRunNetNew && lastRunNetNew <= Math.max(1, Math.floor(firstRunNetNew * 0.25))) ||
    (runCount >= 2 && lastRunNetNew === 0);

  const repeatPressure = 1 - Math.exp(-0.55 * runCount);
  const depletion = 1 - Math.min(1, marginalNetNewRate / 0.35);
  const diminishingBonus = diminishingReturns ? 0.28 : 0;
  let saturationScore = clamp01(0.45 * repeatPressure + 0.4 * depletion + diminishingBonus);

  // Hard saturation rule: >= 2 runs and latest run yielded 0 net-new despite prior/recent recall -> exhausted.
  if (runCount >= 2 && lastRunNetNew === 0 && (totalRecords >= 5 || recent.length >= 2)) {
    saturationScore = Math.max(saturationScore, 0.92);
  }
  // Protect actively productive queries: >= 40% net-new with healthy recent yield stays fresh/cooling.
  if (marginalNetNewRate >= 0.4 && lastRunNetNew >= 3) {
    saturationScore = Math.min(saturationScore, 0.42);
  }

  let status: QuerySaturationStatus;
  let action: QuerySaturationAction;
  if (saturationScore >= 0.88) {
    status = 'exhausted';
    action = 'skip_and_drill_down';
  } else if (saturationScore >= 0.68) {
    status = 'saturated';
    action = 'downrank_and_drill_down';
  } else if (saturationScore >= 0.45) {
    status = 'cooling';
    action = 'downrank';
  } else {
    status = 'fresh';
    action = 'keep';
  }

  return {
    normalizedQuery,
    normalizedQueryKey,
    status,
    action,
    saturationScore: round4(saturationScore),
    runCount,
    totalRecords,
    totalNetNewCompanies,
    marginalNetNewRate: round4(marginalNetNewRate),
    diminishingReturns,
  };
}

function foldLocation(value: string): string {
  return value
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .trim();
}

function candidateSubRegionsForCountry(countryCode: string): string[] {
  const upper = countryCode.trim().toUpperCase();
  const primary = GOOGLE_PLACES_KEY_CITIES[upper] ?? [];
  const extended = EXTENDED_MARKET_SUBREGIONS[upper] ?? [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const city of [...primary, ...extended]) {
    const key = foldLocation(city);
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(city);
  }
  return out;
}

function localizedSynonymsForMarket(
  countryCode: string,
  tradeSide: string | null,
  industry: string | null,
): string[] {
  const market = resolveMarketPack(countryCode);
  const lang = searchLanguageFor({ filters: { country: countryCode } });
  const role = tradeRoleFor({ filters: tradeSide ? { trade_side: tradeSide } : {} });
  // The general market pack itself includes wholesale terms. With no mapped
  // role, keep the original keywords and geographic drill-down only.
  if (!role) return [];
  const packResolved = resolveRuntimePacks({
    markets: [countryCode],
    industries: industry ? [industry] : [],
  });
  const baseRoleTerms = tradeRoleTerms(role, lang);
  const extraSynonyms = LOCALIZED_BUYER_SYNONYMS[lang]?.[role] ?? LOCALIZED_BUYER_SYNONYMS.en[role];
  const legalSuffixes = market?.rule.legalSuffixes.slice(0, 2) ?? [];
  const packKeywords = packResolved.queryPlanHints.industryQueryKeywords.slice(0, 4);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const term of [...extraSynonyms, ...baseRoleTerms, ...packKeywords, ...legalSuffixes]) {
    const cleaned = scrubZeroPiiToken(term);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
  }
  return out;
}

/**
 * 基于 Wave 3 Market Pack 与工业枢纽城市池，为已饱和/枯竭的查询自动推荐：
 * 1. 尚未覆盖的子区域/城市下钻查询；
 * 2. 尚未覆盖的本地语言同义词长尾查询。
 */
export function suggestLocalDrillDowns<Q extends PlanQueryShape>(input: {
  readonly query: Q;
  readonly normalized: NormalizedCoverageQuery;
  readonly coveredLocations: ReadonlySet<string>;
  readonly coveredKeywords: ReadonlySet<string>;
  readonly maxSuggestions?: number;
}): LocalDrillDownSuggestion<Q>[] {
  const maxSuggestions = Math.max(1, Math.min(4, nonNegInt(input.maxSuggestions ?? 2)));
  const countryCode = input.normalized.countries[0];
  if (!countryCode) return [];

  const filters = asRecord(input.query.filters);
  const baseKeywords = (input.query.keywords ?? [])
    .filter((k): k is string => typeof k === 'string' && k.trim().length > 0)
    .map((k) => k.trim());
  const suggestions: LocalDrillDownSuggestion<Q>[] = [];

  // 1) Uncovered sub-region / city drill-down from Market Pack + key industrial cities
  const uncoveredCities = candidateSubRegionsForCountry(countryCode).filter((city) => {
    const folded = foldLocation(city);
    return (
      !input.coveredLocations.has(folded) &&
      !input.normalized.locations.some((loc) => foldLocation(loc) === folded) &&
      !baseKeywords.some((kw) => foldLocation(kw).includes(folded))
    );
  });

  if (uncoveredCities.length > 0 && suggestions.length < maxSuggestions) {
    const city = uncoveredCities[0]!;
    const market = resolveMarketPack(countryCode);
    const nextFilters: Record<string, unknown> = {
      ...filters,
      country: countryCode,
      region: city,
      ...(input.normalized.sourceKey === 'google_places' ? { cities: [city] } : {}),
    };
    const nextKeywords =
      input.normalized.sourceKey === 'google_places'
        ? baseKeywords.slice(0, 4)
        : [...baseKeywords.slice(0, 3), city];
    const suggestedQuery = {
      ...input.query,
      filters: nextFilters,
      keywords: nextKeywords,
      priority: Math.max(1, planPriority(input.query.priority)),
      rationale: `${input.query.rationale ?? ''}\n[coverage_ledger] 原查询已饱和，自动下钻未覆盖区域「${city}」（${market?.rule.localName ?? countryCode}）`.trim(),
    } as Q;
    suggestions.push({
      kind: 'sub_region',
      countryCode,
      location: city,
      localizedTerms: [],
      sourceKey: input.normalized.sourceKey,
      reason: `原查询在 ${countryCode} 已饱和，下钻至未覆盖城市/区域 ${city}`,
      suggestedQuery,
    });
  }

  // 2) Localized Market Pack synonym drill-down
  if (suggestions.length < maxSuggestions) {
    const candidates = localizedSynonymsForMarket(
      countryCode,
      input.normalized.tradeSide,
      input.normalized.industry,
    ).filter((syn) => {
      const lower = syn.toLowerCase();
      return (
        !input.coveredKeywords.has(lower) &&
        !baseKeywords.some((kw) => kw.toLowerCase().includes(lower))
      );
    });
    const picked = candidates.slice(0, 2);
    if (picked.length > 0) {
      const anchor = baseKeywords[0] ?? input.normalized.industry ?? '';
      const nextKeywords = [...new Set([anchor, ...picked].filter(Boolean))].slice(0, 4);
      const suggestedQuery = {
        ...input.query,
        filters: { ...filters, country: countryCode },
        keywords: nextKeywords,
        priority: Math.max(1, planPriority(input.query.priority) + 1),
        rationale: `${input.query.rationale ?? ''}\n[coverage_ledger] 原查询已饱和，切换本地同义词下钻：${picked.join(' / ')}`.trim(),
      } as Q;
      suggestions.push({
        kind: 'localized_synonym',
        countryCode,
        location: null,
        localizedTerms: picked,
        sourceKey: input.normalized.sourceKey,
        reason: `原查询在 ${countryCode} 已饱和，扩展本地同义词 ${picked.join(' / ')}`,
        suggestedQuery,
      });
    }
  }

  return suggestions;
}

/**
 * 将查询覆盖账本应用到当前规划查询集合：
 * - `fresh`：原样保留；
 * - `cooling`：优先级轻度降权（+1）；
 * - `saturated`：明显降权（+3），并自动补充 1 条未覆盖子区域/同义词下钻查询；
 * - `exhausted`：默认跳过原枯竭查询（省下付费搜索额度），用未覆盖子区域/同义词下钻查询替换；
 *   若无任何替代且跳过会导致计划为空，则降权保留以免破坏计划可执行性。
 */
export function applyQueryCoverageLedger<Q extends PlanQueryShape>(
  queries: readonly Q[],
  observations: readonly QueryCoverageObservation[],
  options: {
    readonly cap?: number;
    readonly skipExhausted?: boolean;
    readonly enableDrillDown?: boolean;
  } = {},
): QueryCoveragePlanResult<Q> {
  const cap = Math.max(1, nonNegInt(options.cap ?? MAX_DISCOVERY_PLAN_QUERIES));
  const skipExhausted = options.skipExhausted ?? true;
  const enableDrillDown = options.enableDrillDown ?? true;

  if (queries.length === 0) {
    return {
      queries: [],
      skippedCount: 0,
      downrankedCount: 0,
      drillDownCount: 0,
      evaluations: [],
      drillDownSuggestions: [],
    };
  }

  const byKey = new Map<string, QueryCoverageObservation>();
  const coveredLocations = new Set<string>();
  const coveredKeywords = new Set<string>();

  for (const obs of observations) {
    byKey.set(obs.normalizedQueryKey, obs);
    for (const loc of obs.coveredLocations) {
      const folded = foldLocation(loc);
      if (folded) coveredLocations.add(folded);
    }
    const kwSection = obs.normalizedQuery.split('|').find((part) => part.startsWith('kw='));
    if (kwSection) {
      for (const kw of kwSection.slice(3).split(',')) {
        if (kw.trim()) coveredKeywords.add(kw.trim().toLowerCase());
      }
    }
  }

  const normalizedQueries = queries.map((q) => normalizeCoverageQuery(q));
  for (const norm of normalizedQueries) {
    for (const loc of norm.locations) coveredLocations.add(foldLocation(loc));
    for (const kw of norm.keywords) coveredKeywords.add(kw.toLowerCase());
  }

  const evaluations: QuerySaturationScore[] = [];
  const kept: Q[] = [];
  const drillDownSuggestions: LocalDrillDownSuggestion<Q>[] = [];
  const emittedKeys = new Set<string>();
  let skippedCount = 0;
  let downrankedCount = 0;
  let drillDownCount = 0;

  queries.forEach((query, idx) => {
    const norm = normalizedQueries[idx]!;
    const obs = byKey.get(norm.normalizedQueryKey);
    const score = scoreQuerySaturation(obs, norm);
    evaluations.push(score);

    const addDrillDown = (maxCount: number): boolean => {
      if (!enableDrillDown) return false;
      const suggestions = suggestLocalDrillDowns({
        query,
        normalized: norm,
        coveredLocations,
        coveredKeywords,
        maxSuggestions: maxCount,
      });
      let addedAny = false;
      for (const suggestion of suggestions) {
        const sugNorm = normalizeCoverageQuery(suggestion.suggestedQuery);
        if (emittedKeys.has(sugNorm.normalizedQueryKey) || byKey.has(sugNorm.normalizedQueryKey)) {
          continue;
        }
        if (kept.length >= cap) break;
        emittedKeys.add(sugNorm.normalizedQueryKey);
        if (suggestion.location) coveredLocations.add(foldLocation(suggestion.location));
        for (const term of suggestion.localizedTerms) coveredKeywords.add(term.toLowerCase());
        kept.push(suggestion.suggestedQuery);
        drillDownSuggestions.push(suggestion);
        drillDownCount += 1;
        addedAny = true;
      }
      return addedAny;
    };

    if (score.status === 'exhausted' && skipExhausted) {
      const replaced = addDrillDown(1);
      // Never empty the entire plan: skip only if replaced or other queries exist.
      const remainingNonExhausted = queries.length - idx - 1 + kept.length;
      if (replaced || remainingNonExhausted > 0) {
        skippedCount += 1;
        return;
      }
    }

    if (score.status === 'saturated' || score.status === 'exhausted') {
      downrankedCount += 1;
      const bumpedPriority = planPriority(query.priority) + 3;
      emittedKeys.add(norm.normalizedQueryKey);
      kept.push({ ...query, priority: bumpedPriority });
      addDrillDown(1);
      return;
    }

    if (score.status === 'cooling') {
      downrankedCount += 1;
      emittedKeys.add(norm.normalizedQueryKey);
      kept.push({ ...query, priority: planPriority(query.priority) + 1 });
      return;
    }

    emittedKeys.add(norm.normalizedQueryKey);
    kept.push(query);
  });

  const sorted = kept
    .map((q, index) => ({ q, index, priority: planPriority(q.priority) }))
    .sort((a, b) => a.priority - b.priority || a.index - b.index)
    .slice(0, cap)
    .map((entry) => entry.q);

  const [first, ...rest] = sorted;
  const annotated =
    first && (skippedCount > 0 || downrankedCount > 0 || drillDownCount > 0)
      ? [
          {
            ...first,
            rationale: `${first.rationale ?? ''}\n[coverage_ledger] 覆盖账本已生效：跳过枯竭词 ${skippedCount} 条、降权饱和词 ${downrankedCount} 条、自动下钻未覆盖区域/同义词 ${drillDownCount} 条`.trim(),
          } as Q,
          ...rest,
        ]
      : sorted;

  return {
    queries: annotated,
    skippedCount,
    downrankedCount,
    drillDownCount,
    evaluations,
    drillDownSuggestions,
  };
}

/** 面向规划器 prompt 的历史覆盖账本摘要（指导模型避开饱和词并向未覆盖子区域下钻）。 */
export function formatQueryCoveragePlannerNote(
  observations: readonly QueryCoverageObservation[],
  targetCountries: readonly string[],
): string | null {
  const scored = observations
    .map((obs) => ({ obs, score: scoreQuerySaturation(obs) }))
    .filter((entry) => entry.score.status === 'exhausted' || entry.score.status === 'saturated')
    .sort((a, b) => b.score.saturationScore - a.score.saturationScore);
  if (scored.length === 0) return null;

  const coveredLocations = new Set<string>();
  for (const obs of observations) {
    for (const loc of obs.coveredLocations) coveredLocations.add(foldLocation(loc));
  }

  const lines: string[] = ['历史查询覆盖账本（以下检索方向已饱和或枯竭，避免重复烧预算）：'];
  for (const { obs, score } of scored.slice(0, 6)) {
    lines.push(
      `- [${score.status}] ${obs.normalizedQuery}（已跑 ${obs.runCount} 轮，净新增 ${obs.totalNetNewCompanies}/${obs.totalRecords}，饱和度 ${(score.saturationScore * 100).toFixed(0)}%）`,
    );
  }
  const normalizedTargets = [...new Set(targetCountries.map((c) => c.trim().toUpperCase()).filter((c) => /^[A-Z]{2}$/u.test(c)))];
  for (const cc of normalizedTargets.slice(0, 3)) {
    const uncovered = candidateSubRegionsForCountry(cc)
      .filter((city) => !coveredLocations.has(foldLocation(city)))
      .slice(0, 5);
    if (uncovered.length > 0) {
      lines.push(`- ${cc} 推荐下钻的未覆盖城市/区域：${uncovered.join('、')}`);
    }
  }
  return lines.join('\n');
}

// ── Optional Redis Fast Lookup Cache (strictly zero-PII numeric counters) ──

function buildCoverageCacheKey(workspaceId: string, icpId: string, normalizedQueryKey: string): string {
  return `${COVERAGE_CACHE_KEY_PREFIX}:${workspaceId.trim().toLowerCase()}:${icpId.trim().toLowerCase()}:${normalizedQueryKey.slice(0, 32)}`;
}

function isValidObservationJson(value: unknown): value is QueryCoverageObservation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const r = value as Partial<QueryCoverageObservation>;
  return (
    typeof r.normalizedQuery === 'string' &&
    typeof r.normalizedQueryKey === 'string' &&
    typeof r.sourceKey === 'string' &&
    Array.isArray(r.coveredLocations) &&
    typeof r.runCount === 'number' &&
    typeof r.totalRecords === 'number' &&
    typeof r.totalNetNewCompanies === 'number' &&
    Array.isArray(r.recentRunNetNew)
  );
}

export class InMemoryQueryCoverageCache implements QueryCoverageCachePort {
  private readonly store = new Map<string, { value: QueryCoverageObservation; expiresAtMs: number }>();

  constructor(private readonly ttlMs = DEFAULT_COVERAGE_CACHE_TTL_MS) {}

  async get(workspaceId: string, icpId: string, normalizedQueryKey: string): Promise<QueryCoverageObservation | null> {
    const key = buildCoverageCacheKey(workspaceId, icpId, normalizedQueryKey);
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= Date.now()) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(workspaceId: string, icpId: string, entry: QueryCoverageObservation): Promise<void> {
    const key = buildCoverageCacheKey(workspaceId, icpId, entry.normalizedQueryKey);
    this.store.set(key, { value: entry, expiresAtMs: Date.now() + this.ttlMs });
  }
}

export class RedisQueryCoverageCache implements QueryCoverageCachePort {
  constructor(
    private readonly client: QueryCoverageCacheRedisLike,
    private readonly ttlMs = DEFAULT_COVERAGE_CACHE_TTL_MS,
  ) {}

  async get(workspaceId: string, icpId: string, normalizedQueryKey: string): Promise<QueryCoverageObservation | null> {
    try {
      const raw = await this.client.get(buildCoverageCacheKey(workspaceId, icpId, normalizedQueryKey));
      if (!raw) return null;
      const parsed: unknown = JSON.parse(raw);
      return isValidObservationJson(parsed) ? parsed : null;
    } catch {
      return null;
    }
  }

  async set(workspaceId: string, icpId: string, entry: QueryCoverageObservation): Promise<void> {
    try {
      await this.client.set(
        buildCoverageCacheKey(workspaceId, icpId, entry.normalizedQueryKey),
        JSON.stringify(entry),
        'PX',
        Math.max(1_000, Math.trunc(this.ttlMs)),
      );
    } catch {
      // Fail-open when Redis is unavailable.
    }
  }
}

type CoverageQueryExecutor = Pick<Prisma.TransactionClient, '$queryRaw'>;

interface HistoricalReceiptRow {
  readonly run_id: string;
  readonly query_ordinal: number;
  readonly queries: unknown;
  readonly record_count: bigint;
  readonly accepted_count: bigint;
  readonly duplicate_count: bigint;
  readonly cost_cents: bigint;
  readonly net_new_companies: bigint | null;
  readonly linked_companies: bigint | null;
  readonly created_at: Date;
}

export interface StreamingCoverageRunRow {
  readonly run_id: string;
  readonly queries: unknown;
  readonly stats: unknown;
  readonly provider_outcomes: unknown;
  readonly created_at: Date | string;
}

export interface CoverageObservationEvent {
  readonly runId: string;
  readonly queryOrdinal: number;
  readonly executedAtMs: number;
  readonly executedAtIso: string;
  readonly norm: NormalizedCoverageQuery;
  readonly records: number;
  readonly netNew: number;
  readonly dups: number;
  readonly costCents: number;
}

interface StreamingProviderNovelty {
  readonly netNew: number;
  readonly existingDup: number;
  readonly linkedTotal: number;
}

interface ParsedStreamingEntry {
  readonly idx: number;
  readonly queryOrdinal: number;
  readonly norm: NormalizedCoverageQuery;
  readonly primaryProvider: string;
  readonly accepted: number;
  readonly duplicate: number;
  readonly records: number;
  readonly costCents: number;
  readonly explicitNovel: number | null;
  readonly ts: { ms: number; iso: string };
}

function nonNegFromUnknown(value: unknown): number {
  if (typeof value === 'bigint') return value > 0n ? Number(value) : 0;
  if (typeof value === 'number') return Number.isFinite(value) && value > 0 ? Math.trunc(value) : 0;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : 0;
  }
  return 0;
}

function parseOptionalNonNegInt(value: unknown): number | null {
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
    const parsed = Number.parseInt(value.trim(), 10);
    return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : null;
  }
  return null;
}

function parseTimestamp(primary: unknown, fallback: Date | string): { ms: number; iso: string } {
  for (const raw of [primary, fallback]) {
    if (raw instanceof Date && Number.isFinite(raw.getTime())) {
      return { ms: raw.getTime(), iso: raw.toISOString() };
    }
    if (typeof raw === 'string' && raw.trim().length > 0) {
      const parsed = Date.parse(raw);
      if (Number.isFinite(parsed)) return { ms: parsed, iso: new Date(parsed).toISOString() };
    }
  }
  return { ms: 0, iso: '' };
}

function extractPerQueryRecords(stats: unknown): Record<string, unknown>[] {
  if (!stats || typeof stats !== 'object' || Array.isArray(stats)) return [];
  const rawPerQuery = (stats as Record<string, unknown>).perQuery;
  if (!rawPerQuery || typeof rawPerQuery !== 'object') return [];
  const items = Array.isArray(rawPerQuery)
    ? rawPerQuery
    : Object.values(rawPerQuery as Record<string, unknown>);
  return items.filter(
    (item): item is Record<string, unknown> => item !== null && typeof item === 'object' && !Array.isArray(item),
  );
}

function extractEntryProviders(entry: Record<string, unknown>): string[] {
  const raw = Array.isArray(entry.providers) ? entry.providers : typeof entry.source === 'string' ? [entry.source] : [];
  return raw
    .filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    .map((item) => item.trim().toLowerCase());
}

function parseProviderNoveltyMap(raw: unknown): Map<string, StreamingProviderNovelty> {
  const map = new Map<string, StreamingProviderNovelty>();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return map;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const rec = value as Record<string, unknown>;
    const cleanKey = key.trim().toLowerCase();
    if (!cleanKey) continue;
    map.set(cleanKey, {
      netNew: nonNegFromUnknown(rec.netNew ?? rec.net_new),
      existingDup: nonNegFromUnknown(rec.existingDup ?? rec.existing_dup),
      linkedTotal: nonNegFromUnknown(rec.linkedTotal ?? rec.linked_total),
    });
  }
  return map;
}

function resolveStreamingEntryQuery(
  entry: Record<string, unknown>,
  planQueries: readonly PlanQueryShape[],
  providers: readonly string[],
): { queryObj: PlanQueryShape; queryOrdinal: number } | null {
  const ordinal = parseOptionalNonNegInt(entry.queryOrdinal ?? entry.query_ordinal);
  const candidate = ordinal !== null ? planQueries[ordinal] : undefined;
  if (candidate && typeof candidate === 'object' && !Array.isArray(candidate)) {
    const filters = asRecord(candidate.filters);
    const enriched =
      filters.source_hint === undefined && providers.length === 1
        ? { ...candidate, filters: { ...filters, source_hint: providers[0] } }
        : candidate;
    return { queryObj: enriched, queryOrdinal: ordinal! };
  }
  if (entry.query && typeof entry.query === 'object' && !Array.isArray(entry.query)) {
    return { queryObj: entry.query as PlanQueryShape, queryOrdinal: ordinal ?? 0 };
  }
  const keywords = Array.isArray(entry.keywords)
    ? entry.keywords.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
    : typeof entry.query === 'string' && entry.query.trim().length > 0
      ? [entry.query.trim()]
      : [];
  const sourceHint = providers[0] ?? (typeof entry.sourceClass === 'string' ? entry.sourceClass.trim().toLowerCase() : '');
  if (!sourceHint && keywords.length === 0) return null;
  const filters: Record<string, unknown> = {
    ...(sourceHint ? { source_hint: sourceHint } : {}),
    ...(typeof entry.country === 'string' && entry.country.trim() ? { country: entry.country.trim() } : {}),
  };
  return {
    queryObj: {
      source_class: typeof entry.sourceClass === 'string' ? entry.sourceClass : 'public_intelligence',
      filters,
      keywords,
      rationale: '',
      priority: 50,
    },
    queryOrdinal: ordinal ?? 0,
  };
}

function parseStreamingEntry(
  entry: Record<string, unknown>,
  idx: number,
  planQueries: readonly PlanQueryShape[],
  fallbackTs: Date | string,
): ParsedStreamingEntry | null {
  const providers = extractEntryProviders(entry);
  const resolved = resolveStreamingEntryQuery(entry, planQueries, providers);
  if (!resolved) return null;
  const norm = normalizeCoverageQuery(resolved.queryObj);
  const accepted = nonNegFromUnknown(entry.accepted ?? entry.fetched ?? entry.recalled);
  const duplicate = nonNegFromUnknown(entry.duplicate);
  const sum = accepted + duplicate + nonNegFromUnknown(entry.rejected) + nonNegFromUnknown(entry.quarantined);
  const explicitTotal = nonNegFromUnknown(entry.fetched ?? entry.recalled ?? entry.usageQuantity);
  const explicitNovelRaw = entry.novel ?? entry.upserted;
  return {
    idx,
    queryOrdinal: resolved.queryOrdinal,
    norm,
    primaryProvider: providers[0] ?? norm.sourceKey,
    accepted,
    duplicate,
    records: Math.max(sum, explicitTotal),
    costCents: nonNegFromUnknown(entry.costCents ?? entry.cost_cents),
    explicitNovel: explicitNovelRaw !== undefined && explicitNovelRaw !== null ? nonNegFromUnknown(explicitNovelRaw) : null,
    ts: parseTimestamp(entry.executedAt ?? entry.executed_at, fallbackTs),
  };
}

function resolveEntryNovelty(
  item: ParsedStreamingEntry,
  outcome: StreamingProviderNovelty | undefined,
  providerAcceptedSum: number,
): { netNew: number; dups: number } {
  if (item.accepted === 0) {
    return { netNew: item.explicitNovel ?? 0, dups: item.duplicate };
  }
  if (outcome && outcome.linkedTotal > 0) {
    if (providerAcceptedSum <= item.accepted) {
      return { netNew: Math.min(item.accepted, outcome.netNew), dups: outcome.existingDup + item.duplicate };
    }
    const netNew = Math.min(item.accepted, Math.round((outcome.netNew * item.accepted) / providerAcceptedSum));
    return { netNew, dups: Math.max(0, item.accepted - netNew) + item.duplicate };
  }
  if (item.explicitNovel !== null) {
    const netNew = Math.min(item.records, item.explicitNovel);
    return { netNew, dups: item.duplicate + Math.max(0, item.accepted - netNew - item.duplicate) };
  }
  return { netNew: Math.max(0, item.accepted - item.duplicate), dups: item.duplicate };
}

/** 将流式寻源 `discovery_run.stats->'perQuery'` 与跨 run 净新增归因映射为覆盖观测事件（fail-open、零 PII）。 */
export function buildStreamingCoverageEvents(
  rows: readonly StreamingCoverageRunRow[],
  excludedRunIds: ReadonlySet<string> = new Set<string>(),
): CoverageObservationEvent[] {
  const events: CoverageObservationEvent[] = [];
  const seenRunIds = new Set<string>(excludedRunIds);
  for (const row of rows) {
    if (!row || typeof row !== 'object' || typeof row.run_id !== 'string' || !row.run_id || seenRunIds.has(row.run_id)) continue;
    const entries = extractPerQueryRecords(row.stats);
    if (entries.length === 0) continue;
    seenRunIds.add(row.run_id);
    const planQueries = Array.isArray(row.queries) ? (row.queries as PlanQueryShape[]) : [];
    const outcomes = parseProviderNoveltyMap(row.provider_outcomes);
    const parsed = entries
      .map((entry, idx) => parseStreamingEntry(entry, idx, planQueries, row.created_at))
      .filter((item): item is ParsedStreamingEntry => item !== null)
      .sort((a, b) => a.queryOrdinal - b.queryOrdinal || a.idx - b.idx);
    const acceptedSums = new Map<string, number>();
    for (const item of parsed) {
      acceptedSums.set(item.primaryProvider, (acceptedSums.get(item.primaryProvider) ?? 0) + item.accepted);
    }
    for (const item of parsed) {
      const { netNew, dups } = resolveEntryNovelty(item, outcomes.get(item.primaryProvider), acceptedSums.get(item.primaryProvider) ?? item.accepted);
      events.push({
        runId: row.run_id, queryOrdinal: item.queryOrdinal, executedAtMs: item.ts.ms, executedAtIso: item.ts.iso,
        norm: item.norm, records: Math.max(0, item.records), netNew: Math.max(0, netNew), dups: Math.max(0, dups), costCents: Math.max(0, item.costCents),
      });
    }
  }
  return events;
}

function buildV3CoverageEvents(rows: readonly HistoricalReceiptRow[]): { events: CoverageObservationEvent[]; runIds: Set<string> } {
  const runIds = new Set<string>();
  const events: CoverageObservationEvent[] = [];
  for (const row of Array.isArray(rows) ? rows : []) {
    if (!row || typeof row !== 'object' || typeof row.run_id !== 'string') continue;
    runIds.add(row.run_id);
    const planQueries = Array.isArray(row.queries) ? (row.queries as PlanQueryShape[]) : [];
    const queryObj = planQueries[row.query_ordinal];
    if (!queryObj || typeof queryObj !== 'object') continue;
    const norm = normalizeCoverageQuery(queryObj);
    const netNew = row.net_new_companies !== null ? Number(row.net_new_companies) : Math.max(0, Number(row.accepted_count) - Number(row.duplicate_count));
    const dups = row.linked_companies !== null ? Number(row.linked_companies) : Number(row.duplicate_count);
    const ts = parseTimestamp(row.created_at, row.created_at);
    events.push({
      runId: row.run_id, queryOrdinal: row.query_ordinal, executedAtMs: ts.ms, executedAtIso: ts.iso || String(row.created_at),
      norm, records: Math.max(0, Number(row.record_count)), netNew: Math.max(0, netNew), dups: Math.max(0, dups), costCents: Math.max(0, Number(row.cost_cents)),
    });
  }
  return { events, runIds };
}

function aggregateCoverageEvents(events: readonly CoverageObservationEvent[]): QueryCoverageObservation[] {
  const ordered = [...events].sort((a, b) => a.executedAtMs - b.executedAtMs || a.queryOrdinal - b.queryOrdinal || a.runId.localeCompare(b.runId));
  const grouped = new Map<string, { norm: NormalizedCoverageQuery; runs: Set<string>; locations: Set<string>; totalRecords: number; totalNetNew: number; totalDup: number; costCents: number; recentNetNew: number[]; lastExecutedAt: string | null }>();
  for (const ev of ordered) {
    let agg = grouped.get(ev.norm.normalizedQueryKey);
    if (!agg) {
      agg = { norm: ev.norm, runs: new Set(), locations: new Set(), totalRecords: 0, totalNetNew: 0, totalDup: 0, costCents: 0, recentNetNew: [], lastExecutedAt: null };
      grouped.set(ev.norm.normalizedQueryKey, agg);
    }
    agg.runs.add(ev.runId);
    for (const loc of ev.norm.locations) agg.locations.add(loc);
    agg.totalRecords += ev.records;
    agg.totalNetNew += ev.netNew;
    agg.totalDup += ev.dups;
    agg.costCents += ev.costCents;
    agg.recentNetNew.push(ev.netNew);
    if (agg.recentNetNew.length > 10) agg.recentNetNew.shift();
    agg.lastExecutedAt = ev.executedAtIso || agg.lastExecutedAt;
  }
  return [...grouped.values()].map((agg) => ({
    normalizedQuery: agg.norm.normalizedQuery, normalizedQueryKey: agg.norm.normalizedQueryKey, sourceKey: agg.norm.sourceKey,
    countryCode: agg.norm.countries[0] ?? null, coveredLocations: [...agg.locations], runCount: agg.runs.size,
    totalRecords: agg.totalRecords, totalNetNewCompanies: agg.totalNetNew, duplicateCompanies: agg.totalDup,
    recentRunNetNew: agg.recentNetNew, costCents: agg.costCents, lastExecutedAt: agg.lastExecutedAt,
  }));
}

/**
 * 从现有 `discovery_query_receipt` + `discovery_run` + `discovery_query_plan` 加载某 `(workspaceId, icpId)` 的历史查询覆盖观测（零新迁移）。
 * 对未写入 v3 `discovery_query_receipt` 的流式 `discovery_run`，回读 `stats->'perQuery'` 与 `raw_source_record`/`identity_link` 跨 run 净新增企业数，按 `run_id` 零双计。
 */
export async function loadQueryCoverageHistory(
  db: CoverageQueryExecutor,
  scope: { readonly workspaceId: string; readonly icpId: string; readonly windowDays?: number; readonly cache?: QueryCoverageCachePort },
): Promise<QueryCoverageObservation[]> {
  const windowDays = Math.max(1, Math.min(365, nonNegInt(scope.windowDays ?? DEFAULT_COVERAGE_LOOKBACK_DAYS)));
  const rows = await db.$queryRaw<HistoricalReceiptRow[]>(Prisma.sql`
    SELECT r.run_id, r.query_ordinal, p.queries, r.record_count, r.accepted_count, r.duplicate_count, r.cost_cents,
      mr.mutation_created_count AS net_new_companies,
      COALESCE(mr.mutation_linked_count, 0) + COALESCE(mr.mutation_reused_count, 0) AS linked_companies, r.created_at
    FROM discovery_query_receipt r
    JOIN discovery_run dr ON dr.workspace_id = r.workspace_id AND dr.id = r.run_id
    JOIN discovery_query_plan p ON p.workspace_id = r.workspace_id AND p.id = r.plan_id
    LEFT JOIN discovery_company_materialization_query_receipt mr
      ON mr.workspace_id = r.workspace_id AND mr.run_id = r.run_id AND mr.query_key = r.query_key
    WHERE r.workspace_id = ${scope.workspaceId}::uuid AND dr.icp_id = ${scope.icpId}::uuid
      AND r.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
    ORDER BY r.created_at ASC, r.query_ordinal ASC
    LIMIT 1000
  `);
  const { events, runIds: v3RunIds } = buildV3CoverageEvents(rows);

  const streamingRows = await db
    .$queryRaw<StreamingCoverageRunRow[]>(Prisma.sql`
      WITH candidate_runs AS MATERIALIZED (
        SELECT dr.id AS run_id, dr.plan_id, dr.stats, dr.created_at
        FROM discovery_run dr
        WHERE dr.workspace_id = ${scope.workspaceId}::uuid AND dr.icp_id = ${scope.icpId}::uuid
          AND dr.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
          AND jsonb_typeof(dr.stats) = 'object' AND jsonb_typeof(dr.stats->'perQuery') IN ('object', 'array')
          AND NOT EXISTS (SELECT 1 FROM discovery_query_receipt v3r WHERE v3r.workspace_id = ${scope.workspaceId}::uuid AND v3r.run_id = dr.id)
        ORDER BY dr.created_at ASC LIMIT 200
      ),
      ws_links AS MATERIALIZED (
        SELECT id, raw_record_id, canonical_id, created_at FROM identity_link
        WHERE workspace_id = ${scope.workspaceId}::uuid AND canonical_type = 'company'
      ),
      company_first_link AS MATERIALIZED (
        SELECT DISTINCT ON (canonical_id) canonical_id, id AS first_link_id FROM ws_links ORDER BY canonical_id, created_at ASC, id ASC
      ),
      candidate_raw AS MATERIALIZED (
        SELECT r.id, r.run_id, lower(trim(r.provider_key)) AS provider_key FROM raw_source_record r
        WHERE r.workspace_id = ${scope.workspaceId}::uuid AND r.run_id IN (SELECT run_id FROM candidate_runs)
      ),
      dedup_run_company AS (
        SELECT r.run_id, r.provider_key, il.canonical_id, bool_or(il.id = cfl.first_link_id) AS is_first_seen
        FROM candidate_raw r JOIN ws_links il ON il.raw_record_id = r.id JOIN company_first_link cfl ON cfl.canonical_id = il.canonical_id
        GROUP BY r.run_id, r.provider_key, il.canonical_id
      ),
      run_provider_json AS (
        SELECT run_id, jsonb_object_agg(provider_key, jsonb_build_object('netNew', net_new, 'existingDup', existing_dup, 'linkedTotal', linked_total)) AS provider_outcomes
        FROM (
          SELECT run_id, provider_key, COUNT(*) FILTER (WHERE is_first_seen)::bigint AS net_new,
            COUNT(*) FILTER (WHERE NOT is_first_seen)::bigint AS existing_dup, COUNT(*)::bigint AS linked_total
          FROM dedup_run_company GROUP BY run_id, provider_key
        ) n GROUP BY run_id
      )
      SELECT cr.run_id, p.queries, cr.stats, COALESCE(rpj.provider_outcomes, '{}'::jsonb) AS provider_outcomes, cr.created_at
      FROM candidate_runs cr
      JOIN discovery_query_plan p ON p.workspace_id = ${scope.workspaceId}::uuid AND p.id = cr.plan_id
      LEFT JOIN run_provider_json rpj ON rpj.run_id = cr.run_id
      ORDER BY cr.created_at ASC
    `);

  if (Array.isArray(streamingRows) && streamingRows.length > 0) {
    events.push(...buildStreamingCoverageEvents(streamingRows, v3RunIds));
  }
  const result = aggregateCoverageEvents(events);
  if (scope.cache) {
    for (const entry of result) await scope.cache.set(scope.workspaceId, scope.icpId, entry);
  }
  return result;
}
