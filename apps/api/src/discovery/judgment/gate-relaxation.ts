/**
 * L0 资格门与预筛/评分共用的放宽判据纯函数（E-121 / E-122 / E-123）。
 *
 * 独立放在零环依赖的纯函数模块，避免 gates.ts ↔ quick-scan.ts ↔ scoring.ts 出现循环引用：
 *  - E-121 国家冲突复核：主体注册/总部国家不在目标市场，但存在目标市场经营证据 → 进复核而非直接硬拦；
 *  - E-122 规模估算宽容：估算规模越界 ≤20% 进复核，明确硬条件/核实值/超 20% 仍保留硬拦；
 *  - E-123 无域名/死站跨源先判：至少 2 份独立非合成企业证据时允许先进入判定，官网仍继续补。
 */

import type { RuleLike } from '../../icp/rule-engine';
import { entriesFromStoredAttributes } from '../evidence-bundle';
import { isSyntheticDiscoveryProvenance } from '../evidence-license';
import {
  COUNTRY_ISO,
  MARKET_REGION_COUNTRIES,
  expandMarketRegions,
  lookupCountryIso,
  lookupMarketRegion,
} from '../vocab';

/** E-122：估算规模的复核宽容比例（±20%）。 */
export const SIZE_ESTIMATE_TOLERANCE = 0.2;

/** E-123：无域名或死站允许先进入判定所需的最少独立企业证据份数。 */
export const MIN_INDEPENDENT_EVIDENCE_WITHOUT_DOMAIN = 2;

const FLOAT_EPSILON = 1e-9;

const SIZE_RULE_FIELDS: ReadonlySet<string> = new Set([
  'employeecount',
  'employees',
  'employeeband',
]);

/** 权威官方/人工核实人数来源：不视为估算值，仍按硬条件严格执行。 */
const AUTHORITATIVE_SIZE_SOURCES: ReadonlySet<string> = new Set([
  'gleif',
  'companies_house',
  'companies_house_registry',
  'opencorporates',
  'inpi_rne',
  'sirene',
  'handelsregister',
  'kvk',
  'vies',
  'manual',
  'verified',
  'registry',
  'filing',
  'annual_report',
]);

/** 明确属于估算/区间/二手推算的人数来源。 */
const ESTIMATED_SIZE_SOURCES: ReadonlySet<string> = new Set([
  'estimated',
  'estimate',
  'inferred',
  'band',
  'range',
  'website',
  'website_profile',
  'web',
  'directory',
  'search',
  'linkedin',
  'ai',
  'llm',
  'wikidata',
  'serper',
  'exa',
  'brave',
]);

/** 常见欧洲/瑞士税号国别前缀 → ISO2。 */
const VAT_PREFIX_TO_ISO: Readonly<Record<string, string>> = Object.freeze({
  AT: 'AT',
  BE: 'BE',
  BG: 'BG',
  CH: 'CH',
  CHE: 'CH',
  CY: 'CY',
  CZ: 'CZ',
  DE: 'DE',
  DK: 'DK',
  EE: 'EE',
  EL: 'GR',
  ES: 'ES',
  FI: 'FI',
  FR: 'FR',
  GB: 'GB',
  GR: 'GR',
  HR: 'HR',
  HU: 'HU',
  IE: 'IE',
  IT: 'IT',
  LT: 'LT',
  LU: 'LU',
  LV: 'LV',
  MT: 'MT',
  NL: 'NL',
  PL: 'PL',
  PT: 'PT',
  RO: 'RO',
  SE: 'SE',
  SI: 'SI',
  SK: 'SK',
  XI: 'GB',
});

const PROVIDER_KEY_ALIASES: Readonly<Record<string, string>> = Object.freeze({
  openfda: 'fda',
  ch_registry: 'companies_house',
  sam: 'samgov',
  website: 'website_profile',
  company_contact: 'website_profile',
});

function plainObject(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asStringArray(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string');
  }
  if (typeof value === 'string') return [value];
  return [];
}

