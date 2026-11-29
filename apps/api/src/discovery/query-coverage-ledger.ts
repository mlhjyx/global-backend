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
  const roleKey: 'distributor' | 'manufacturer' = role ?? 'distributor';
  const packResolved = resolveRuntimePacks({
    markets: [countryCode],
    industries: industry ? [industry] : [],
  });
  const baseRoleTerms = tradeRoleTerms(role, lang);
  const extraSynonyms = LOCALIZED_BUYER_SYNONYMS[lang]?.[roleKey] ?? LOCALIZED_BUYER_SYNONYMS.en[roleKey];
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

/**
 * 从现有 `discovery_query_receipt` + `discovery_run` + `discovery_query_plan` +
 * `discovery_company_materialization_query_receipt` 加载某 `(workspaceId, icpId)` 的历史查询覆盖观测（零新迁移）。
 */
export async function loadQueryCoverageHistory(
  db: CoverageQueryExecutor,
  scope: {
    readonly workspaceId: string;
    readonly icpId: string;
    readonly windowDays?: number;
    readonly cache?: QueryCoverageCachePort;
  },
): Promise<QueryCoverageObservation[]> {
  const windowDays = Math.max(1, Math.min(365, nonNegInt(scope.windowDays ?? DEFAULT_COVERAGE_LOOKBACK_DAYS)));
  const rows = await db.$queryRaw<HistoricalReceiptRow[]>(Prisma.sql`
    SELECT
      r.run_id,
      r.query_ordinal,
      p.queries,
      r.record_count,
      r.accepted_count,
      r.duplicate_count,
      r.cost_cents,
      mr.mutation_created_count AS net_new_companies,
      COALESCE(mr.mutation_linked_count, 0) + COALESCE(mr.mutation_reused_count, 0) AS linked_companies,
      r.created_at
    FROM discovery_query_receipt r
    JOIN discovery_run dr
      ON dr.workspace_id = r.workspace_id
     AND dr.id = r.run_id
    JOIN discovery_query_plan p
      ON p.workspace_id = r.workspace_id
     AND p.id = r.plan_id
    LEFT JOIN discovery_company_materialization_query_receipt mr
      ON mr.workspace_id = r.workspace_id
     AND mr.run_id = r.run_id
     AND mr.query_key = r.query_key
    WHERE r.workspace_id = ${scope.workspaceId}::uuid
      AND dr.icp_id = ${scope.icpId}::uuid
      AND r.created_at >= NOW() - (${windowDays}::int * INTERVAL '1 day')
    ORDER BY r.created_at ASC, r.query_ordinal ASC
    LIMIT 1000
  `);

  const grouped = new Map<
    string,
    {
      norm: NormalizedCoverageQuery;
      runs: Set<string>;
      locations: Set<string>;
      totalRecords: number;
      totalNetNew: number;
      totalDup: number;
      costCents: number;
      recentNetNew: number[];
      lastExecutedAt: string | null;
    }
  >();

  for (const row of rows) {
    const planQueries = Array.isArray(row.queries) ? (row.queries as PlanQueryShape[]) : [];
    const queryObj = planQueries[row.query_ordinal];
    if (!queryObj || typeof queryObj !== 'object') continue;
    const norm = normalizeCoverageQuery(queryObj);
    const records = Number(row.record_count);
    const netNew =
      row.net_new_companies !== null
        ? Number(row.net_new_companies)
        : Math.max(0, Number(row.accepted_count) - Number(row.duplicate_count));
    const dups =
      row.linked_companies !== null ? Number(row.linked_companies) : Number(row.duplicate_count);

    let agg = grouped.get(norm.normalizedQueryKey);
    if (!agg) {
      agg = {
        norm,
        runs: new Set<string>(),
        locations: new Set<string>(),
        totalRecords: 0,
        totalNetNew: 0,
        totalDup: 0,
        costCents: 0,
        recentNetNew: [],
        lastExecutedAt: null,
      };
      grouped.set(norm.normalizedQueryKey, agg);
    }
    agg.runs.add(row.run_id);
    for (const loc of norm.locations) agg.locations.add(loc);
    agg.totalRecords += Math.max(0, records);
    agg.totalNetNew += Math.max(0, netNew);
    agg.totalDup += Math.max(0, dups);
    agg.costCents += Math.max(0, Number(row.cost_cents));
    agg.recentNetNew.push(Math.max(0, netNew));
    if (agg.recentNetNew.length > 10) agg.recentNetNew.shift();
    agg.lastExecutedAt = row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at);
  }

  const result: QueryCoverageObservation[] = [];
  for (const agg of grouped.values()) {
    const entry: QueryCoverageObservation = {
      normalizedQuery: agg.norm.normalizedQuery,
      normalizedQueryKey: agg.norm.normalizedQueryKey,
      sourceKey: agg.norm.sourceKey,
      countryCode: agg.norm.countries[0] ?? null,
      coveredLocations: [...agg.locations],
      runCount: agg.runs.size,
      totalRecords: agg.totalRecords,
      totalNetNewCompanies: agg.totalNetNew,
      duplicateCompanies: agg.totalDup,
      recentRunNetNew: agg.recentNetNew,
      costCents: agg.costCents,
      lastExecutedAt: agg.lastExecutedAt,
    };
    result.push(entry);
    if (scope.cache) {
      await scope.cache.set(scope.workspaceId, scope.icpId, entry);
    }
  }
  return result;
}