function normFieldName(field: unknown): string {
  return String(field ?? '')
    .toLowerCase()
    .replace(/[_\s-]/g, '');
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function normalizeCountryIsoCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const mapped = lookupCountryIso(trimmed);
  if (mapped) return mapped;
  if (/^[A-Za-z]{2}$/.test(trimmed)) return trimmed.toUpperCase();
  return null;
}

export function expandMarketTermIsos(term: string): string[] {
  const trimmed = term.trim();
  if (!trimmed) return [];
  const exactRegion = lookupMarketRegion(trimmed);
  if (exactRegion) return [...exactRegion];
  const exactCountry = normalizeCountryIsoCode(trimmed);
  if (exactCountry) return [exactCountry];
  const isos = new Set<string>();
  for (const [word, iso] of Object.entries(COUNTRY_ISO)) {
    if (/[一-鿿]/.test(word) && trimmed.includes(word)) isos.add(iso);
  }
  const lower = trimmed.toLowerCase();
  for (const [region, members] of Object.entries(MARKET_REGION_COUNTRIES)) {
    if (region.length < 4) continue;
    const pattern = new RegExp(`(^|[^a-z])${escapeRegExp(region)}(?![a-z])`);
    if (pattern.test(lower)) {
      for (const iso of members) isos.add(iso);
    }
  }
  return [...isos];
}

export function normalizeMarketIsoSet(terms: readonly string[]): string[] {
  const isos = new Set<string>();
  for (const term of terms) {
    for (const part of expandMarketRegions([term])) {
      const exact = normalizeCountryIsoCode(part);
      if (exact) {
        isos.add(exact);
        continue;
      }
      for (const iso of expandMarketTermIsos(part)) isos.add(iso);
    }
  }
  return [...isos].sort();
}

export function parseSizeNumberRange(value: unknown): [number, number] | null {
  if (typeof value === 'number' && Number.isFinite(value)) return [value, value];
  const text = String(value).replace(/[,\s]/g, '');
  const range = text.match(/^(\d+(?:\.\d+)?)-(\d+(?:\.\d+)?)$/);
  if (range) return [Number(range[1]), Number(range[2])];
  const plus = text.match(/^(\d+(?:\.\d+)?)\+$/);
  if (plus) return [Number(plus[1]), Number.POSITIVE_INFINITY];
  const single = Number(text);
  return Number.isFinite(single) ? [single, single] : null;
}

function vatCountryIso(rawVat: unknown): string | null {
  if (typeof rawVat !== 'string') return null;
  const cleaned = rawVat.trim().toUpperCase().replace(/[\s.-]+/gu, '');
  if (cleaned.length < 6) return null;
  const prefix3 = cleaned.slice(0, 3);
  if (Object.hasOwn(VAT_PREFIX_TO_ISO, prefix3) && /^\d/.test(cleaned.slice(3))) {
    return VAT_PREFIX_TO_ISO[prefix3]!;
  }
  const prefix2 = cleaned.slice(0, 2);
  if (Object.hasOwn(VAT_PREFIX_TO_ISO, prefix2) && /^[A-Z0-9]{4,}$/.test(cleaned.slice(2))) {
    return VAT_PREFIX_TO_ISO[prefix2]!;
  }
  return null;
}

export interface OperatingMarketEvidence {
  readonly countries: string[];
  readonly sources: string[];
}

/**
 * E-121：从公司结构化属性中提取「目标市场经营/税务/注册/分支证据」对应的国家 ISO 集合。
 * 明确排除 company.country 本身与 TED 供给侧（winner）的交易对手国。
 */
export function extractOperatingMarketEvidence(attributes: unknown): OperatingMarketEvidence {
  const attrs = plainObject(attributes);
  const countries = new Set<string>();
  const sources = new Set<string>();

  const addTerms = (terms: readonly string[], source: string): void => {
    const resolved = normalizeMarketIsoSet(terms);
    if (resolved.length === 0) return;
    for (const iso of resolved) countries.add(iso);
    sources.add(source);
  };

  const addIso = (iso: string | null, source: string): void => {
    if (!iso) return;
    countries.add(iso);
    sources.add(source);
  };

  const digitalFootprint = plainObject(attrs.digital_footprint);
  addTerms(asStringArray(digitalFootprint.served_markets), 'digital_footprint.served_markets');

  const websiteProfile = plainObject(attrs.website_profile);
  addTerms(
    [
      ...asStringArray(websiteProfile.served_markets),
      ...asStringArray(websiteProfile.operating_countries),
      ...asStringArray(websiteProfile.branch_countries),
      ...asStringArray(websiteProfile.target_markets),
    ],
    'website_profile',
  );
  addIso(vatCountryIso(websiteProfile.vat_id), 'website_profile.vat_id');

  const vies = plainObject(attrs.vies);
  addIso(
    normalizeCountryIsoCode(typeof vies.registered_country === 'string' ? vies.registered_country : null),
    'vies',
  );

  const gleif = plainObject(attrs.gleif);
  addIso(
    normalizeCountryIsoCode(typeof gleif.registered_country === 'string' ? gleif.registered_country : null),
    'gleif',
  );

  const ch = plainObject(attrs.companies_house ?? attrs.ch_registry);
  if (typeof ch.company_number === 'string' && ch.company_number.trim()) {
    addIso('GB', 'companies_house');
  }

  const inpi = plainObject(attrs.inpi_rne);
  if (typeof inpi.siren === 'string' && inpi.siren.trim()) {
    addIso('FR', 'inpi_rne');
  }

  const fda = plainObject(attrs.fda);
  if (
    (typeof fda.state_code === 'string' && fda.state_code.trim()) ||
    fda.fei_number != null ||
    fda.registration_number != null
  ) {
    addIso('US', 'fda');
  }

  const samgov = plainObject(attrs.samgov);
  if (Object.keys(samgov).length > 0 || attrs.sam_market_signal === true) {
    addIso('US', 'samgov');
  }

  const buyerSource = plainObject(attrs.buyer_source);
  if (Array.isArray(buyerSource.locations)) {
    const locationTerms: string[] = [];
    for (const loc of buyerSource.locations) {
      const obj = plainObject(loc);
      if (typeof obj.country === 'string' && obj.country.trim()) {
        locationTerms.push(obj.country);
      }
    }
    addTerms(locationTerms, 'buyer_source.locations');
  }

  // TED：仅当主体角色是采购方（self_role='buyer'）时，buyer_countries 才代表本公司的市场证据；
  // 中标方（winner）的 buyer_countries 是交易对手国，不计入。
  const ted = plainObject(attrs.ted);
  if (ted.self_role === 'buyer') {
    addTerms(asStringArray(ted.buyer_countries), 'ted.buyer');
  }

  addTerms(
    [
      ...asStringArray(attrs.operating_countries),
      ...asStringArray(attrs.branch_countries),
      ...asStringArray(attrs.served_markets),
      ...asStringArray(attrs.market_countries),
    ],
    'company_attributes',
  );

  return {
    countries: [...countries].sort(),
    sources: [...sources].sort(),
  };
}

/** 识别 MUST_HAVE 规模规则。 */
export function isMustHaveSizeRule(rule: RuleLike): boolean {
  return rule.kind === 'MUST_HAVE' && SIZE_RULE_FIELDS.has(normFieldName(rule.field));
}

/**
 * E-122：判断规模规则是否声明为「明确硬条件」（不允许 20% 估算宽容）。
 */
export function isHardSizeCondition(rule: RuleLike, icpStrictSizeGate = false): boolean {
  if (icpStrictSizeGate) return true;
  const extended = rule as RuleLike & { strict?: unknown; hard?: unknown };
  if (extended.strict === true || extended.hard === true) return true;
  return false;
}

/**
 * E-122：判断公司人数是否为估算值（范围带、显式估算标记、或仅来自非官方来源的估计值）。
 * 显式核实或来自官方注册/人工填写的准确值返回 false，继续按硬条件拦截。
 */
export function isEstimatedCompanySize(input: {
  readonly employeeCount: number | null;
  readonly employeeBand: string | null;
  readonly attributes: unknown;
  readonly fieldEvidenceProviders?: readonly string[];
}): boolean {
  const attrs = plainObject(input.attributes);
  if (attrs.employee_count_verified === true || attrs.size_verified === true) {
    return false;
  }
  if (attrs.employee_count_estimated === true || attrs.size_estimated === true) {
    return true;
  }
  const sourceRaw = attrs.employee_count_source ?? attrs.size_source;
  if (typeof sourceRaw === 'string' && sourceRaw.trim()) {
    const normalized = sourceRaw.trim().toLowerCase();
    if (AUTHORITATIVE_SIZE_SOURCES.has(normalized)) return false;
    if (ESTIMATED_SIZE_SOURCES.has(normalized)) return true;
  }
  // 只有区间字符串（如 "11-50" / "51-200"），没有精确人数 → 本质上就是估算值。
  if (input.employeeCount === null && input.employeeBand !== null) {
    return true;
  }
  const providers = (input.fieldEvidenceProviders ?? [])
    .map((p) => p.trim().toLowerCase())
    .filter((p) => p.length > 0);
  if (providers.length > 0) {
    if (providers.some((p) => AUTHORITATIVE_SIZE_SOURCES.has(p))) {
      return false;
    }
    return true;
  }
  return false;
}

export type SizeRuleOutcome = 'pass' | 'borderline' | 'fail' | 'unknown';

/**
 * E-122 单条规模规则求值：
 *  - 先按严格边界求值；
 *  - 未通过且 `allowEstimateBorderline=true` 时，在 20% 宽容区间内返回 `'borderline'`（转复核），
 *    超出 20% 仍返回 `'fail'`（硬拦截）。
 */
export function evaluateSizeRuleWithTolerance(
  rule: RuleLike,
  companyRange: [number, number],
  allowEstimateBorderline: boolean,
  tolerance = SIZE_ESTIMATE_TOLERANCE,
): SizeRuleOutcome {
  const values = Array.isArray(rule.value) ? rule.value : [rule.value];
  switch (rule.operator) {
    case 'gte': {
      const threshold = parseSizeNumberRange(values[0]);
      if (!threshold) return 'unknown';
      if (companyRange[1] >= threshold[0]) return 'pass';
      if (
        allowEstimateBorderline &&
        threshold[0] > 0 &&
        companyRange[1] + FLOAT_EPSILON >= threshold[0] * (1 - tolerance)
      ) {
        return 'borderline';
      }
      return 'fail';
    }
    case 'lte': {
      const threshold = parseSizeNumberRange(values[0]);
      if (!threshold) return 'unknown';
      if (companyRange[0] <= threshold[0]) return 'pass';
      if (
        allowEstimateBorderline &&
        threshold[0] >= 0 &&
        companyRange[0] <= threshold[0] * (1 + tolerance) + FLOAT_EPSILON
      ) {
        return 'borderline';
      }
      return 'fail';
    }
    case 'in':
    case 'eq': {
      const bands = values
        .map((value) => parseSizeNumberRange(value))
        .filter((value): value is [number, number] => value !== null);
      if (bands.length === 0) return 'unknown';
      if (bands.some((band) => companyRange[0] >= band[0] && companyRange[1] <= band[1])) {
        return 'pass';
      }
      if (
        allowEstimateBorderline &&
        bands.some((band) => {
          const minAllowed = band[0] * (1 - tolerance);
          const maxAllowed = Number.isFinite(band[1])
            ? band[1] * (1 + tolerance) + FLOAT_EPSILON
            : Number.POSITIVE_INFINITY;
          return companyRange[1] + FLOAT_EPSILON >= minAllowed && companyRange[0] <= maxAllowed;
        })
      ) {
        return 'borderline';
      }
      return 'fail';
    }
    default:
      return 'unknown';
  }
}

function canonicalEvidenceSourceKey(rawKey: string): string | null {
  const trimmed = rawKey.trim().toLowerCase();
  if (!trimmed) return null;
  return PROVIDER_KEY_ALIASES[trimmed] ?? trimmed;
}

/**
 * E-123：允许作为「独立企业证据」的外部企业数据源白名单（登记处、官方招标/监管、名录、展会、地图、贸易/专利等）。
 * 严格排除引擎内部推算（如 jurisdiction_resolver）及任何官网派生来源（website_profile / streaming_website /
 * web_watch / digital_footprint / structured_harvest / public_web / model_web_search 等）。
 */
export const INDEPENDENT_EXTERNAL_ENTERPRISE_SOURCES: ReadonlySet<string> = new Set([
  'ted',
  'eu_ted',
  'sam_gov',
  'samgov',
  'fda_establishment',
  'openfda',
  'fda',
  'gleif',
  'vies',
  'companies_house_registry',
  'companies_house',
  'uk_ch',
  'inpi_rne',
  'sirene',
  'opencorporates',
  'handelsregister',
  'kvk',
  'registry',
  'registry_frame',
  'official_registry',
  'dnb',
  'northdata',
  'creditreform',
  'wikidata',
  'osm',
  'google_places',
  'directory',
  'b2b_directory',
  'trade_fair',
  'fair',
  'chamber',
  'yellow_pages',
  'customs',
  'comtrade',
  'panjiva',
  'importyeti',
  'patents',
  'patent',
]);

function isIndependentExternalEnterpriseSource(canonicalKey: string): boolean {
  if (INDEPENDENT_EXTERNAL_ENTERPRISE_SOURCES.has(canonicalKey)) return true;
  // 支持具体国家/行业登记处与名录适配器前缀，但绝不放行 website/streaming/jurisdiction/web_watch/digital_footprint。
  if (
    canonicalKey.endsWith('_registry') ||
    canonicalKey.startsWith('registry_') ||
    canonicalKey.startsWith('directory_') ||
    canonicalKey.startsWith('trade_fair_')
  ) {
    return true;
  }
  return false;
}

/**
 * E-123：汇总一家公司去重后的独立外部企业证据来源清单（采用外部来源白名单，排除合成来源、引擎内部推算
 * 及官网自身派生来源；同原文 URL 不重复计数）。
 */
export function independentEnterpriseEvidenceSources(input: {
  readonly attributes: unknown;
  readonly fieldEvidence?: ReadonlyArray<{
    readonly providerKey: string;
    readonly sourceUrl?: string | null;
    readonly license?: string | null;
  }>;
  readonly excludeWebsite: boolean;
}): string[] {
  const sources = new Set<string>();
  const seenUrls = new Set<string>();

  for (const entry of entriesFromStoredAttributes(input.attributes)) {
    const key = canonicalEvidenceSourceKey(entry.source_key);
    if (!key) continue;
    if (!isIndependentExternalEnterpriseSource(key)) continue;
    if (input.excludeWebsite && key === 'website_profile') continue;
    sources.add(key);
    if (entry.source_page) seenUrls.add(entry.source_page.trim().toLowerCase());
  }

  for (const row of input.fieldEvidence ?? []) {
    if (isSyntheticDiscoveryProvenance(row)) continue;
    const key = canonicalEvidenceSourceKey(row.providerKey);
    if (!key) continue;
    if (!isIndependentExternalEnterpriseSource(key)) continue;
    if (input.excludeWebsite && key === 'website_profile') continue;
    const normalizedUrl =
      typeof row.sourceUrl === 'string' && row.sourceUrl.trim()
        ? row.sourceUrl.trim().toLowerCase()
        : null;
    // 多个不同 providerKey 指向完全相同的原文 URL 时不重复计数（同原文转载只算一份独立依据）。
    if (normalizedUrl && seenUrls.has(normalizedUrl) && !sources.has(key)) {
      continue;
    }
    sources.add(key);
    if (normalizedUrl) seenUrls.add(normalizedUrl);
  }

  return [...sources].sort();
}

export interface MustHaveReviewRelaxation {
  readonly softenedToReview: boolean;
  readonly reasonCodes: Array<'GATE_COUNTRY_CONFLICT_REVIEW' | 'GATE_SIZE_BORDERLINE_REVIEW'>;
}

/**
 * 供预筛（quick-scan）与规则评分（scoring）共用：当 `qualify()` 返回 `no_match`（仅 MUST_HAVE 失败，
 * 不含 EXCLUSION）时，检查所有失败的 MUST_HAVE 规则是否全部属于 E-121（有目标市场经营证据的国家冲突）
 * 或 E-122（20% 以内的估算规模越界）。只有**全部**失败的 MUST_HAVE 都满足放宽条件时才改判为 review。
 */
export function evaluateMustHaveReviewRelaxation(input: {
  readonly rules: readonly RuleLike[];
  readonly evaluations: ReadonlyArray<{ readonly kind: string; readonly outcome: string; readonly ruleId?: string; readonly field: string; readonly operator: string }>;
  readonly company: {
    readonly employeeCount?: number | null;
    readonly attributes: unknown;
  };
  readonly strictSizeGate?: boolean;
}): MustHaveReviewRelaxation {
  const failedMustHaveIndexes: number[] = [];
  input.evaluations.forEach((ev, idx) => {
    if (ev.kind === 'MUST_HAVE' && ev.outcome === 'fail') {
      failedMustHaveIndexes.push(idx);
    }
  });
  if (failedMustHaveIndexes.length === 0) {
    return { softenedToReview: false, reasonCodes: [] };
  }

  const attrs = plainObject(input.company.attributes);
  const operating = extractOperatingMarketEvidence(attrs);
  const rawEmployeeBand = attrs.employee_band ?? attrs.employeeBand ?? attrs.employees ?? null;
  const employeeBand =
    typeof rawEmployeeBand === 'number'
      ? String(rawEmployeeBand)
      : typeof rawEmployeeBand === 'string' && rawEmployeeBand.trim()
        ? rawEmployeeBand
        : null;
  const employeeCount =
    typeof input.company.employeeCount === 'number' && Number.isFinite(input.company.employeeCount)
      ? input.company.employeeCount
      : null;
  const companyRange: [number, number] | null =
    employeeCount !== null
      ? [employeeCount, employeeCount]
      : employeeBand
        ? parseSizeNumberRange(employeeBand)
        : null;
  const sizeEstimated = isEstimatedCompanySize({
    employeeCount,
    employeeBand,
    attributes: attrs,
  });

  const reasonCodes = new Set<'GATE_COUNTRY_CONFLICT_REVIEW' | 'GATE_SIZE_BORDERLINE_REVIEW'>();

  for (const idx of failedMustHaveIndexes) {
    const rule = input.rules[idx];
    if (!rule) return { softenedToReview: false, reasonCodes: [] };

    const field = normFieldName(rule.field);
    if ((field === 'country' || field === 'region') && (rule.operator === 'in' || rule.operator === 'eq')) {
      const ruleMarkets = normalizeMarketIsoSet(asStringArray(rule.value));
      const matched = operating.countries.some((iso) => ruleMarkets.includes(iso));
      if (matched) {
        reasonCodes.add('GATE_COUNTRY_CONFLICT_REVIEW');
        continue;
      }
      return { softenedToReview: false, reasonCodes: [] };
    }

    if (isMustHaveSizeRule(rule)) {
      if (
        companyRange !== null &&
        sizeEstimated &&
        !isHardSizeCondition(rule, input.strictSizeGate) &&
        evaluateSizeRuleWithTolerance(rule, companyRange, true) === 'borderline'
      ) {
        reasonCodes.add('GATE_SIZE_BORDERLINE_REVIEW');
        continue;
      }
      return { softenedToReview: false, reasonCodes: [] };
    }

    // 其他 MUST_HAVE 失败（非国家冲突/非估算规模边界）不放宽。
    return { softenedToReview: false, reasonCodes: [] };
  }

  return {
    softenedToReview: reasonCodes.size > 0,
    reasonCodes: [...reasonCodes],
  };
}
