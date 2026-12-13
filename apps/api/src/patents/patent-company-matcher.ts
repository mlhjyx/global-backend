/**
 * P0 三要素公司匹配器与判定技术证据包构造器（纯函数，对接 canonical_company 与 evidence-bundle.ts）。
 *
 * 对标《P0 专利本地子集与名称归一技术规格》§4.4、§4.5、§6.2 第 5 项及 #1328 独立审查裁定：
 *  1. 要素一（名称与主体性质严格门）：
 *     - 自动剔除高校科研院所与已识别自然人主体；
 *     - 控股壳（`ip_holding_shell`）一律封顶 `PENDING_DOMAIN_TECH_VERIFY`，仅当存在真实的同族运营实体链接
 *       （`operatingAssigneeDictId` 且 `shellPenetrationMethod = 'family_co_assignee'`）且该运营实体自身独立通过三要素时，
 *       才将自动匹配归属到该运营实体；次佳候选排除只认真实 `operatingAssigneeDictId` 链接（以及无国别 EP/WO 同名企业变体）；
 *     - 括号别名命中（如子公司原始名含母集团简称 `VOITH PAPER GMBH & CO KG (VOITH)`）一律封顶 `PENDING_DOMAIN_TECH_VERIFY`；
 *     - 2～4 词无商业后缀、无组织词的疑似个人裸名（覆盖墨西哥/西班牙常见 4 词双姓人名）、全由通用商业/行业词组成的名称、
 *       以及 2 个字母以内的拉丁短商号，一律封顶 `PENDING_DOMAIN_TECH_VERIFY`；
 *     - ASCII 折叠（`ae/oe/ue -> a/o/u`）仅在任一侧原文含变音/重音符时允许视作精确一致，防 `Fuel Tech` 与 `Ful Tech` 误并；
 *     - 当本地专利字典构建时间早于 #1334（2026-12-07T09:58:23Z）时，含日文假名或韩文谚文的候选一律封顶 `PENDING_DOMAIN_TECH_VERIFY`。
 *  2. 要素二（国家/地区双向已知且一致）：
 *     - 规范化 `UK -> GB`、`EL -> GR`；主判定只认主运营国（`inferredOperatingCountry` / `resolvedCountry`）；
 *     - 按 2026-12-08 负责人裁定：P2 已知企业要素一与要素三均已通过、但国别仅命中控股壳的第二研发国（`secondaryOperatingCountry`，占比 >= 25%）时，
 *       不直接判国别冲突，降级为 `PENDING_DOMAIN_TECH_VERIFY`，**绝不给 `MATCHED_AUTO`**；
 *     - 双方均有两位国家码且主/次国别均无匹配（或缺少要素三强技术证据）时判 `REJECTED_COUNTRY_CONFLICT`；任一侧缺失明确国别一律封顶 `PENDING_DOMAIN_TECH_VERIFY`。
 *  3. 要素三（官网域名有效 + 强技术证据二选一）：
 *     - 自动匹配（`MATCHED_AUTO`）必须具备以下两项强证据之一：
 *       ① 官方行业代码（NACE Rev.2/2.1、ISIC Rev.4、UK SIC、NAF、WZ）经本地固化官方 IPC–NACE 对照表
 *          （ECOOM / KU Leuven & Fraunhofer ISI, DOI 10.5281/zenodo.22937267, CC BY 4.0）映射后，
 *          命中候选占比 >= 30% 的主导 CPC/IPC 主分类；
 *       ② 公司产品关键词与代表专利的标题或摘要存在直接整词重合（至少 2 个独立非停用实词）。
 *     - 原有的自由文本 CPC 宏观部类词干映射**仅用于判断明确跨行业冲突**（要求单一部类专属词干 >= 2 个且零交集），
 *       绝不再用于放行 `MATCHED_AUTO`。
 */

import { parse as parseDomain } from 'tldts';
import { normalizeCountryValue } from '../discovery/company-normalization';
import { mapCountryToQid } from '../discovery/vocab';
import { normalizeDomain } from '../discovery/identity';
import type { ReviewedManufacturerLegalName } from '../discovery/manufacturer-network-identity';
import { trigramDice } from '../registry/merge';
import {
  CPC_DEFINITION_SOURCE_METADATA,
  CPC_OFFICIAL_MACRO_SECTOR_RECORDS,
  describeCpcCodesWithOfficialTitles,
  lookupOfficialCpcTitle,
  stemCpcEnglishToken,
  type CpcClassificationLabel,
} from './cpc-official-catalog.generated';
import {
  lookupOfficialIpcPrefixesForIndustryCodes,
  matchesOfficialIpcPrefixSet,
} from './ipc-nace-concordance.generated';
import {
  expandMultiLangChars,
  isNonCorporateAssigneeCandidate,
  normalizePatentAssignee,
  type PatentEntityKind,
  type ShellPenetrationMethod,
} from './patent-name-normalizer';

export const PATENT_CC_BY_ATTRIBUTION =
  '"Google Patents Public Data" by IFI CLAIMS Patent Services and Google, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); filtered and normalized';

/**
 * 专利主分类在某一官方行业映射或宏观 CPC 技术域达到自动匹配资格的最低占比阈值（30%）。
 */
export const MIN_DOMINANT_CPC_DOMAIN_SHARE = 0.3;

export type PatentCompanyMatchStatus =
  | 'MATCHED_AUTO'
  | 'PENDING_DOMAIN_TECH_VERIFY'
  | 'SKIPPED_SUBSET_UNAVAILABLE'
  | 'REJECTED_INVALID_DOMAIN'
  | 'REJECTED_NO_CANDIDATE'
  | 'REJECTED_NON_CORPORATE_ASSIGNEE'
  | 'REJECTED_LOW_NAME_SIMILARITY'
  | 'REJECTED_AMBIGUOUS_MARGIN'
  | 'REJECTED_COUNTRY_CONFLICT'
  | 'REJECTED_TECH_MISMATCH';

export interface CandidateCompanyForPatentMatch {
  readonly name: string;
  /** 经官方/平台核验的法定名（如 company_legal_link） */
  readonly legalNames?: ReadonlyArray<string>;
  /** 经 loadReviewedManufacturerLegalNames 核验通过的法定名证据列表（M4：可参与精确一致） */
  readonly reviewedLegalNames?: ReadonlyArray<ReviewedManufacturerLegalName>;
  readonly country?: string | null;
  readonly domain?: string | null;
  readonly industry?: string | null;
  /** 官方行业分类码（如 NACE `28.93`、`isic-2813`、UK SIC `28130`、NAF `28.13Z`） */
  readonly industryCode?: string | null;
  /** 多行业码场景下的官方行业分类码数组 */
  readonly industryCodes?: ReadonlyArray<string>;
  readonly productKeywords?: ReadonlyArray<string>;
  /** F1 产品级字段（字段名与 canonical-company-attributes.ts 对齐，仅产品名用于路径 ② 整词重合核验） */
  readonly products?: ReadonlyArray<string>;
  readonly keywords?: ReadonlyArray<string>;
  readonly businessText?: string | null;
  readonly description?: string | null;
  readonly descriptionsBySource?: Readonly<Record<string, string>> | null;
  readonly certifications?: ReadonlyArray<string>;
  readonly servedIndustries?: ReadonlyArray<string>;
  readonly productDetails?: ReadonlyArray<{
    readonly name?: string | null;
    readonly description?: string | null;
  }>;
  readonly fairCategories?: ReadonlyArray<{
    readonly code?: string | null;
    readonly label?: string | null;
  }>;
  /** 可选直接传入 canonical_company.attributes 原始 JSON 对象，抽取工商行业码（路径 ①）与产品级字段（路径 ②） */
  readonly attributes?: Readonly<Record<string, unknown>> | null;
}

export interface ExtractedCompanyPatentEvidenceInputs {
  readonly officialIndustryCodes: string[];
  readonly directEvidenceTexts: string[];
  readonly conflictTexts: string[];
  readonly verifiedLegalNames: string[];
  readonly unverifiedAliasNames: string[];
  /** 同国工商记录明确注销/休眠/长期逾期/海外分支或跨源注册号冲突时为 true，阻断升级 MATCHED_AUTO */
  readonly registryHygieneBlocked?: boolean;
}

function asPlainRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function pushNonEmptyString(target: string[], value: unknown): void {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0) target.push(trimmed);
  }
}

function pushStringList(target: string[], value: unknown): void {
  if (!Array.isArray(value)) return;
  for (const item of value) {
    pushNonEmptyString(target, item);
  }
}

function pushIndustryCodeValues(target: string[], value: unknown): void {
  if (typeof value === 'string') {
    pushNonEmptyString(target, value);
    return;
  }
  if (!Array.isArray(value)) return;
  for (const item of value) {
    if (typeof item === 'string') {
      pushNonEmptyString(target, item);
    } else {
      const obj = asPlainRecord(item);
      if (obj) {
        pushNonEmptyString(target, obj.code ?? obj.industry_code ?? obj.uid);
      }
    }
  }
}

export interface ExtractPatentEvidenceOptions {
  /** 可选校验基准时间戳（毫秒），用于离线确定性核验 30d/180d 新鲜度与过期时间；未传取当前时间 */
  readonly nowMs?: number;
}

const REGISTRY_EVIDENCE_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const STREAMING_EXTRACTION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const MIN_VERIFIED_SOURCE_CONFIDENCE = 0.9;

const NACE_FAMILY_VERSION_RE =
  /^(?:nace|naf|ape|wz|ateco|sbi|cnae|uk-?sic|sic-?2007|br-?cnae)/iu;
const ISIC_VERSION_RE = /^isic(?:[-:\s_.]*rev\.?\s*4|[-:\s_.]*4)?$/iu;
const NACE_FAMILY_REGISTRY_SCHEMES = new Set<string>([
  'fr-siren',
  'fr-siret',
  'fr-inpi',
  'de-hr',
  'de-hra',
  'de-hrb',
  'uk-ch',
  'gb-ch',
  'gb-crn',
  'uk-crn',
  'gb-companies-house',
  'ch-company-number',
  'it-ri',
  'nl-kvk',
  'es-rm',
  'be-kbo',
  'pl-krs',
  'se-bolagsverket',
  'at-fb',
  'ch-zefix',
  'ch-uid',
  'ie-cro',
]);
const EXPLICIT_OFFICIAL_CODE_PREFIX_RE =
  /^(?:nace|naf|ape|isic|uk-?sic|sic|wz|ateco|sbi|cnae)[-:\s_.]/iu;

const ACTIVE_REGISTRY_STATUS_RE =
  /^(?:active|a|actif|registered|open|valid|live|normal|good-standing|in-good-standing)$/u;
const UK_DOMESTIC_JURISDICTION_RE =
  /^(?:gb|uk|united-kingdom|great-britain|england-wales|england-and-wales|england|wales|scotland|northern-ireland)$/u;
const UK_FOREIGN_OR_BRANCH_CRN_PREFIX_RE = /^(?:FC|SF|NF|OE|BR)/u;

const REGISTRY_SCHEME_PREFIX_TO_COUNTRY: Readonly<Record<string, string>> = {
  gb: 'GB',
  uk: 'GB',
  fr: 'FR',
  de: 'DE',
  it: 'IT',
  nl: 'NL',
  es: 'ES',
  be: 'BE',
  pl: 'PL',
  se: 'SE',
  at: 'AT',
  ie: 'IE',
  au: 'AU',
  br: 'BR',
  us: 'US',
};

// Additional jurisdiction labels used by registries but missing from the discovery vocabulary.
const REGISTRY_COUNTRY_ALIASES = new Map([
  ['united states of america', 'US'],
  ['great britain', 'GB'],
  ['england', 'GB'],
  ['scotland', 'GB'],
  ['wales', 'GB'],
  ['northern ireland', 'GB'],
  ['the netherlands', 'NL'],
  ['luxembourg', 'LU'],
]);

function isFreshOptionalTimestamp(raw: unknown, nowMs: number, ttlMs: number): boolean {
  return raw === undefined || raw === null || isFreshRequiredTimestamp(raw, nowMs, ttlMs);
}

function isFreshRequiredTimestamp(raw: unknown, nowMs: number, ttlMs: number): boolean {
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms <= nowMs && nowMs - ms <= ttlMs;
}

function isUnexpiredOptionalExpiry(raw: unknown, nowMs: number): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'string' || !raw.trim()) return false;
  const ms = Date.parse(raw);
  return Number.isFinite(ms) && ms > nowMs;
}

function hasValidOptionalConfidence(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  return typeof raw === 'number' && Number.isFinite(raw) && raw >= MIN_VERIFIED_SOURCE_CONFIDENCE;
}

function normalizeUkCrn(value: unknown): { id: string; isForeignOrBranch: boolean } | null {
  let rawStr: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    rawStr = String(value);
  } else if (typeof value === 'string') {
    rawStr = value.trim().replace(/\s+/gu, '').toUpperCase();
  } else {
    return null;
  }
  if (!rawStr) return null;
  if (/^\d{1,8}$/u.test(rawStr)) {
    return { id: rawStr.padStart(8, '0'), isForeignOrBranch: false };
  }
  if (/^[A-Z]{2}\d{1,6}$/u.test(rawStr)) {
    const prefix = rawStr.slice(0, 2);
    const digits = rawStr.slice(2).padStart(6, '0');
    return {
      id: `${prefix}${digits}`,
      isForeignOrBranch: UK_FOREIGN_OR_BRANCH_CRN_PREFIX_RE.test(prefix),
    };
  }
  if (/^[A-Z0-9]{1,12}$/u.test(rawStr)) {
    return {
      id: rawStr,
      isForeignOrBranch: UK_FOREIGN_OR_BRANCH_CRN_PREFIX_RE.test(rawStr),
    };
  }
  return null;
}

function normalizeFrSiren(value: unknown): string | null {
  let rawStr: string;
  if (typeof value === 'number') {
    if (!Number.isSafeInteger(value) || value <= 0) return null;
    rawStr = String(value);
  } else if (typeof value === 'string') {
    rawStr = value.trim().replace(/[\s.-]+/gu, '');
  } else {
    return null;
  }
  if (!rawStr) return null;
  if (/^\d{1,9}$/u.test(rawStr)) {
    return rawStr.padStart(9, '0');
  }
  if (/^\d{14}$/u.test(rawStr)) {
    return rawStr.slice(0, 9);
  }
  return null;
}

function isValidUkDomesticJurisdiction(raw: unknown): boolean {
  if (raw === undefined || raw === null) return true;
  if (typeof raw !== 'string') return false;
  const norm = raw
    .trim()
    .toLowerCase()
    .replace(/[\s_&]+/gu, '-')
    .replace(/-+/gu, '-');
  if (!norm) return false;
  return UK_DOMESTIC_JURISDICTION_RE.test(norm);
}

function evaluateRegistryRecordActiveState(
  rec: Record<string, unknown>,
): 'active' | 'inactive' | 'unknown' {
  if (
    typeof rec.last_accounts_type === 'string' &&
    rec.last_accounts_type.trim().toLowerCase() === 'dormant'
  ) {
    return 'inactive';
  }
  if (rec.long_overdue_accounts === true || rec.active === false || rec.is_active === false) {
    return 'inactive';
  }
  for (const cessationVal of [
    rec.withdrawnAt,
    rec.withdrawn_at,
    rec.dissolved_on,
    rec.date_of_cessation,
    rec.cessation_date,
  ]) {
    if (
      (typeof cessationVal === 'string' && cessationVal.trim().length > 0) ||
      (typeof cessationVal === 'number' && Number.isFinite(cessationVal))
    ) {
      return 'inactive';
    }
  }
  let sawActiveStatus = false;
  for (const statusField of [
    rec.company_status,
    rec.status,
    rec.entity_status,
    rec.etat_administratif,
    rec.registration_status,
  ]) {
    if (statusField === undefined || statusField === null) continue;
    if (typeof statusField !== 'string') return 'inactive';
    const trimmed = statusField.trim();
    if (!trimmed) continue;
    const norm = trimmed.toLowerCase().replace(/[\s_]+/gu, '-');
    if (!ACTIVE_REGISTRY_STATUS_RE.test(norm)) {
      return 'inactive';
    }
    sawActiveStatus = true;
  }
  return sawActiveStatus ? 'active' : 'unknown';
}

function normalizeCountryOrNameToIso(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const folded = expandMultiLangChars(trimmed).replace(/\s+/gu, ' ').trim();
  return normalizeIsoCountryCode(trimmed) ?? normalizeCountryValue(trimmed) ??
    REGISTRY_COUNTRY_ALIASES.get(folded) ?? null;
}

function registrySchemeCountry(reg: Record<string, unknown>): string | null {
  if (typeof reg.scheme === 'string' && reg.scheme.trim()) {
    const normScheme = reg.scheme.trim().toLowerCase().replace(/[\s_]+/gu, '-');
    if (normScheme === 'ch-uid' || normScheme === 'ch-zefix') return 'CH';
    if (normScheme === 'ch-company-number') return 'GB';
    const prefix = normScheme.split('-')[0] ?? '';
    if (Object.hasOwn(REGISTRY_SCHEME_PREFIX_TO_COUNTRY, prefix)) {
      return REGISTRY_SCHEME_PREFIX_TO_COUNTRY[prefix] ?? null;
    }
  }
  return null;
}

function sanitizeStreamingProductLabels(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw.slice(0, 50)) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (trimmed.length === 0 || trimmed.length > 100) continue;
    if (/[<>\p{Cc}\p{Cf}]|:\/\//u.test(trimmed)) continue;
    if (/\S+@\S+\.\S+/u.test(trimmed) || /\d{7,}/u.test(trimmed)) continue;
    out.push(trimmed);
  }
  return out;
}

function pushRegistryNaceWithVersion(
  target: string[],
  rawNace: unknown,
  rawVersion: unknown,
  rawScheme: unknown,
): void {
  const pushOne = (codeStr: string): void => {
    const trimmed = codeStr.trim();
    if (!trimmed) return;
    const version =
      typeof rawVersion === 'string' ? rawVersion.trim().replace(/[\s_]+/gu, '-') : '';
    if (version.length > 0) {
      if (ISIC_VERSION_RE.test(version)) {
        const cleaned = trimmed.replace(/^isic[-:\s_.]*/iu, '');
        if (cleaned) target.push(`ISIC:${cleaned}`);
        return;
      }
      if (NACE_FAMILY_VERSION_RE.test(version)) {
        target.push(trimmed);
        return;
      }
      // 不认识的码制（如 AU-ABN-KW、NAICS 等）一律不混入 NACE 对照表
      return;
    }
    const scheme =
      typeof rawScheme === 'string' ? rawScheme.trim().toLowerCase().replace(/[\s_]+/gu, '-') : '';
    if (
      NACE_FAMILY_REGISTRY_SCHEMES.has(scheme) ||
      EXPLICIT_OFFICIAL_CODE_PREFIX_RE.test(trimmed)
    ) {
      target.push(trimmed);
    }
  };

  if (typeof rawNace === 'string') {
    pushOne(rawNace);
  } else if (Array.isArray(rawNace)) {
    for (const item of rawNace) {
      if (typeof item === 'string') pushOne(item);
    }
  }
}

/**
 * 从候选公司及 F1 `canonical_company.attributes` 中统一抽取专利匹配所需证据输入：
 *  - `officialIndustryCodes`（仅路径 ① 官方 IPC–NACE 对照，M6）：读取显式行业码、UK Companies House
 *    `ch_registry.sic_codes` 与顶层 `companies_house.sic_codes`、法国顶层 `inpi_rne.{naf_code,naf_codes,activite_principale}`、
 *    本地工商主档 `registry.nace`（兼容下划线与连字符 `registry.scheme`，按 `registry.naceVersion` 核验码制，不认识的码制不用）、
 *    `registry.{naf_code,naf_codes,activite_principale,sic_codes,nace_code,nace_codes,wz_code,wz_codes}`、
 *    v1 `evidence_bundle.entries[]`（`tier='T1'`、`evidence_kind='registry_entry'`）以及旧形态 `evidence_bundle.sources`；
 *    对全部工商与证据包来源统一强制同主体、国别/法域、在营状态（注销/清算/休眠/长期逾期/撤回拦截并阻断旧包复活）、
 *    海外分支前缀（`FC/SF/NF/OE/BR`）排除、置信度（>=0.90）、新鲜度（<=180d）与跨源注册号/NACE 二位大类冲突 fail-closed；
 *    严禁混入自由文本推断的 `industry_normalization` 或采购信号（`samgov` NAICS / `ted` CPV）；
 *  - `directEvidenceTexts`（仅路径 ② 代表专利标题/摘要直接整词重合，B1）：严格限定为产品级字段（`productKeywords`、`products`、
 *    `product_details[].name`、经同主体校验的 `wikidata.products`、`digital_footprint.structured_products[].name`、
 *    以及经同域 HTTPS + 30d `profileObservedAt` + `websiteIdentity` 无冲突核验的 `streaming_extraction.mainProducts`）；
 *    `description`、`business_text`、`descriptions_by_source`、`company_website_overview`、`streaming_extraction.partnerBrands`、
 *    `website_profile.evidence`、`certifications`、`served_industries`、`fair_categories`、`wikidata.industries` 一律不计入强证据；
 *  - `verifiedLegalNames`（M4）：仅接受调用方已核验的 `legalNames` 与 `reviewedLegalNames`（经 `loadReviewedManufacturerLegalNames`）；
 *  - `unverifiedAliasNames`（M4）：原始 `attributes.{website_profile,gleif,vies}.legal_name` 仅作普通别名，绝不授予 `exactIdentity`。
 */
export function extractCompanyPatentEvidenceInputs(
  company: CandidateCompanyForPatentMatch,
  options?: ExtractPatentEvidenceOptions,
): ExtractedCompanyPatentEvidenceInputs {
  const effectiveNowMs =
    typeof options?.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? options.nowMs
      : Date.now();

  const officialCodesRaw: string[] = [];
  const callerOfficialCodesRaw: string[] = [];
  const directTextsRaw: string[] = [];
  const conflictTextsRaw: string[] = [];
  const verifiedLegalNamesRaw: string[] = [];
  const unverifiedAliasNamesRaw: string[] = [];
  let registryHygieneBlocked = false;

  pushNonEmptyString(callerOfficialCodesRaw, company.industryCode);
  pushStringList(callerOfficialCodesRaw, company.industryCodes);

  // B1：路径 ② 仅认产品级字段（productKeywords / products / product_details[].name）
  pushStringList(directTextsRaw, company.productKeywords);
  pushStringList(directTextsRaw, company.products);
  for (const pd of company.productDetails ?? []) {
    pushNonEmptyString(directTextsRaw, pd?.name);
  }

  pushNonEmptyString(conflictTextsRaw, company.industry);
  pushStringList(conflictTextsRaw, company.productKeywords);
  pushStringList(conflictTextsRaw, company.products);

  // M4：仅调用方已核验的法定名可参与精确一致
  pushStringList(verifiedLegalNamesRaw, company.legalNames);
  for (const reviewed of company.reviewedLegalNames ?? []) {
    pushNonEmptyString(verifiedLegalNamesRaw, reviewed?.value);
  }

  const domainCheck = validateCorporateDomain(company.domain);
  const explicitCountry = normalizeIsoCountryCode(company.country);
  const effectiveCountry = explicitCountry ?? domainCheck.inferredCountry;

  const verifiedIdentityProbes = [...new Set([company.name, ...verifiedLegalNamesRaw])]
    .map((s) => s.trim())
    .filter(Boolean)
    .map((raw) => ({
      raw,
      hasDiacritic: hasDiacriticOrUmlaut(raw),
      norm: normalizePatentAssignee(raw, { countryCode: effectiveCountry }),
    }));

  const matchesCompanyVerifiedIdentityName = (rawName: unknown): boolean => {
    if (typeof rawName !== 'string' || !rawName.trim()) return false;
    const trimmed = rawName.trim();
    const candHasDiacritic = hasDiacriticOrUmlaut(trimmed);
    const candNorm = normalizePatentAssignee(trimmed, { countryCode: effectiveCountry });
    if (!candNorm.nameNorm) return false;
    const candAscii = candNorm.nameNormAsciiFold ?? candNorm.nameNorm;
    return verifiedIdentityProbes.some((probe) => {
      const qAscii = probe.norm.nameNormAsciiFold ?? probe.norm.nameNorm;
      return evaluatePatentNameMatch(
        probe.norm.nameNorm,
        qAscii,
        candNorm.nameNorm,
        candAscii,
        { allowAsciiExact: probe.hasDiacritic || candHasDiacritic },
      ).exactIdentity;
    });
  };

  const hasMatchingOptionalRecordName = (rec: Record<string, unknown>): boolean => {
    for (const nameField of [rec.legal_name, rec.denomination, rec.company_name, rec.title]) {
      if (nameField === undefined || nameField === null) continue;
      if (typeof nameField !== 'string' || !nameField.trim()) return false;
      if (!matchesCompanyVerifiedIdentityName(nameField)) return false;
    }
    return true;
  };

  const attrs = asPlainRecord(company.attributes);
  if (attrs) {
    const chRegistry = asPlainRecord(attrs.ch_registry);
    const companiesHouseTop = asPlainRecord(attrs.companies_house);
    const inpiRneTop = asPlainRecord(attrs.inpi_rne);
    // A contradictory registry row cannot vouch for a company, even when its first country field agrees.
    const rawRegistry = asPlainRecord(attrs.registry);
    const registryCountries = new Set<string>();
    if (rawRegistry) {
      for (const field of [rawRegistry.country, rawRegistry.registered_country, rawRegistry.jurisdiction]) {
        const iso = normalizeCountryOrNameToIso(field) ?? (typeof field === 'string' && isValidUkDomesticJurisdiction(field) ? 'GB' : null);
        if (iso) registryCountries.add(iso);
      }
      const schemeCountry = registrySchemeCountry(rawRegistry);
      if (schemeCountry) registryCountries.add(schemeCountry);
    }
    const registry = registryCountries.size > 1 ? null : rawRegistry;
    const registryCountry = registryCountries.size === 1 ? [...registryCountries][0]! : null;
    if (registryCountries.size > 1) registryHygieneBlocked = true;
    const evidenceBundle = asPlainRecord(attrs.evidence_bundle);
    const opencorporates = asPlainRecord(attrs.opencorporates);
    const streamingExtraction = asPlainRecord(attrs.streaming_extraction);
    const websiteProfile = asPlainRecord(attrs.website_profile);

    // 1. 预扫公司全局注册号、跨国冲突与在案注销状态，供跨源冲突 fail-closed 与阻断旧证据包复活使用
    const observedUkCrns = new Set<string>();
    const verifiedTopUkCrns = new Set<string>();
    const observedFrSirens = new Set<string>();
    const verifiedTopFrSirens = new Set<string>();
    const inactiveCountries = new Set<string>();
    const observedOfficialCountries = new Set<string>();

    const countryMatchesCompany = (sourceCountry: string | null): boolean =>
      sourceCountry === null || effectiveCountry === null || sourceCountry === effectiveCountry;

    if (effectiveCountry === 'GB' && attrs.registration_number !== undefined) {
      const topCrn = normalizeUkCrn(attrs.registration_number);
      if (topCrn) observedUkCrns.add(topCrn.id);
    }
    if (effectiveCountry === 'FR' && attrs.registration_number !== undefined) {
      const topSiren = normalizeFrSiren(attrs.registration_number);
      if (topSiren) observedFrSirens.add(topSiren);
    }

    if (opencorporates && typeof opencorporates.jurisdiction_code === 'string') {
      const ocPrefix = opencorporates.jurisdiction_code.trim().toLowerCase().split('_')[0] ?? '';
      if ((ocPrefix === 'gb' || ocPrefix === 'uk') && countryMatchesCompany('GB')) {
        const ocCrn = normalizeUkCrn(opencorporates.company_number);
        if (ocCrn) observedUkCrns.add(ocCrn.id);
        if (evaluateRegistryRecordActiveState(opencorporates) === 'inactive') {
          inactiveCountries.add('GB');
        }
      } else if (ocPrefix === 'fr' && countryMatchesCompany('FR')) {
        const ocSiren = normalizeFrSiren(opencorporates.company_number);
        if (ocSiren) observedFrSirens.add(ocSiren);
        if (evaluateRegistryRecordActiveState(opencorporates) === 'inactive') {
          inactiveCountries.add('FR');
        }
      }
    }

    for (const ukTop of [chRegistry, companiesHouseTop]) {
      if (!ukTop) continue;
      observedOfficialCountries.add('GB');
      if (!countryMatchesCompany('GB')) continue;
      const crn = normalizeUkCrn(ukTop.company_number ?? ukTop.registry_company_no);
      if (crn) {
        observedUkCrns.add(crn.id);
        if (
          !crn.isForeignOrBranch &&
          evaluateRegistryRecordActiveState(ukTop) !== 'inactive' &&
          isValidUkDomesticJurisdiction(ukTop.jurisdiction) &&
          hasValidOptionalConfidence(ukTop.match_confidence ?? ukTop.confidence) &&
          isFreshOptionalTimestamp(ukTop._ts ?? ukTop.captured_at, effectiveNowMs, REGISTRY_EVIDENCE_TTL_MS) &&
          hasMatchingOptionalRecordName(ukTop)
        ) {
          verifiedTopUkCrns.add(crn.id);
        }
      }
      if (evaluateRegistryRecordActiveState(ukTop) === 'inactive') {
        inactiveCountries.add('GB');
      }
    }

    if (inpiRneTop) {
      observedOfficialCountries.add('FR');
      if (countryMatchesCompany('FR')) {
        const siren = normalizeFrSiren(inpiRneTop.siren ?? inpiRneTop.siret ?? inpiRneTop.registry_siren);
        if (siren) {
          observedFrSirens.add(siren);
          if (
            evaluateRegistryRecordActiveState(inpiRneTop) !== 'inactive' &&
            hasValidOptionalConfidence(inpiRneTop.match_confidence ?? inpiRneTop.confidence) &&
            isFreshOptionalTimestamp(inpiRneTop._ts ?? inpiRneTop.captured_at, effectiveNowMs, REGISTRY_EVIDENCE_TTL_MS) &&
            hasMatchingOptionalRecordName(inpiRneTop)
          ) {
            verifiedTopFrSirens.add(siren);
          }
        }
        if (evaluateRegistryRecordActiveState(inpiRneTop) === 'inactive') {
          inactiveCountries.add('FR');
        }
      }
    }

    if (registry) {
      if (registryCountry) observedOfficialCountries.add(registryCountry);
      if (countryMatchesCompany(registryCountry)) {
        const targetCc = registryCountry ?? effectiveCountry;
        if (targetCc === 'GB') {
          const crn = normalizeUkCrn(
            registry.company_number ?? registry.reg_number ?? registry.registration_number,
          );
          if (crn) {
            observedUkCrns.add(crn.id);
            if (!crn.isForeignOrBranch && evaluateRegistryRecordActiveState(registry) !== 'inactive') {
              verifiedTopUkCrns.add(crn.id);
            }
          }
        } else if (targetCc === 'FR') {
          const siren = normalizeFrSiren(
            registry.siren ?? registry.reg_number ?? registry.registration_number,
          );
          if (siren) {
            observedFrSirens.add(siren);
            if (evaluateRegistryRecordActiveState(registry) !== 'inactive') {
              verifiedTopFrSirens.add(siren);
            }
          }
        }
        if (evaluateRegistryRecordActiveState(registry) === 'inactive' && targetCc) {
          inactiveCountries.add(targetCc);
        }
      }
    }

    const webIdentity = asPlainRecord(streamingExtraction?.websiteIdentity);
    if (webIdentity) {
      if (Array.isArray(webIdentity.registrationNumbers)) {
        for (const item of webIdentity.registrationNumbers) {
          const crn = normalizeUkCrn(item);
          if (crn) observedUkCrns.add(crn.id);
        }
      }
      for (const frArr of [webIdentity.sirens, webIdentity.sirets]) {
        if (!Array.isArray(frArr)) continue;
        for (const item of frArr) {
          const siren = normalizeFrSiren(item);
          if (siren) observedFrSirens.add(siren);
        }
      }
    }

    // 核验 evidence_bundle 包级新鲜度与 subject 一致性
    let bundleEnvelopeValid = false;
    let bundleHasVerifiedSubject = false;
    if (evidenceBundle) {
      const bundleFresh =
        isFreshOptionalTimestamp(evidenceBundle.built_at, effectiveNowMs, REGISTRY_EVIDENCE_TTL_MS) &&
        isUnexpiredOptionalExpiry(evidenceBundle.expires_at ?? evidenceBundle.expiresAt, effectiveNowMs);
      const subject = asPlainRecord(evidenceBundle.subject);
      if (bundleFresh) {
        if (subject) {
          const nameOk = matchesCompanyVerifiedIdentityName(subject.name);
          let domainOk = true;
          if (subject.domain !== undefined && subject.domain !== null) {
            if (typeof subject.domain !== 'string' || !subject.domain.trim()) {
              domainOk = false;
            } else if (domainCheck.normalizedDomain) {
              const subjDom = validateCorporateDomain(subject.domain);
              domainOk = subjDom.valid && subjDom.normalizedDomain === domainCheck.normalizedDomain;
            }
          }
          let countryOk = true;
          if (subject.country !== undefined && subject.country !== null) {
            const subjCc = normalizeIsoCountryCode(
              typeof subject.country === 'string' ? subject.country : null,
            );
            countryOk = subjCc !== null && (effectiveCountry === null || subjCc === effectiveCountry);
          }
          if (nameOk && domainOk && countryOk) {
            bundleEnvelopeValid = true;
            bundleHasVerifiedSubject = true;
          }
        } else {
          // 缺失 subject 时：旧形态 sources 允许回退同国校验；v1 entries[] 仅在同主体法定名或已核注册号互证时放行
          bundleEnvelopeValid = true;
          bundleHasVerifiedSubject = false;
        }
      }
    }

    // 将包级 subject 合法的 evidence_bundle 注册号与注销状态一并纳入跨源冲突检测
    if (evidenceBundle && bundleEnvelopeValid) {
      const registerBundleFactsForConflict = (
        sourceKey: string,
        facts: Record<string, unknown> | null,
      ): void => {
        if (!facts) return;
        if (sourceKey === 'companies_house' && countryMatchesCompany('GB')) {
          observedOfficialCountries.add('GB');
          const crn = normalizeUkCrn(facts.registry_company_no ?? facts.company_number);
          if (crn) observedUkCrns.add(crn.id);
          if (evaluateRegistryRecordActiveState(facts) === 'inactive') {
            inactiveCountries.add('GB');
          }
        } else if (sourceKey === 'inpi_rne' && countryMatchesCompany('FR')) {
          observedOfficialCountries.add('FR');
          const siren = normalizeFrSiren(facts.registry_siren ?? facts.siren ?? facts.siret);
          if (siren) observedFrSirens.add(siren);
          if (evaluateRegistryRecordActiveState(facts) === 'inactive') {
            inactiveCountries.add('FR');
          }
        }
      };

      if (Array.isArray(evidenceBundle.entries)) {
        for (const rawEntry of evidenceBundle.entries) {
          const entry = asPlainRecord(rawEntry);
          if (!entry || entry.tier !== 'T1' || entry.evidence_kind !== 'registry_entry') continue;
          const sk = typeof entry.source_key === 'string' ? entry.source_key : '';
          registerBundleFactsForConflict(sk, asPlainRecord(entry.facts));
        }
      }
      const bundleSources = asPlainRecord(evidenceBundle.sources);
      if (bundleSources) {
        registerBundleFactsForConflict(
          'companies_house',
          asPlainRecord(asPlainRecord(bundleSources.companies_house)?.facts),
        );
        registerBundleFactsForConflict(
          'inpi_rne',
          asPlainRecord(asPlainRecord(bundleSources.inpi_rne)?.facts),
        );
      }
    }

    const hasMultiCountryOfficialConflict =
      effectiveCountry === null && observedOfficialCountries.size > 1;
    const hasUkCrnConflict = observedUkCrns.size > 1;
    const hasFrSirenConflict = observedFrSirens.size > 1;
    const hasSameCountryForeignUkBranchOnly =
      effectiveCountry === 'GB' &&
      observedUkCrns.size === 1 &&
      UK_FOREIGN_OR_BRANCH_CRN_PREFIX_RE.test([...observedUkCrns][0]!);
    const hasSameCountryInactive =
      (effectiveCountry !== null && inactiveCountries.has(effectiveCountry)) ||
      (effectiveCountry === null &&
        inactiveCountries.size > 0 &&
        observedOfficialCountries.size <= 1);
    const hasSameCountryRegIdConflict =
      hasMultiCountryOfficialConflict ||
      ((effectiveCountry === null || effectiveCountry === 'GB') && hasUkCrnConflict) ||
      ((effectiveCountry === null || effectiveCountry === 'FR') && hasFrSirenConflict);

    if (
      hasSameCountryInactive ||
      hasSameCountryRegIdConflict ||
      hasSameCountryForeignUkBranchOnly
    ) {
      registryHygieneBlocked = true;
    }

    // 2. M6 路径 ①：逐源校验官方工商行业码，并执行跨源二位 NACE 大类互斥拦截
    const verifiedOfficialSourceBuckets: Array<{
      readonly sourceId: string;
      readonly codes: string[];
    }> = [];

    const tryAcceptUkRecord = (
      sourceId: string,
      rec: Record<string, unknown>,
      metaContainer?: Record<string, unknown>,
      requireCorroborationWithoutSubject = false,
    ): void => {
      if (hasMultiCountryOfficialConflict || hasUkCrnConflict) return;
      if (!countryMatchesCompany('GB') || inactiveCountries.has('GB')) return;
      if (evaluateRegistryRecordActiveState(rec) === 'inactive') return;
      if (!isValidUkDomesticJurisdiction(rec.jurisdiction)) return;
      const conf =
        metaContainer?.confidence ??
        metaContainer?.match_confidence ??
        rec.match_confidence ??
        rec.confidence;
      if (!hasValidOptionalConfidence(conf)) return;
      const ts =
        metaContainer?.captured_at ?? metaContainer?._ts ?? rec._ts ?? rec.captured_at;
      if (!isFreshOptionalTimestamp(ts, effectiveNowMs, REGISTRY_EVIDENCE_TTL_MS)) return;
      if (
        !isUnexpiredOptionalExpiry(
          metaContainer?.expires_at ??
            metaContainer?.expiresAt ??
            rec.expires_at ??
            rec.expiresAt,
          effectiveNowMs,
        )
      ) {
        return;
      }
      if (!hasMatchingOptionalRecordName(rec)) return;
      const crn = normalizeUkCrn(rec.company_number ?? rec.registry_company_no);
      if (crn && crn.isForeignOrBranch) return;
      if (requireCorroborationWithoutSubject) {
        const corroboratedByCrn = crn !== null && verifiedTopUkCrns.has(crn.id);
        const corroboratedByName =
          typeof rec.legal_name === 'string' && matchesCompanyVerifiedIdentityName(rec.legal_name);
        if (!corroboratedByCrn && !corroboratedByName) return;
      }
      const codes: string[] = [];
      pushIndustryCodeValues(codes, rec.sic_codes);
      if (codes.length > 0) {
        verifiedOfficialSourceBuckets.push({ sourceId, codes });
      }
    };

    const tryAcceptFrRecord = (
      sourceId: string,
      rec: Record<string, unknown>,
      metaContainer?: Record<string, unknown>,
      requireCorroborationWithoutSubject = false,
    ): void => {
      if (hasMultiCountryOfficialConflict || hasFrSirenConflict) return;
      if (!countryMatchesCompany('FR') || inactiveCountries.has('FR')) return;
      if (evaluateRegistryRecordActiveState(rec) === 'inactive') return;
      for (const cField of [rec.country, rec.registered_country, rec.jurisdiction]) {
        if (cField !== undefined && cField !== null) {
          if (normalizeCountryOrNameToIso(cField) !== 'FR') return;
        }
      }
      const conf =
        metaContainer?.confidence ??
        metaContainer?.match_confidence ??
        rec.match_confidence ??
        rec.confidence;
      if (!hasValidOptionalConfidence(conf)) return;
      const ts =
        metaContainer?.captured_at ?? metaContainer?._ts ?? rec._ts ?? rec.captured_at;
      if (!isFreshOptionalTimestamp(ts, effectiveNowMs, REGISTRY_EVIDENCE_TTL_MS)) return;
      if (
        !isUnexpiredOptionalExpiry(
          metaContainer?.expires_at ??
            metaContainer?.expiresAt ??
            rec.expires_at ??
            rec.expiresAt,
          effectiveNowMs,
        )
      ) {
        return;
      }
      if (!hasMatchingOptionalRecordName(rec)) return;
      const siren = normalizeFrSiren(rec.siren ?? rec.siret ?? rec.registry_siren);
      if (requireCorroborationWithoutSubject) {
        const corroboratedBySiren = siren !== null && verifiedTopFrSirens.has(siren);
        const corroboratedByName =
          (typeof rec.legal_name === 'string' &&
            matchesCompanyVerifiedIdentityName(rec.legal_name)) ||
          (typeof rec.denomination === 'string' &&
            matchesCompanyVerifiedIdentityName(rec.denomination));
        if (!corroboratedBySiren && !corroboratedByName) return;
      }
      const codes: string[] = [];
      pushIndustryCodeValues(codes, rec.naf_code);
      pushIndustryCodeValues(codes, rec.naf_codes);
      pushIndustryCodeValues(codes, rec.activite_principale);
      if (codes.length > 0) {
        verifiedOfficialSourceBuckets.push({ sourceId, codes });
      }
    };

    if (chRegistry) {
      tryAcceptUkRecord('ch_registry', chRegistry);
    }
    if (companiesHouseTop) {
      tryAcceptUkRecord('companies_house', companiesHouseTop);
    }
    if (inpiRneTop) {
      tryAcceptFrRecord('inpi_rne', inpiRneTop);
    }

    if (registry && !hasMultiCountryOfficialConflict && countryMatchesCompany(registryCountry)) {
      const effRegCc = registryCountry ?? effectiveCountry;
      const regBlockedByInactive = effRegCc !== null && inactiveCountries.has(effRegCc);
      const regBlockedByIdConflict =
        (effRegCc === 'GB' && hasUkCrnConflict) || (effRegCc === 'FR' && hasFrSirenConflict);
      const regUkCrn =
        effRegCc === 'GB'
          ? normalizeUkCrn(
              registry.company_number ?? registry.reg_number ?? registry.registration_number,
            )
          : null;
      const regUkJurisdictionOk =
        effRegCc !== 'GB' ||
        registry.jurisdiction === undefined ||
        registry.jurisdiction === null ||
        isValidUkDomesticJurisdiction(registry.jurisdiction);

      if (
        !regBlockedByInactive &&
        !regBlockedByIdConflict &&
        !(regUkCrn && regUkCrn.isForeignOrBranch) &&
        regUkJurisdictionOk &&
        evaluateRegistryRecordActiveState(registry) !== 'inactive' &&
        hasValidOptionalConfidence(registry.match_confidence ?? registry.confidence) &&
        isFreshOptionalTimestamp(
          registry._ts ?? registry.captured_at,
          effectiveNowMs,
          REGISTRY_EVIDENCE_TTL_MS,
        ) &&
        isUnexpiredOptionalExpiry(registry.expires_at ?? registry.expiresAt, effectiveNowMs) &&
        hasMatchingOptionalRecordName(registry)
      ) {
        const regCodes: string[] = [];
        // 仓内真实写入字段（registry/query.ts:321-322）：registry.nace + registry.naceVersion
        pushRegistryNaceWithVersion(
          regCodes,
          registry.nace,
          registry.naceVersion ?? registry.nace_version,
          registry.scheme,
        );
        // 兼容存量重抓 PR-1 落库的 INPI NAF / SIC / NACE / WZ 命名
        pushIndustryCodeValues(regCodes, registry.naf_code);
        pushIndustryCodeValues(regCodes, registry.naf_codes);
        pushIndustryCodeValues(regCodes, registry.activite_principale);
        pushIndustryCodeValues(regCodes, registry.sic_codes);
        pushIndustryCodeValues(regCodes, registry.nace_code);
        pushIndustryCodeValues(regCodes, registry.nace_codes);
        pushIndustryCodeValues(regCodes, registry.wz_code);
        pushIndustryCodeValues(regCodes, registry.wz_codes);
        if (regCodes.length > 0) {
          verifiedOfficialSourceBuckets.push({ sourceId: 'registry', codes: regCodes });
        }
      }
    }

    if (evidenceBundle && bundleEnvelopeValid) {
      // v1 证据包落库形态：evidence_bundle.entries[]（tier='T1' && evidence_kind='registry_entry'）
      if (Array.isArray(evidenceBundle.entries)) {
        const needCorroboration = !bundleHasVerifiedSubject;
        for (let idx = 0; idx < evidenceBundle.entries.length; idx += 1) {
          const entry = asPlainRecord(evidenceBundle.entries[idx]);
          if (!entry || entry.tier !== 'T1' || entry.evidence_kind !== 'registry_entry') continue;
          const facts = asPlainRecord(entry.facts);
          if (!facts) continue;
          if (entry.source_key === 'companies_house') {
            tryAcceptUkRecord(
              `evidence_bundle.entries[${idx}]:companies_house`,
              facts,
              entry,
              needCorroboration,
            );
          } else if (entry.source_key === 'inpi_rne') {
            tryAcceptFrRecord(
              `evidence_bundle.entries[${idx}]:inpi_rne`,
              facts,
              entry,
              needCorroboration,
            );
          }
        }
      }

      // 兼容旧形态：evidence_bundle.sources.{companies_house,inpi_rne}
      const bundleSources = asPlainRecord(evidenceBundle.sources);
      if (bundleSources) {
        const chSource = asPlainRecord(bundleSources.companies_house);
        const chFacts = asPlainRecord(chSource?.facts);
        if (chSource && chFacts) {
          tryAcceptUkRecord('evidence_bundle.sources:companies_house', chFacts, chSource, false);
        }
        const inpiSource = asPlainRecord(bundleSources.inpi_rne);
        const inpiFacts = asPlainRecord(inpiSource?.facts);
        if (inpiSource && inpiFacts) {
          tryAcceptFrRecord('evidence_bundle.sources:inpi_rne', inpiFacts, inpiSource, false);
        }
      }
    }

    // 跨源二位 NACE 大类互斥检测：不同官方属性源给出零交集的二位行业大类时绝不强行并集（fail-closed）
    const bucketsWithDivisions = verifiedOfficialSourceBuckets
      .map((b) => ({
        ...b,
        divisions: new Set(
          lookupOfficialIpcPrefixesForIndustryCodes(b.codes)
            .recognizedCodes.map((code) => code.replace(/\D/gu, '').slice(0, 2))
            .filter((div) => div.length === 2),
        ),
      }))
      .filter((b) => b.divisions.size > 0);

    let hasDisjointOfficialDivisionConflict = false;
    for (let i = 0; i < bucketsWithDivisions.length; i += 1) {
      for (let j = i + 1; j < bucketsWithDivisions.length; j += 1) {
        const a = bucketsWithDivisions[i]!;
        const b = bucketsWithDivisions[j]!;
        const overlaps = [...a.divisions].some((div) => b.divisions.has(div));
        if (!overlaps) {
          hasDisjointOfficialDivisionConflict = true;
          break;
        }
      }
      if (hasDisjointOfficialDivisionConflict) break;
    }

    if (!hasDisjointOfficialDivisionConflict) {
      for (const bucket of verifiedOfficialSourceBuckets) {
        for (const code of bucket.codes) {
          officialCodesRaw.push(code);
        }
      }
    }

    // 3. B1 路径 ②：仅取受控产品级字段（绝不读取 company_website_overview / partnerBrands / description / website_profile.evidence）
    pushStringList(directTextsRaw, attrs.product_keywords);
    pushStringList(directTextsRaw, attrs.products);
    pushStringList(conflictTextsRaw, attrs.products);

    if (Array.isArray(attrs.product_details)) {
      for (const item of attrs.product_details) {
        const obj = asPlainRecord(item);
        if (!obj) continue;
        pushNonEmptyString(directTextsRaw, obj.name);
      }
    }

    // 流式绿色事实产品证据：attributes.streaming_extraction.mainProducts（同域安全 HTTPS + 30d 新鲜度 + websiteIdentity 无冲突）
    if (streamingExtraction && domainCheck.valid && domainCheck.normalizedDomain) {
      let streamingValid = false;
      if (
        typeof streamingExtraction.homepageUrl === 'string' &&
        streamingExtraction.homepageUrl.length <= 2048 &&
        !/[?#\\\s\p{Cc}\p{Cf}]/u.test(streamingExtraction.homepageUrl) &&
        isFreshRequiredTimestamp(
          streamingExtraction.profileObservedAt,
          effectiveNowMs,
          STREAMING_EXTRACTION_TTL_MS,
        ) &&
        isUnexpiredOptionalExpiry(
          streamingExtraction.expiresAt ?? streamingExtraction.expires_at,
          effectiveNowMs,
        )
      ) {
        try {
          const parsedHome = new URL(streamingExtraction.homepageUrl);
          if (
            parsedHome.protocol === 'https:' &&
            !parsedHome.username &&
            !parsedHome.password
          ) {
            const homeDomainCheck = validateCorporateDomain(parsedHome.hostname);
            if (
              homeDomainCheck.valid &&
              homeDomainCheck.normalizedDomain === domainCheck.normalizedDomain
            ) {
              streamingValid = true;
            }
          }
        } catch {
          streamingValid = false;
        }
      }

      if (streamingValid && webIdentity) {
        if (
          webIdentity.linkedBrandDomain !== undefined &&
          webIdentity.linkedBrandDomain !== null &&
          String(webIdentity.linkedBrandDomain).trim().length > 0
        ) {
          streamingValid = false;
        }
        if (
          streamingValid &&
          Array.isArray(webIdentity.registeredCountries) &&
          webIdentity.registeredCountries.length > 0
        ) {
          const webCountries = webIdentity.registeredCountries
            .map((c) => (typeof c === 'string' ? normalizeIsoCountryCode(c) : null))
            .filter((c): c is string => c !== null);
          if (
            webCountries.length === 0 ||
            (effectiveCountry !== null && !webCountries.includes(effectiveCountry)) ||
            (observedOfficialCountries.size === 1 &&
              !webCountries.includes([...observedOfficialCountries][0]!))
          ) {
            streamingValid = false;
          }
        }
        if (streamingValid && Array.isArray(webIdentity.registrationNumbers) && webIdentity.registrationNumbers.length > 0) {
          if (hasUkCrnConflict) streamingValid = false;
        }
        if (
          streamingValid &&
          ((Array.isArray(webIdentity.sirens) && webIdentity.sirens.length > 0) ||
            (Array.isArray(webIdentity.sirets) && webIdentity.sirets.length > 0))
        ) {
          if (hasFrSirenConflict) streamingValid = false;
        }
        if (
          streamingValid &&
          Array.isArray(webIdentity.germanRegisterKeys) &&
          webIdentity.germanRegisterKeys.length > 0 &&
          typeof websiteProfile?.register_key === 'string' &&
          websiteProfile.register_key.trim().length > 0 &&
          !webIdentity.germanRegisterKeys.includes(websiteProfile.register_key.trim())
        ) {
          streamingValid = false;
        }
        if (
          streamingValid &&
          Array.isArray(webIdentity.germanRegisters) &&
          webIdentity.germanRegisters.length > 0 &&
          opencorporates &&
          typeof opencorporates.jurisdiction_code === 'string' &&
          opencorporates.jurisdiction_code.trim().toLowerCase().split('_')[0] === 'de' &&
          typeof opencorporates.company_number === 'string'
        ) {
          const ocDeReg = opencorporates.company_number.replace(/\s/gu, '').toUpperCase();
          if (/^HR[AB]\d{1,6}[A-Z]{0,2}$/u.test(ocDeReg)) {
            const webDeRegs = webIdentity.germanRegisters
              .filter((v): v is string => typeof v === 'string')
              .map((v) => v.replace(/\s/gu, '').toUpperCase());
            if (webDeRegs.length > 0 && !webDeRegs.includes(ocDeReg)) {
              streamingValid = false;
            }
          }
        }
        if (
          streamingValid &&
          (registryHygieneBlocked || hasUkCrnConflict || hasFrSirenConflict)
        ) {
          streamingValid = false;
        }
      } else if (streamingValid && registryHygieneBlocked) {
        streamingValid = false;
      }

      if (streamingValid) {
        const cleanMainProducts = sanitizeStreamingProductLabels(streamingExtraction.mainProducts);
        for (const prod of cleanMainProducts) {
          directTextsRaw.push(prod);
          conflictTextsRaw.push(prod);
        }
      }
    }

    const wikidata = asPlainRecord(attrs.wikidata);
    if (wikidata) {
      let wikidataSameEntity =
        hasValidOptionalConfidence(wikidata.match_confidence ?? wikidata.confidence) &&
        isFreshOptionalTimestamp(
          wikidata._ts ?? wikidata.captured_at,
          effectiveNowMs,
          REGISTRY_EVIDENCE_TTL_MS,
        );

      if (wikidataSameEntity && typeof wikidata.website === 'string' && wikidata.website.trim()) {
        const wikiDom =
          validateCorporateDomain(wikidata.website).normalizedDomain ??
          normalizeDomain(wikidata.website);
        const compDom = domainCheck.normalizedDomain ?? normalizeDomain(company.domain);
        if (!wikiDom || (compDom && wikiDom !== compDom)) {
          wikidataSameEntity = false;
        }
      }

      if (wikidataSameEntity && effectiveCountry !== null) {
        const rawWikiCountry = wikidata.country;
        if (typeof rawWikiCountry === 'string' && rawWikiCountry.trim()) {
          const trimmedWc = rawWikiCountry.trim();
          if (/^Q\d+$/u.test(trimmedWc)) {
            const expectedQid = effectiveCountry === 'LU' ? 'Q32' : mapCountryToQid(effectiveCountry);
            if (!expectedQid || trimmedWc !== expectedQid) {
              wikidataSameEntity = false;
            }
          } else {
            const wikiIso = normalizeCountryOrNameToIso(trimmedWc);
            if (!wikiIso || wikiIso !== effectiveCountry) {
              wikidataSameEntity = false;
            }
          }
        }
        if (
          wikidataSameEntity &&
          typeof wikidata.country_qid === 'string' &&
          wikidata.country_qid.trim()
        ) {
          const expectedQid = effectiveCountry === 'LU' ? 'Q32' : mapCountryToQid(effectiveCountry);
          if (!expectedQid || wikidata.country_qid.trim() !== expectedQid) {
            wikidataSameEntity = false;
          }
        }
      }

      if (wikidataSameEntity) {
        pushStringList(directTextsRaw, wikidata.products);
      }
    }

    const digitalFootprint = asPlainRecord(attrs.digital_footprint);
    if (digitalFootprint && Array.isArray(digitalFootprint.structured_products)) {
      for (const item of digitalFootprint.structured_products) {
        if (typeof item === 'string') {
          pushNonEmptyString(directTextsRaw, item);
        } else {
          const obj = asPlainRecord(item);
          if (obj) {
            pushNonEmptyString(directTextsRaw, obj.name);
          }
        }
      }
    }

    // M4：attributes 中未经 FieldEvidence 核验的 legal_name 仅作为普通别名，绝不授予 exactIdentity
    if (websiteProfile) {
      pushNonEmptyString(unverifiedAliasNamesRaw, websiteProfile.legal_name);
    }
    const gleif = asPlainRecord(attrs.gleif);
    if (gleif) {
      pushNonEmptyString(unverifiedAliasNamesRaw, gleif.legal_name);
    }
    const vies = asPlainRecord(attrs.vies);
    if (vies) {
      pushNonEmptyString(unverifiedAliasNamesRaw, vies.legal_name);
    }
  }

  if (!registryHygieneBlocked) {
    for (const c of callerOfficialCodesRaw) {
      officialCodesRaw.unshift(c);
    }
  }

  const verifiedSet = new Set(
    [company.name, ...verifiedLegalNamesRaw].map((s) => s.trim().toLowerCase()).filter(Boolean),
  );
  const unverifiedAliasNames = [...new Set(unverifiedAliasNamesRaw)].filter(
    (s) => !verifiedSet.has(s.trim().toLowerCase()),
  );

  return {
    officialIndustryCodes: [...new Set(officialCodesRaw)],
    directEvidenceTexts: [...new Set(directTextsRaw)],
    conflictTexts: [...new Set(conflictTextsRaw)],
    verifiedLegalNames: [...new Set(verifiedLegalNamesRaw)],
    unverifiedAliasNames,
    ...(registryHygieneBlocked ? { registryHygieneBlocked: true } : {}),
  };
}

export interface RepresentativePatentItem {
  readonly publicationNumber: string;
  readonly title: string | null;
  readonly abstractSnippet?: string | null;
  readonly filingDate: number | null;
  readonly publicationDate: number | null;
  readonly googlePatentsUrl: string;
  readonly primaryCpc?: string | null;
  readonly primaryCpcSubclassTitle?: string | null;
  readonly entityStatus?: string | null;
  readonly pctNumber?: string | null;
  readonly researchTopTerms?: ReadonlyArray<string>;
  readonly researchSimilarPubNumbers?: ReadonlyArray<string>;
}

export interface AssigneeCandidateForMatch {
  readonly id: number;
  readonly nameNorm: string;
  readonly nameNormAsciiFold: string | null;
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
  readonly hasLegalForm?: boolean;
  readonly entityKind: PatentEntityKind;
  readonly isNaturalPerson: boolean;
  readonly rawNameVariants: ReadonlyArray<string>;
  readonly inferredOperatingCountry: string | null;
  readonly secondaryOperatingCountry: string | null;
  readonly operatingAssigneeDictId: number | null;
  readonly shellPenetrationMethod?: ShellPenetrationMethod | null;
  readonly shellUnresolved: boolean;
  readonly totalPubCount: number;
  readonly familyCount: number;
  readonly recentPubCount: number;
  readonly latestFilingDate: number | null;
  readonly topCpcCodes: ReadonlyArray<string>;
  readonly topIpcCodes: ReadonlyArray<string>;
  readonly primaryCpcPrefixCounts?: Readonly<Record<string, number>>;
  readonly representativePatents?: ReadonlyArray<RepresentativePatentItem>;
}

export interface PatentMatchOptions {
  /**
   * 字典构建时间早于 #1334（2026-12-07T09:58:23Z）时为 true：
   * 名称含日文假名或韩文谚文的候选一律封顶 PENDING_DOMAIN_TECH_VERIFY，字典全量重建后自动解除。
   */
  readonly legacyKanaHangulDict?: boolean;
  /**
   * 候选检索结果因条数上限被截断时为 true：封顶 PENDING_DOMAIN_TECH_VERIFY 防止漏看次佳候选导致 margin 虚高。
   */
  readonly candidatesTruncated?: boolean;
  /**
   * 可选校验基准时间戳（毫秒），用于确定性验证 30d/180d 新鲜度与过期时间；未传取当前时间。
   */
  readonly nowMs?: number;
}

export interface GooglePatentsEvidenceSourcePayload {
  readonly source_page: string;
  readonly _ts: string;
  readonly match_confidence: number;
  readonly applicant_name: string;
  readonly patent_count: number;
  readonly family_count: number;
  readonly recent_patent_count: number;
  readonly cpc_codes: string[];
  readonly cpc_subclass_labels: CpcClassificationLabel[];
  readonly ipc_codes: string[];
  readonly latest_filing_year: number | null;
  readonly representative_patents: RepresentativePatentItem[];
  readonly attribution: string;
}

export interface PatentCompanyMatchOutcome {
  readonly status: PatentCompanyMatchStatus;
  readonly matchedAssigneeId: number | null;
  readonly matchedApplicantName: string | null;
  readonly nameScore: number;
  readonly margin: number;
  readonly resolvedCompanyCountry: string | null;
  readonly matchedAssigneeCountries: string[];
  readonly techOverlapDomains: string[];
  readonly nonCorporateCandidateCount: number;
  readonly reason: string;
  readonly evidenceSource: GooglePatentsEvidenceSourcePayload | null;
}

const NON_CORPORATE_DOMAIN_HOSTS = new Set<string>([
  'linkedin.com',
  'facebook.com',
  'instagram.com',
  'twitter.com',
  'x.com',
  'youtube.com',
  'tiktok.com',
  'wikipedia.org',
  'wikidata.org',
  'bloomberg.com',
  'dnb.com',
  'zoominfo.com',
  'crunchbase.com',
  'kompass.com',
  'europages.com',
  'europages.de',
  'europages.fr',
  'europages.it',
  'wlw.de',
  'gelbeseiten.de',
  'pagesjaunes.fr',
  'paginegialle.it',
  'yell.com',
  'alibaba.com',
  'made-in-china.com',
  'globalsources.com',
  'amazon.com',
  'amazon.de',
  'amazon.co.uk',
  'ebay.com',
  'ebay.de',
  'sedoparking.com',
  'hugedomains.com',
  'afternic.com',
  'dan.com',
  'bodis.com',
  'parkingcrew.net',
  // 免费建站/博客/托管域（S12）
  'wixsite.com',
  'blogspot.com',
  'github.io',
  'wordpress.com',
  'squarespace.com',
  'weebly.com',
  'webflow.io',
  'netlify.app',
  'vercel.app',
  'pages.dev',
  'jimdofree.com',
  'strikingly.com',
  'myshopify.com',
  'godaddysites.com',
  'carrd.co',
  'tumblr.com',
  'medium.com',
]);

const FREE_HOSTING_SUBDOMAIN_PREFIXES = ['sites.google.com'];

const NATIONAL_CCTLD_TO_COUNTRY: Readonly<Record<string, string>> = {
  de: 'DE',
  fr: 'FR',
  it: 'IT',
  nl: 'NL',
  es: 'ES',
  ch: 'CH',
  at: 'AT',
  be: 'BE',
  se: 'SE',
  pl: 'PL',
  ca: 'CA',
  jp: 'JP',
  mx: 'MX',
  uk: 'GB',
  lu: 'LU',
  ie: 'IE',
  dk: 'DK',
  fi: 'FI',
  no: 'NO',
  pt: 'PT',
  cz: 'CZ',
  sk: 'SK',
  hu: 'HU',
  ro: 'RO',
  bg: 'BG',
  gr: 'GR',
  hr: 'HR',
  si: 'SI',
  lt: 'LT',
  lv: 'LV',
  ee: 'EE',
  au: 'AU',
  nz: 'NZ',
  tr: 'TR',
  br: 'BR',
  my: 'MY',
  cn: 'CN',
  in: 'IN',
  kr: 'KR',
  sg: 'SG',
  il: 'IL',
  za: 'ZA',
  ar: 'AR',
  cl: 'CL',
};

const COUNTRY_CODE_ALIASES: Readonly<Record<string, string>> = {
  UK: 'GB',
  EL: 'GR',
};

function normalizeIsoCountryCode(raw?: string | null): string | null {
  const upper = (raw ?? '').trim().toUpperCase();
  if (!/^[A-Z]{2}$/.test(upper)) return null;
  if (upper === 'EP' || upper === 'WO') return null;
  return COUNTRY_CODE_ALIASES[upper] ?? upper;
}

// 仅保留纯国家/洲际地理修饰尾词（且命中时只作 0.92 候选提示，封顶 PENDING_DOMAIN_TECH_VERIFY）
const PURE_GEO_TAIL_TOKENS = new Set<string>([
  'deutschland',
  'germany',
  'europe',
  'uk',
  'italia',
  'italy',
  'france',
  'espana',
  'spain',
  'nederland',
  'netherlands',
  'schweiz',
  'switzerland',
  'oesterreich',
  'austria',
  'belgium',
  'belgique',
  'sverige',
  'sweden',
  'polska',
  'poland',
  'mexico',
  'usa',
  'canada',
  'japan',
]);

// 专利标题与企业泛化介绍中的通用工程/商业停用词，严禁凭这些词判定产品技术相关性或触发跨界误撞
const GENERIC_TECH_STOPWORDS = new Set<string>([
  'system',
  'systems',
  'systeme',
  'device',
  'devices',
  'method',
  'methods',
  'apparatus',
  'machine',
  'machines',
  'machin',
  'equipment',
  'equip',
  'unit',
  'units',
  'control',
  'controller',
  'controllers',
  'controll',
  'module',
  'modules',
  'assembly',
  'assemblies',
  'process',
  'processes',
  'processing',
  'industrial',
  'industry',
  'industries',
  'automatic',
  'automated',
  'automation',
  'automat',
  'smart',
  'digital',
  'electronic',
  'electronics',
  'electric',
  'electrical',
  'electr',
  'mechanical',
  'component',
  'components',
  'product',
  'products',
  'solution',
  'solutions',
  'technology',
  'technologies',
  'techn',
  'technik',
  'material',
  'materials',
  'element',
  'elements',
  'structure',
  'structures',
  'mechanism',
  'instrument',
  'instruments',
  'arrangement',
  'manufacturing',
  'manufacture',
  'manufactur',
  'manufacturer',
  'manufacturers',
  'machinery',
  'production',
  'application',
  'applications',
  'service',
  'services',
  'sensor',
  'sensors',
  'sens',
  'tool',
  'tools',
  'part',
  'parts',
  'supply',
  'supplies',
  'international',
  'global',
  'group',
  'basic',
  'related',
  'relat',
  'repair',
  'development',
  'develop',
  'distribution',
  'distribut',
  'management',
  'manage',
  'operation',
  'operations',
  'operat',
  'performing',
  'perform',
  'treating',
  'treat',
  'quality',
  'custom',
  'standard',
  'standards',
  'complete',
  'complet',
  'universal',
  'means',
  'mean',
  'goods',
  'good',
  'advanced',
  'advanc',
  // #1328 审查实测确认的 NACE/行业描述高频噪声词与误撞词干
  'producer',
  'producers',
  'produc',
  'office',
  'offices',
  'offic',
  'interior',
  'interiors',
  'interi',
  'mobile',
  'mobil',
  'program',
  'programming',
  'programmable',
  'programm',
  'programmabl',
  'record',
  'recorded',
  'recording',
  'reproduction',
  'reproduct',
  'employment',
  'employ',
  'pension',
  'pensions',
  'pens',
  'road',
  'roads',
  'construction',
  'construct',
  'drive',
  'drives',
  'driving',
  'driv',
  'bearing',
  'bearings',
  'bear',
  'semi',
  'fabricate',
  'fabricated',
  'fabrication',
  'fabricat',
  'preserve',
  'preserving',
  'preservation',
  'preserv',
  'restaurant',
  'restaurants',
  'panel',
  'panels',
  'line',
  'lines',
  'solar',
  'shoe',
  'shoes',
  'design',
  'retail',
  'wholesale',
  'trading',
  'agency',
  'advisory',
  'consultancy',
  'consulting',
  'staffing',
  'temporary',
  'freight',
  'transport',
  'forwarding',
  'storage',
  'warehousing',
  'brokerage',
  'financial',
  'general',
  'purpose',
  'special',
  'residential',
  'building',
  'buildings',
  'activity',
  'activities',
  'media',
  'technical',
  'preparation',
  'preparations',
  'preparat',
  'accessory',
  'accessories',
  'accessori',
  'trailer',
  'trailers',
  'installation',
  'install',
  'maintenance',
  'mainten',
  'power',
  'energy',
  'data',
  'information',
  'work',
  'working',
  'handling',
  'handl',
  'cutting',
  'cutt',
  'forming',
  'form',
  'shaping',
  'shap',
  'testing',
  'test',
  'measuring',
  'measur',
  'light',
  'heat',
  'water',
  'fluid',
  'metal',
  'metals',
  'plastic',
  'plastics',
  'rubber',
  'wood',
  'paper',
  'glass',
  'stone',
  'vorrichtung',
  'verfahren',
  'anlage',
  'anlagen',
  'geraet',
  'geraete',
  // 长文本描述（description / business_text）与专利摘要的通用功能词、商业套话及专利模板词，防跨行业误撞
  'from',
  'with',
  'that',
  'this',
  'which',
  'where',
  'when',
  'while',
  'into',
  'onto',
  'over',
  'under',
  'through',
  'between',
  'among',
  'about',
  'after',
  'before',
  'during',
  'without',
  'within',
  'across',
  'along',
  'around',
  'against',
  'toward',
  'towards',
  'upon',
  'above',
  'below',
  'their',
  'there',
  'these',
  'those',
  'they',
  'them',
  'then',
  'than',
  'have',
  'been',
  'being',
  'were',
  'will',
  'would',
  'could',
  'should',
  'must',
  'shall',
  'does',
  'done',
  'also',
  'only',
  'just',
  'very',
  'well',
  'more',
  'most',
  'much',
  'many',
  'some',
  'such',
  'same',
  'other',
  'each',
  'both',
  'every',
  'either',
  'neither',
  'here',
  'what',
  'whose',
  'whom',
  'your',
  'ours',
  'itself',
  'themselves',
  'provide',
  'provides',
  'providing',
  'provided',
  'include',
  'includes',
  'including',
  'included',
  'comprise',
  'comprises',
  'comprising',
  'comprised',
  'contain',
  'contains',
  'containing',
  'contained',
  'enable',
  'enables',
  'enabling',
  'enabled',
  'allow',
  'allows',
  'allowing',
  'allowed',
  'ensure',
  'ensures',
  'ensuring',
  'ensured',
  'reduce',
  'reduces',
  'reducing',
  'reduced',
  'improve',
  'improves',
  'improving',
  'improved',
  'increase',
  'increases',
  'increasing',
  'increased',
  'offer',
  'offers',
  'offering',
  'offered',
  'deliver',
  'delivers',
  'delivering',
  'delivered',
  'create',
  'creates',
  'creating',
  'created',
  'build',
  'building',
  'built',
  'make',
  'makes',
  'making',
  'made',
  'used',
  'using',
  'uses',
  'utilize',
  'utilizes',
  'utilizing',
  'utilized',
  'based',
  'designed',
  'developed',
  'configured',
  'adapted',
  'connected',
  'coupled',
  'mounted',
  'positioned',
  'arranged',
  'located',
  'disposed',
  'formed',
  'defined',
  'selected',
  'determined',
  'controlled',
  'operated',
  'applied',
  'associated',
  'combined',
  'integrated',
  'supported',
  'support',
  'supports',
  'supporting',
  'require',
  'requires',
  'requiring',
  'required',
  'produce',
  'produces',
  'producing',
  'produced',
  'receive',
  'receives',
  'receiving',
  'received',
  'supplying',
  'supplied',
  'high',
  'higher',
  'highest',
  'large',
  'larger',
  'largest',
  'small',
  'smaller',
  'smallest',
  'wide',
  'wider',
  'long',
  'longer',
  'short',
  'shorter',
  'fast',
  'faster',
  'rapid',
  'easy',
  'simple',
  'full',
  'best',
  'better',
  'great',
  'main',
  'major',
  'primary',
  'secondary',
  'first',
  'second',
  'third',
  'least',
  'single',
  'multiple',
  'several',
  'various',
  'different',
  'specific',
  'certain',
  'particular',
  'possible',
  'available',
  'suitable',
  'effective',
  'efficient',
  'reliable',
  'flexible',
  'durable',
  'compact',
  'modular',
  'portable',
  'stable',
  'safe',
  'clean',
  'modern',
  'leading',
  'local',
  'broad',
  'strong',
  'lower',
  'upper',
  'inner',
  'outer',
  'front',
  'rear',
  'side',
  'base',
  'body',
  'head',
  'face',
  'edge',
  'wall',
  'surface',
  'layer',
  'region',
  'zone',
  'area',
  'space',
  'field',
  'level',
  'rate',
  'step',
  'stage',
  'phase',
  'mode',
  'type',
  'kind',
  'size',
  'shape',
  'range',
  'ratio',
  'value',
  'number',
  'amount',
  'degree',
  'time',
  'period',
  'cycle',
  'speed',
  'load',
  'force',
  'output',
  'input',
  'result',
  'effect',
  'cost',
  'price',
  'need',
  'demand',
  'market',
  'customer',
  'client',
  'user',
  'company',
  'world',
  'worldwide',
  'year',
  'since',
  'history',
  'experience',
  'expertise',
  'team',
  'staff',
  'people',
  'partner',
  'brand',
  'portfolio',
  'capability',
  'requirement',
  'specification',
  'feature',
  'benefit',
  'advantage',
  'performance',
  'efficiency',
  'reliability',
  'accuracy',
  'precision',
  'flexibility',
  'sustainability',
  'safety',
  'stability',
  'durability',
  'environment',
  'environmental',
  'protection',
  'condition',
  'state',
  'status',
  'position',
  'direction',
  'distance',
  'height',
  'width',
  'length',
  'depth',
  'weight',
  'mass',
  'volume',
  'capacity',
  'density',
  'portion',
  'section',
  'segment',
  'member',
  'piece',
  'item',
  'object',
  'target',
  'source',
  'plurality',
  'thereof',
  'wherein',
  'thereby',
  'herein',
  'according',
  'present',
  'invention',
  'disclosure',
  'embodiment',
  'example',
  'aspect',
  'described',
  'shown',
  'illustrate',
  'relates',
  'relating',
  'concerning',
  'respect',
  'order',
  'manner',
  'case',
  'point',
  'further',
  'additional',
  'furthermore',
  'moreover',
  'however',
  'therefore',
  'thus',
  'hence',
  'headquartered',
  'founded',
  'established',
  'specialized',
  'specializes',
  'specializing',
  'dedicated',
  'focused',
  'known',
  'certified',
  'certification',
  'europe',
  'european',
  'america',
  'american',
  'asia',
  'germany',
  'german',
  'france',
  'french',
  'italy',
  'italian',
  'spain',
  'spanish',
  'japan',
  'japanese',
  'british',
  'dutch',
  'swiss',
  'china',
  'chinese',
  'country',
  'business',
  'enterprise',
  'corporation',
  'limited',
  'commercial',
  'sector',
  // 德法意西常用虚词与描述高频词
  'oder',
  'aber',
  'auch',
  'fuer',
  'ueber',
  'unter',
  'durch',
  'nach',
  'beim',
  'sowie',
  'wird',
  'werden',
  'sind',
  'sein',
  'haben',
  'kann',
  'koennen',
  'eine',
  'einer',
  'eines',
  'einem',
  'einen',
  'dass',
  'diese',
  'dieser',
  'dieses',
  'diesem',
  'diesen',
  'welche',
  'welcher',
  'welches',
  'sich',
  'nicht',
  'mehr',
  'sehr',
  'immer',
  'alle',
  'aller',
  'alles',
  'avec',
  'pour',
  'dans',
  'sans',
  'sous',
  'entre',
  'comme',
  'plus',
  'sont',
  'etre',
  'avoir',
  'peut',
  'cette',
  'tout',
  'tous',
  'toutes',
  'leur',
  'leurs',
  'mais',
  'aussi',
  'notre',
  'votre',
  'nous',
  'vous',
  'elle',
  'elles',
  'dont',
  'selon',
  'permet',
  'permettant',
  'comprenant',
  'dalla',
  'della',
  'delle',
  'degli',
  'nella',
  'nelle',
  'sulla',
  'sono',
  'come',
  'anche',
  'tutti',
  'tutte',
  'questo',
  'questa',
  'questi',
  'queste',
  'attraverso',
  'mediante',
  'para',
  'como',
  'sobre',
  'desde',
  'hasta',
  'donde',
  'cuando',
  'todos',
  'todas',
  'este',
  'esta',
  'estos',
  'estas',
  'tiene',
  'puede',
  'traves',
]);

// M2：常见纯通用商业/行业公司名词表（公司名所有词均落入此表或停用词/地理词时，封顶 PENDING 防同名小企业误并）
const GENERIC_COMPANY_NAME_TOKENS = new Set<string>([
  ...GENERIC_TECH_STOPWORDS,
  ...PURE_GEO_TAIL_TOKENS,
  'precision',
  'engineering',
  'engineer',
  'engineers',
  'tech',
  'national',
  'european',
  'united',
  'modern',
  'commercial',
  'business',
  'enterprise',
  'enterprises',
  'holding',
  'holdings',
  'capital',
  'partner',
  'partners',
  'associate',
  'associates',
  'venture',
  'ventures',
  'research',
  'works',
  'factory',
  'tooling',
  'dynamics',
  'mechanics',
  'optics',
  'robotics',
  'hydraulics',
  'pneumatics',
  'thermal',
  'automotive',
  'aerospace',
  'furniture',
  'textile',
  'textiles',
  'food',
  'foods',
  'beverage',
  'beverages',
  'packaging',
  'printing',
  'software',
  'network',
  'networks',
  'communication',
  'communications',
  'telecom',
  'security',
  'safety',
  'environmental',
  'green',
  'clean',
  'medical',
  'pharma',
  'chemical',
  'chemicals',
  'logistics',
  'trade',
  'euro',
  'nord',
  'sued',
  'ost',
  'west',
  'north',
  'south',
  'east',
  'central',
  'pacific',
  'atlantic',
  'american',
  'british',
  'german',
  'french',
  'italian',
  'dutch',
  'swiss',
  'spanish',
  'pro',
  'plus',
  'prime',
  'first',
  'best',
  'top',
  'new',
  'direct',
  'express',
  'total',
  'integrated',
  'innovative',
  'innovation',
  'innovations',
  'creative',
  'concept',
  'concepts',
  'project',
  'projects',
  'supply',
  'sales',
  'marketing',
  'digital',
  'online',
  'cloud',
  'it',
]);

// 西语/欧陆常见人名连接介词（不计入独立姓名实词，用于识别 4 词及以上双姓自然人）
const PERSON_NAME_PARTICLES = new Set<string>([
  'de',
  'del',
  'la',
  'las',
  'los',
  'y',
  'da',
  'do',
  'dos',
  'das',
  'van',
  'von',
  'der',
  'den',
  'di',
  'du',
]);

const KANA_OR_HANGUL_RE = /[\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAS_UMLAUT_OR_DIACRITIC_RE = /[äöüßÄÖÜæøåÆØÅ]|[\u0300-\u036f]/u;

function hasDiacriticOrUmlaut(raw: string): boolean {
  return (
    /[äöüßÄÖÜæøåÆØÅ]/u.test(raw) ||
    HAS_UMLAUT_OR_DIACRITIC_RE.test(raw.normalize('NFD'))
  );
}

export interface CpcMacroSectorDefinition {
  readonly id: string;
  readonly sectionSymbol: string;
  readonly officialCpcSource: string;
  readonly cpcPrefixes: ReadonlyArray<string>;
  readonly stemSet: ReadonlySet<string>;
  readonly bigramSet: ReadonlySet<string>;
  readonly zhTerms: ReadonlyArray<string>;
}

/**
 * 基于 BigQuery `patents-public-data.cpc.definition` 官方定义快照（`lastModifiedTime = 2026-06-01T21:25:12.711Z`，
 * 254,274 行，本地快照 SHA-256 `38e67da4eb7b4f631250663f32e276b846ab69e10802be89fda9d5a14b53684c`）
 * 按 level=2 部、level=4 大类、level=5 小类层级自动生成的 22 个官方宏观技术部类。
 * 注意：该映射表仅用于跨行业明确冲突检测（`REJECTED_TECH_MISMATCH`），不再用于放行 `MATCHED_AUTO`。
 */
export const CPC_OFFICIAL_MACRO_SECTORS: ReadonlyArray<CpcMacroSectorDefinition> =
  CPC_OFFICIAL_MACRO_SECTOR_RECORDS.map((rec) => ({
    id: rec.id,
    sectionSymbol: rec.sectionSymbol,
    officialCpcSource: `${CPC_DEFINITION_SOURCE_METADATA.sourceTable} (${CPC_DEFINITION_SOURCE_METADATA.sourceLastModifiedIso}, sha256=${CPC_DEFINITION_SOURCE_METADATA.snapshotSha256.slice(0, 12)}): ${rec.officialSubsectionHeading}`,
    cpcPrefixes: [...rec.subclassSymbols, ...rec.classSymbols],
    stemSet: new Set(rec.officialTitleStems),
    bigramSet: new Set(rec.officialTitleBigrams),
    zhTerms: rec.officialHeadingZhTerms,
  }));

// 仅保留在 22 个宏观部类中**唯一归属某 1 个部类**且非通用停用词的专属词干，防止多义/跨部类词干触发误拒
const EXCLUSIVE_SECTOR_STEM_TO_SECTOR: ReadonlyMap<string, string> = (() => {
  const stemToSectors = new Map<string, string[]>();
  for (const sector of CPC_OFFICIAL_MACRO_SECTORS) {
    for (const st of sector.stemSet) {
      if (st.length < 4 || GENERIC_TECH_STOPWORDS.has(st)) continue;
      const arr = stemToSectors.get(st) ?? [];
      arr.push(sector.id);
      stemToSectors.set(st, arr);
    }
  }
  const unique = new Map<string, string>();
  for (const [st, sectors] of stemToSectors.entries()) {
    if (sectors.length === 1) {
      unique.set(st, sectors[0]!);
    }
  }
  return unique;
})();

// 预编译前缀长度倒序索引：4 位官方小类优先命中，其次回退 3 位官方大类（兼容如 H01L 历史编码归入 H01）
const SORTED_CPC_PREFIX_BINDINGS: ReadonlyArray<{
  readonly prefix: string;
  readonly sectorId: string;
}> = CPC_OFFICIAL_MACRO_SECTORS.flatMap((sector) =>
  sector.cpcPrefixes.map((prefix) => ({
    prefix: prefix.toUpperCase(),
    sectorId: sector.id,
  })),
).sort((a, b) => b.prefix.length - a.prefix.length);

export function mapCpcCodeToOfficialSector(rawCode: string): string | null {
  const clean = rawCode.replace(/\s+/gu, '').toUpperCase();
  if (!clean || clean.startsWith('Y')) return null;
  for (const item of SORTED_CPC_PREFIX_BINDINGS) {
    if (clean.startsWith(item.prefix)) {
      return item.sectorId;
    }
  }
  return null;
}

export function validateCorporateDomain(rawDomain?: string | null): {
  valid: boolean;
  normalizedDomain: string | null;
  inferredCountry: string | null;
} {
  const normalized = normalizeDomain(rawDomain);
  if (!normalized) {
    return { valid: false, normalizedDomain: null, inferredCountry: null };
  }
  const lowerHost = normalized.toLowerCase();
  if (
    FREE_HOSTING_SUBDOMAIN_PREFIXES.some(
      (h) => lowerHost === h || lowerHost.endsWith(`.${h}`),
    )
  ) {
    return { valid: false, normalizedDomain: normalized, inferredCountry: null };
  }
  const parsed = parseDomain(normalized);
  if (
    !parsed.domain ||
    !parsed.isIcann ||
    parsed.isIp ||
    NON_CORPORATE_DOMAIN_HOSTS.has(parsed.domain.toLowerCase())
  ) {
    return { valid: false, normalizedDomain: normalized, inferredCountry: null };
  }

  const suffixParts = (parsed.publicSuffix ?? '').toLowerCase().split('.').filter(Boolean);
  const lastTld = suffixParts[suffixParts.length - 1] ?? '';
  const inferredCountry = NATIONAL_CCTLD_TO_COUNTRY[lastTld] ?? null;

  return {
    valid: true,
    normalizedDomain: parsed.domain.toLowerCase(),
    inferredCountry,
  };
}

export function evaluatePatentNameMatch(
  companyNorm: string,
  companyAscii: string,
  assigneeNorm: string,
  assigneeAscii: string,
  options?: { readonly allowAsciiExact?: boolean },
): { score: number; exactIdentity: boolean } {
  if (!companyNorm || !assigneeNorm) return { score: 0, exactIdentity: false };
  if (companyNorm === assigneeNorm) return { score: 1.0, exactIdentity: true };
  if (companyAscii && assigneeAscii && companyAscii === assigneeAscii) {
    // S2：仅当任一侧原文确含德/北欧/拉丁变音符时才将 ASCII 折叠视为精确一致；纯 ASCII 词（如 Fuel vs Ful）封顶 PENDING
    const allowAsciiExact = options?.allowAsciiExact ?? true;
    return allowAsciiExact
      ? { score: 0.97, exactIdentity: true }
      : { score: 0.91, exactIdentity: false };
  }

  const qTokens = companyNorm.split(' ').filter(Boolean);
  const cTokens = assigneeNorm.split(' ').filter(Boolean);
  if (qTokens.length === 0 || cTokens.length === 0) {
    return { score: 0, exactIdentity: false };
  }

  const qSet = new Set(qTokens);
  const cSet = new Set(cTokens);
  const inter = [...qSet].filter((t) => cSet.has(t)).length;
  const union = qSet.size + cSet.size - inter;
  const jaccard = union > 0 ? inter / union : 0;

  // 词集合完全相同但词序不同（如反序个人姓名 `mueller hans` 对 `hans mueller`），给 0.91 但标记 exactIdentity=false
  if (qSet.size === cSet.size && inter === qSet.size) {
    return { score: 0.91, exactIdentity: false };
  }

  // 仅当差异词全属纯国家/地区地理尾词（如 Krones Deutschland 对 Krones）时给 0.92 候选分，且 exactIdentity=false（封顶 PENDING）
  let subsetScore = 0;
  if (inter === qSet.size && cSet.size > qSet.size && qTokens[0] === cTokens[0]) {
    const extraTokens = cTokens.filter((t) => !qSet.has(t));
    const onlyPureGeo = extraTokens.every((t) => PURE_GEO_TAIL_TOKENS.has(t));
    subsetScore = onlyPureGeo
      ? Math.max(0.92 - (extraTokens.length - 1) * 0.04, jaccard)
      : Math.max(0.8 - extraTokens.length * 0.08, jaccard);
  } else if (inter === cSet.size && qSet.size > cSet.size && qTokens[0] === cTokens[0]) {
    const extraTokens = qTokens.filter((t) => !cSet.has(t));
    const onlyPureGeo = extraTokens.every((t) => PURE_GEO_TAIL_TOKENS.has(t));
    subsetScore = onlyPureGeo
      ? Math.max(0.92 - (extraTokens.length - 1) * 0.04, jaccard)
      : Math.max(0.8 - extraTokens.length * 0.08, jaccard);
  }

  const dice = trigramDice(companyAscii || companyNorm, assigneeAscii || assigneeNorm);
  if (inter === 0) {
    return { score: dice >= 0.93 ? 0.91 : dice * 0.75, exactIdentity: false };
  }
  return {
    score: Math.max(jaccard, subsetScore, (jaccard + dice) / 2),
    exactIdentity: false,
  };
}

export function computePatentNameSimilarity(
  companyNorm: string,
  companyAscii: string,
  assigneeNorm: string,
  assigneeAscii: string,
): number {
  return evaluatePatentNameMatch(companyNorm, companyAscii, assigneeNorm, assigneeAscii).score;
}

/**
 * 仅用于「明确跨行业冲突」检测（B1 裁定：绝不用于放行 MATCHED_AUTO）：
 * 返回每个宏观部类命中的专属单部类词干集合；仅当某一公司部类累积 >= 2 个不同专属词干（或命中官方中文领域词）
 * 且所有命中部类与专利部类完全零交集时，才判 `REJECTED_TECH_MISMATCH`。
 */
function inferExclusiveCompanyConflictSectors(
  company: CandidateCompanyForPatentMatch,
  extracted: ExtractedCompanyPatentEvidenceInputs,
): {
  readonly strongConflictSectors: Set<string>;
  readonly allExclusiveSectors: Set<string>;
} {
  const combined = extracted.conflictTexts.join(' ').trim();
  const strongConflictSectors = new Set<string>();
  const allExclusiveSectors = new Set<string>();
  if (!combined) {
    return { strongConflictSectors, allExclusiveSectors };
  }

  const folded = expandMultiLangChars(combined);
  const asciiWords = folded
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter((w) => w.length >= 4 && !GENERIC_TECH_STOPWORDS.has(w));

  const stemsBySector = new Map<string, Set<string>>();
  for (const w of asciiWords) {
    const st = stemCpcEnglishToken(w);
    if (st.length < 4 || GENERIC_TECH_STOPWORDS.has(st)) continue;
    const sec = EXCLUSIVE_SECTOR_STEM_TO_SECTOR.get(st);
    if (sec) {
      let set = stemsBySector.get(sec);
      if (!set) {
        set = new Set<string>();
        stemsBySector.set(sec, set);
      }
      set.add(st);
      allExclusiveSectors.add(sec);
    }
  }

  for (const [sec, stems] of stemsBySector.entries()) {
    if (stems.size >= 2) {
      strongConflictSectors.add(sec);
    }
  }

  for (const sector of CPC_OFFICIAL_MACRO_SECTORS) {
    for (const zh of sector.zhTerms) {
      if (combined.includes(zh)) {
        allExclusiveSectors.add(sector.id);
        strongConflictSectors.add(sector.id);
        break;
      }
    }
  }

  return { strongConflictSectors, allExclusiveSectors };
}

/**
 * 依据本地固化官方 IPC–NACE 对照表评估公司行业码与专利主体主分类的一致性（B1 强证据路径 ①）。
 */
const SPLIT_IPC_SUBCLASSES = new Set(['A61K', 'A23L', 'B65F', 'E01F', 'B01D']);

function evaluateOfficialIpcNaceAlignment(
  extracted: ExtractedCompanyPatentEvidenceInputs,
  candidate: AssigneeCandidateForMatch,
): {
  readonly hasOfficialCodes: boolean;
  readonly recognizedNaceCodes: string[];
  readonly dominantShare: number;
  readonly verified: boolean;
  readonly explicitConflict: boolean;
  readonly unresolvedSubclass?: boolean;
  readonly matchedLabels: string[];
} {
  const rawCodes = extracted.officialIndustryCodes;

  if (rawCodes.length === 0) {
    return {
      hasOfficialCodes: false,
      recognizedNaceCodes: [],
      dominantShare: 0,
      verified: false,
      explicitConflict: false,
      matchedLabels: [],
    };
  }

  const { recognizedCodes, ipcPrefixes, nonPatentingServiceOnly } =
    lookupOfficialIpcPrefixesForIndustryCodes(rawCodes);

  if (recognizedCodes.length === 0) {
    return {
      hasOfficialCodes: false,
      recognizedNaceCodes: [],
      dominantShare: 0,
      verified: false,
      explicitConflict: false,
      matchedLabels: [],
    };
  }

  const fullCodes =
    candidate.topCpcCodes.length > 0 ? candidate.topCpcCodes : candidate.topIpcCodes;

  let totalWeight = 0;
  let matchedWeight = 0;
  const matchedSet = new Set<string>();
  // 完整码仅保留高频项。跨行业小类缺大组时，保留分母，但不能据此认定命中或零交集。
  let missingGroup = false;
  const hasGroup = (code: string) => /^[A-H]\d{2}[A-Z]\d+\/\d+$/iu.test(code.replace(/\s+/gu, ''));
  const needsGroup = (pref: string) =>
    SPLIT_IPC_SUBCLASSES.has(pref) && [...ipcPrefixes].some((p) => p.startsWith(pref));

  const prefixMap = candidate.primaryCpcPrefixCounts;
  if (prefixMap && Object.keys(prefixMap).length > 0) {
    for (const [pref, rawCnt] of Object.entries(prefixMap)) {
      const cnt = Number(rawCnt ?? 0);
      if (!Number.isFinite(cnt) || cnt <= 0) continue;
      if (pref.length === 4 && /^[A-H][0-9]{2}[A-Z]$/u.test(pref)) {
        totalWeight += cnt;
        if (needsGroup(pref)) {
          // 入库器按每篇文献去重后记录大组键（例如 B01D46）。一篇可能有多个
          // 大组，不能相加推断覆盖率。用最大单组篇数作为交集下界；没有任何
          // 单组覆盖全部时，也不能从零命中推断行业冲突。
          let covered = 0;
          let matched = 0;
          for (const [group, count] of Object.entries(prefixMap)) {
            if (!group.startsWith(pref) || !/^\d+$/u.test(group.slice(4))) continue;
            if (!Number.isSafeInteger(count) || count <= 0 || count > cnt) continue;
            covered = Math.max(covered, count);
            if (matchesOfficialIpcPrefixSet(group + '/', ipcPrefixes)) {
              matched = Math.max(matched, count);
            }
          }
          if (covered > 0) {
            if (covered < cnt) missingGroup = true;
            if (matched > 0) {
              matchedWeight += matched;
              matchedSet.add(pref);
            }
            continue;
          }
          const matchingFull = fullCodes.filter((c) =>
            c.replace(/\s+/gu, '').toUpperCase().startsWith(pref),
          );
          if (matchingFull.length === 0 || !matchingFull.every(hasGroup)) {
            missingGroup = true;
            continue;
          }
          const hits = matchingFull.filter((c) => matchesOfficialIpcPrefixSet(c, ipcPrefixes));
          if (hits.length > 0) {
            matchedWeight += cnt * (hits.length / matchingFull.length);
            matchedSet.add(pref);
          }
          continue;
        }
        if (matchesOfficialIpcPrefixSet(pref, ipcPrefixes)) {
          matchedWeight += cnt;
          matchedSet.add(pref);
        }
      }
    }
  }

  if (totalWeight === 0) {
    for (const code of fullCodes) {
      const clean = code.replace(/\s+/gu, '').toUpperCase();
      if (clean.length < 4 || clean.startsWith('Y')) continue;
      totalWeight += 1;
      if (needsGroup(clean.slice(0, 4)) && !hasGroup(clean)) {
        missingGroup = true;
        continue;
      }
      if (matchesOfficialIpcPrefixSet(clean, ipcPrefixes)) {
        matchedWeight += 1;
        matchedSet.add(clean.slice(0, 4));
      }
    }
  }

  if (totalWeight === 0) {
    return {
      hasOfficialCodes: true,
      recognizedNaceCodes: recognizedCodes,
      dominantShare: 0,
      verified: false,
      explicitConflict: false,
      matchedLabels: [],
    };
  }

  if (nonPatentingServiceOnly) {
    return {
      hasOfficialCodes: true,
      recognizedNaceCodes: recognizedCodes,
      dominantShare: 0,
      verified: false,
      explicitConflict: true,
      matchedLabels: [],
    };
  }

  const dominantShare = matchedWeight / totalWeight;
  const verified = ipcPrefixes.size > 0 && dominantShare >= MIN_DOMINANT_CPC_DOMAIN_SHARE;
  const explicitConflict = ipcPrefixes.size > 0 && matchedWeight === 0 && !missingGroup;
  const matchedLabels = [...matchedSet]
    .sort()
    .map((sub) => `IPC_NACE:${recognizedCodes[0]}:${sub}`);

  return {
    hasOfficialCodes: true,
    recognizedNaceCodes: recognizedCodes,
    dominantShare,
    verified,
    explicitConflict,
    unresolvedSubclass: missingGroup && matchedWeight === 0,
    matchedLabels,
  };
}

/**
 * 计算专利申请人的宏观技术域分布（用于冲突核对）。
 */
function inferAssigneeSectorProfile(candidate: AssigneeCandidateForMatch): {
  dominantSectors: Set<string>;
  allPresentSectors: Set<string>;
} {
  const sectorWeights = new Map<string, number>();
  let totalWeight = 0;

  const prefixMap = candidate.primaryCpcPrefixCounts;
  if (prefixMap && Object.keys(prefixMap).length > 0) {
    let usedSubclass = false;
    for (const [pref, rawCnt] of Object.entries(prefixMap)) {
      const cnt = Number(rawCnt ?? 0);
      if (!Number.isFinite(cnt) || cnt <= 0) continue;
      if (pref.length === 4 && /^[A-HY][0-9]{2}[A-Z]$/u.test(pref)) {
        const sectorId = mapCpcCodeToOfficialSector(pref);
        if (sectorId) {
          sectorWeights.set(sectorId, (sectorWeights.get(sectorId) ?? 0) + cnt);
          totalWeight += cnt;
          usedSubclass = true;
        }
      }
    }
    if (!usedSubclass) {
      for (const [pref, rawCnt] of Object.entries(prefixMap)) {
        const cnt = Number(rawCnt ?? 0);
        if (!Number.isFinite(cnt) || cnt <= 0 || pref.length !== 3) continue;
        const sectorId = mapCpcCodeToOfficialSector(pref);
        if (sectorId) {
          sectorWeights.set(sectorId, (sectorWeights.get(sectorId) ?? 0) + cnt);
          totalWeight += cnt;
        }
      }
    }
  }

  if (totalWeight === 0) {
    const sourceCodes =
      candidate.topCpcCodes.length > 0 ? candidate.topCpcCodes : candidate.topIpcCodes;
    for (const code of sourceCodes) {
      const sectorId = mapCpcCodeToOfficialSector(code);
      if (sectorId) {
        sectorWeights.set(sectorId, (sectorWeights.get(sectorId) ?? 0) + 1);
        totalWeight += 1;
      }
    }
  }

  const dominantSectors = new Set<string>();
  const allPresentSectors = new Set<string>();

  if (totalWeight > 0) {
    for (const [sectorId, w] of sectorWeights.entries()) {
      const share = w / totalWeight;
      allPresentSectors.add(sectorId);
      if (share >= MIN_DOMINANT_CPC_DOMAIN_SHARE) {
        dominantSectors.add(sectorId);
      }
    }
  }

  return { dominantSectors, allPresentSectors };
}

/** 轻量英文规则复数归并（仅去常规复数尾缀，不做激进词干截断，避免 `pension -> pens` 之类噪声） */
function normalizeContentLemma(token: string): string {
  if (!/^[a-z]+$/u.test(token) || token.length < 5) return token;
  if (token.endsWith('ies') && token.length >= 6) {
    return `${token.slice(0, -3)}y`;
  }
  if (/(?:ches|shes|xes|zes|sses)$/u.test(token) && token.length >= 6) {
    return token.slice(0, -2);
  }
  if (token.endsWith('s') && !/(?:ss|us|is|os)$/u.test(token)) {
    return token.slice(0, -1);
  }
  return token;
}

function tokenizeNonStopwordTerms(text: string): Set<string> {
  const folded = expandMultiLangChars(text);
  const rawTokens = folded.split(/[^a-z0-9\p{L}\p{N}]+/gu).filter(Boolean);
  const out = new Set<string>();
  for (const tok of rawTokens) {
    // 剔除纯数字（如年份 2024、标准编号 9001、压力参数 1000），避免与专利摘要中的数值偶然碰撞
    if (/^\d+$/u.test(tok)) continue;
    const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      tok,
    );
    if ((isCjk && tok.length >= 2) || (!isCjk && tok.length >= 4)) {
      if (GENERIC_TECH_STOPWORDS.has(tok)) continue;
      const lemma = isCjk ? tok : normalizeContentLemma(tok);
      if (!GENERIC_TECH_STOPWORDS.has(lemma)) {
        out.add(lemma);
      }
    }
  }
  return out;
}

/**
 * 整词级专业关键词重叠检测（B1 强证据路径 ②）：
 * 检查公司 `productKeywords` 及 F1 业务/产品属性（`products`、`keywords`、`business_text`、`description`、
 * `certifications`、`served_industries`、`product_details`、`fair_categories` 等）与代表专利标题及摘要
 * （`title` + `abstractSnippet`）的直接整词重合，剔除全部通用工程/商业/功能停用词与纯数字，
 * 要求至少命中 2 个独立非停用实词（绝不凭单个通用词、子串或自由文本 CPC 词干放行）。
 */
export function hasDirectKeywordOverlap(
  company: CandidateCompanyForPatentMatch,
  candidate: AssigneeCandidateForMatch,
  options?: ExtractPatentEvidenceOptions,
): boolean {
  return findDirectKeywordOverlapTerms(company, candidate, undefined, options).length >= 2;
}

function findDirectKeywordOverlapTerms(
  company: CandidateCompanyForPatentMatch,
  candidate: AssigneeCandidateForMatch,
  extracted?: ExtractedCompanyPatentEvidenceInputs,
  options?: ExtractPatentEvidenceOptions,
): string[] {
  const repPatents = candidate.representativePatents ?? [];
  if (repPatents.length === 0) return [];

  const inputs = extracted ?? extractCompanyPatentEvidenceInputs(company, options);
  const companyTermSet = new Set<string>();
  for (const text of inputs.directEvidenceTexts) {
    for (const term of tokenizeNonStopwordTerms(text)) {
      companyTermSet.add(term);
    }
  }
  if (companyTermSet.size < 2) return [];

  const matchedAcrossPatents = new Set<string>();
  for (const pat of repPatents) {
    const combinedText = `${pat.title ?? ''} ${pat.abstractSnippet ?? ''}`.trim();
    if (!combinedText) continue;
    const patTermSet = tokenizeNonStopwordTerms(combinedText);
    for (const term of companyTermSet) {
      if (patTermSet.has(term)) {
        matchedAcrossPatents.add(term);
      }
    }
  }

  return [...matchedAcrossPatents].sort();
}

/**
 * M3：识别无法定后缀、无组织词的 2～4 词纯字母疑似个人裸名候选（覆盖墨西哥/西班牙常见 4 词双姓人名），
 * 即使尚未匹配上本件发明人，也不允许自动升为 MATCHED_AUTO。
 */
function isUncertainBarePersonLikeCandidate(candidate: AssigneeCandidateForMatch): boolean {
  if (candidate.hasLegalForm === true) return false;
  const rawSample = candidate.rawNameVariants[0] ?? candidate.nameNorm;
  const probe = normalizePatentAssignee(rawSample, {
    countryCode: candidate.resolvedCountry,
  });
  if (probe.hasLegalForm || probe.entityKind !== 'corporate') {
    return probe.entityKind === 'natural_person';
  }
  const tokens = probe.nameNorm.split(' ').filter(Boolean);
  if (tokens.length === 0 || !tokens.every((t) => /^\p{L}+$/u.test(t))) return false;
  const contentTokens = tokens.filter((t) => !PERSON_NAME_PARTICLES.has(t));
  if (
    tokens.length < 2 ||
    tokens.length > 6 ||
    contentTokens.length < 2 ||
    contentTokens.length > 4
  ) {
    return false;
  }
  // 若以人名假定（isSelfAssigned: true）重测即变为 natural_person，说明缺少任何企业/行业组织词后缀
  const asIfSelf = normalizePatentAssignee(rawSample, {
    countryCode: candidate.resolvedCountry,
    isSelfAssigned: true,
  });
  return asIfSelf.isNaturalPerson;
}

/** M2：名称全部由通用商业/行业词组成（如 Precision Engineering Ltd），封顶 PENDING。 */
function isGenericDescriptiveCompanyName(nameNorm: string): boolean {
  const tokens = nameNorm.split(' ').filter(Boolean);
  if (tokens.length === 0) return false;
  return tokens.every((t) => GENERIC_COMPANY_NAME_TOKENS.has(t));
}

/** M2：2 个字母/数字以内的拉丁短商号（如 KW GmbH、ZF AG），同国重名概率极高，封顶 PENDING。 */
function isShortLatinTradeName(nameNorm: string): boolean {
  const compact = nameNorm.replace(/\s+/gu, '');
  return /^[a-z0-9]{1,2}$/u.test(compact);
}

function hasKanaOrHangul(
  company: CandidateCompanyForPatentMatch,
  candidate: AssigneeCandidateForMatch,
): boolean {
  if (KANA_OR_HANGUL_RE.test(company.name)) return true;
  if ((company.legalNames ?? []).some((n) => KANA_OR_HANGUL_RE.test(n))) return true;
  if (KANA_OR_HANGUL_RE.test(candidate.nameNorm)) return true;
  if (candidate.rawNameVariants.some((v) => KANA_OR_HANGUL_RE.test(v))) return true;
  return false;
}

/**
 * 主运营国集合：仅包含 `inferredOperatingCountry` 与 `resolvedCountry`；
 * `secondaryOperatingCountry` 绝不进入主国别一致判定（仅在 P2 要素一与要素三均通过时用于从国别冲突降级到 `PENDING_DOMAIN_TECH_VERIFY`）。
 */
function effectiveCountriesOfAssignee(candidate: AssigneeCandidateForMatch): string[] {
  const set = new Set<string>();
  for (const c of [candidate.inferredOperatingCountry, candidate.resolvedCountry]) {
    const norm = normalizeIsoCountryCode(c);
    if (norm) set.add(norm);
  }
  return [...set];
}

function sharesRealOperatingEntityLink(
  a: AssigneeCandidateForMatch,
  b: AssigneeCandidateForMatch,
): boolean {
  if (a.operatingAssigneeDictId !== null && a.operatingAssigneeDictId === b.id) {
    return true;
  }
  if (b.operatingAssigneeDictId !== null && b.operatingAssigneeDictId === a.id) {
    return true;
  }
  if (
    a.operatingAssigneeDictId !== null &&
    b.operatingAssigneeDictId !== null &&
    a.operatingAssigneeDictId === b.operatingAssigneeDictId
  ) {
    return true;
  }
  return false;
}

export function buildGooglePatentsEvidencePayload(
  candidate: AssigneeCandidateForMatch,
  confidence: number,
  capturedAtIso: string = new Date().toISOString(),
): GooglePatentsEvidenceSourcePayload {
  const repPatents = (candidate.representativePatents ?? []).slice(0, 5).map((item) => {
    const primaryCpc = item.primaryCpc ?? null;
    const primaryCpcSubclassTitle =
      item.primaryCpcSubclassTitle !== undefined
        ? item.primaryCpcSubclassTitle
        : primaryCpc
          ? (lookupOfficialCpcTitle(primaryCpc)?.titleFull ?? null)
          : null;
    return {
      ...item,
      ...(primaryCpc !== null ? { primaryCpc, primaryCpcSubclassTitle } : {}),
    };
  });
  const latestFilingYear =
    candidate.latestFilingDate && candidate.latestFilingDate >= 18000101
      ? Math.floor(candidate.latestFilingDate / 10000)
      : null;
  const cpcCodes = [...candidate.topCpcCodes].slice(0, 12);

  return {
    source_page: repPatents[0]?.googlePatentsUrl ?? 'https://patents.google.com/',
    _ts: capturedAtIso,
    match_confidence: Number(confidence.toFixed(4)),
    applicant_name: candidate.rawNameVariants[0] ?? candidate.nameNorm,
    patent_count: candidate.totalPubCount,
    family_count: candidate.familyCount,
    recent_patent_count: candidate.recentPubCount,
    cpc_codes: cpcCodes,
    cpc_subclass_labels: describeCpcCodesWithOfficialTitles(cpcCodes, 12),
    ipc_codes: [...candidate.topIpcCodes].slice(0, 12),
    latest_filing_year: latestFilingYear,
    representative_patents: repPatents,
    attribution: PATENT_CC_BY_ATTRIBUTION,
  };
}

export function matchCanonicalCompanyToPatentAssignees(
  company: CandidateCompanyForPatentMatch,
  candidates: ReadonlyArray<AssigneeCandidateForMatch>,
  options: PatentMatchOptions = {},
): PatentCompanyMatchOutcome {
  // 1. 校验官网域名有效性（要素三前置门）
  const domainCheck = validateCorporateDomain(company.domain);
  const explicitCountry = normalizeIsoCountryCode(company.country);
  const resolvedCompanyCountry = explicitCountry ?? domainCheck.inferredCountry;

  if (!domainCheck.valid) {
    return {
      status: 'REJECTED_INVALID_DOMAIN',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: 0,
      margin: 0,
      resolvedCompanyCountry,
      matchedAssigneeCountries: [],
      techOverlapDomains: [],
      nonCorporateCandidateCount: 0,
      reason: '候选公司缺少有效企业官网域名（或命中社媒/黄页/免费建站/停泊域）',
      evidenceSource: null,
    };
  }

  if (candidates.length === 0) {
    return {
      status: 'REJECTED_NO_CANDIDATE',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: 0,
      margin: 0,
      resolvedCompanyCountry,
      matchedAssigneeCountries: [],
      techOverlapDomains: [],
      nonCorporateCandidateCount: 0,
      reason: '本地专利字典无名称相近候选',
      evidenceSource: null,
    };
  }

  const extractedInputs = extractCompanyPatentEvidenceInputs(company, { nowMs: options.nowMs });
  const queryNames = [...new Set([company.name, ...extractedInputs.verifiedLegalNames])]
    .map((n) => n.trim())
    .filter(Boolean);
  const normalizedQueries = queryNames.map((q) => ({
    raw: q,
    hasDiacritic: hasDiacriticOrUmlaut(q),
    norm: normalizePatentAssignee(q, { countryCode: resolvedCompanyCountry }),
  }));
  const normalizedUnverifiedAliases = extractedInputs.unverifiedAliasNames
    .map((n) => n.trim())
    .filter(Boolean)
    .map((q) => ({
      raw: q,
      hasDiacritic: hasDiacriticOrUmlaut(q),
      norm: normalizePatentAssignee(q, { countryCode: resolvedCompanyCountry }),
    }));

  let nonCorporateHits = 0;
  const eligibleCorporates: AssigneeCandidateForMatch[] = [];
  for (const cand of candidates) {
    const readSideNonCorp = isNonCorporateAssigneeCandidate(
      cand.nameNorm,
      cand.rawNameVariants,
      cand.resolvedCountry,
      cand.rawNameVariants.length === 0 ? cand.hasLegalForm : undefined,
      cand.totalPubCount,
    );
    if (
      cand.isNaturalPerson ||
      cand.entityKind === 'natural_person' ||
      cand.entityKind === 'university_institute' ||
      readSideNonCorp.isNonCorporate
    ) {
      nonCorporateHits += 1;
      continue;
    }
    if (cand.entityKind === 'ip_holding_shell' && cand.shellUnresolved) {
      continue;
    }
    eligibleCorporates.push(cand);
  }

  if (eligibleCorporates.length === 0) {
    return {
      status:
        nonCorporateHits > 0
          ? 'REJECTED_NON_CORPORATE_ASSIGNEE'
          : 'REJECTED_NO_CANDIDATE',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: 0,
      margin: 0,
      resolvedCompanyCountry,
      matchedAssigneeCountries: [],
      techOverlapDomains: [],
      nonCorporateCandidateCount: nonCorporateHits,
      reason:
        nonCorporateHits > 0
          ? '同名候选均为高校科研院所或自然人申请人，非企业采购主体'
          : '候选仅为无法解析运营国的纯控股空壳',
      evidenceSource: null,
    };
  }

  // 2. 计算每个候选的最佳名称分、精确一致标记与国别状态
  const scoredAll = eligibleCorporates.map((cand) => {
    let bestScore = 0;
    let exactIdentity = false;
    let matchedViaAliasOnly = false;
    const candAscii = cand.nameNormAsciiFold ?? cand.nameNorm;
    const candHasDiacritic = cand.rawNameVariants.some((v) => hasDiacriticOrUmlaut(v));

    // 提取专利候选原始变体中的括号别名（M1：别名命中只作候选提示，绝不授予 exactIdentity）
    const candAliases = new Set<string>();
    for (const rawVar of cand.rawNameVariants.slice(0, 4)) {
      const parsedVar = normalizePatentAssignee(rawVar, {
        countryCode: cand.resolvedCountry,
      });
      for (const a of parsedVar.aliasNorms) candAliases.add(a);
    }

    for (const qEntry of normalizedQueries) {
      const q = qEntry.norm;
      const qAscii = q.nameNormAsciiFold ?? q.nameNorm;
      const primaryEval = evaluatePatentNameMatch(
        q.nameNorm,
        qAscii,
        cand.nameNorm,
        candAscii,
        { allowAsciiExact: qEntry.hasDiacritic || candHasDiacritic },
      );
      if (
        primaryEval.score > bestScore ||
        (primaryEval.score === bestScore && primaryEval.exactIdentity)
      ) {
        bestScore = primaryEval.score;
        if (primaryEval.exactIdentity) {
          exactIdentity = true;
          matchedViaAliasOnly = false;
        }
      }

      // M1：括号别名命中只能进入待核验，绝不升格为精确一致
      if (candAliases.has(q.nameNorm)) {
        if (!exactIdentity && 0.95 > bestScore) {
          bestScore = 0.95;
          matchedViaAliasOnly = true;
        } else if (!exactIdentity) {
          bestScore = Math.max(bestScore, 0.95);
          matchedViaAliasOnly = true;
        }
      }

      for (const alias of q.aliasNorms) {
        const aliasEval = evaluatePatentNameMatch(alias, alias, cand.nameNorm, candAscii, {
          allowAsciiExact: qEntry.hasDiacritic || candHasDiacritic,
        });
        const cappedScore = Math.min(aliasEval.score, 0.95);
        if (!exactIdentity && cappedScore > bestScore) {
          bestScore = cappedScore;
          matchedViaAliasOnly = true;
        }
      }
    }

    // M4：attributes 中未经 FieldEvidence 核验的 legal_name 仅当普通别名（不授予 exactIdentity，封顶 PENDING）
    for (const uEntry of normalizedUnverifiedAliases) {
      const u = uEntry.norm;
      const uAscii = u.nameNormAsciiFold ?? u.nameNorm;
      const aliasEval = evaluatePatentNameMatch(
        u.nameNorm,
        uAscii,
        cand.nameNorm,
        candAscii,
        { allowAsciiExact: uEntry.hasDiacritic || candHasDiacritic },
      );
      const cappedScore = Math.min(aliasEval.score, 0.95);
      if (!exactIdentity && cappedScore > bestScore) {
        bestScore = cappedScore;
        matchedViaAliasOnly = true;
      }
    }

    const candCountries = effectiveCountriesOfAssignee(cand);
    const isShell = cand.entityKind === 'ip_holding_shell';
    const candSecondaryCountry = isShell
      ? normalizeIsoCountryCode(cand.secondaryOperatingCountry)
      : null;
    const countryConflict =
      resolvedCompanyCountry !== null &&
      candCountries.length > 0 &&
      !candCountries.includes(resolvedCompanyCountry);
    const countryVerified =
      resolvedCompanyCountry !== null &&
      candCountries.length > 0 &&
      candCountries.includes(resolvedCompanyCountry);
    const secondaryCountryMatch =
      resolvedCompanyCountry !== null &&
      countryConflict &&
      candSecondaryCountry !== null &&
      candSecondaryCountry === resolvedCompanyCountry;

    return {
      cand,
      score: bestScore,
      exactIdentity,
      matchedViaAliasOnly,
      candCountries,
      candSecondaryCountry,
      countryConflict,
      countryVerified,
      secondaryCountryMatch,
      isShell,
    };
  });

  // 同分同验证状态下，主国别一致优先于第二研发国，实体制造法人优先于控股壳（B2），再按专利总量降序
  scoredAll.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.exactIdentity) - Number(a.exactIdentity) ||
      Number(b.countryVerified) - Number(a.countryVerified) ||
      Number(b.secondaryCountryMatch) - Number(a.secondaryCountryMatch) ||
      Number(a.isShell) - Number(b.isShell) ||
      b.cand.totalPubCount - a.cand.totalPubCount,
  );

  const nonConflicting = scoredAll.filter((s) => !s.countryConflict);
  const secondaryOnlyMatches = scoredAll.filter((s) => s.secondaryCountryMatch && s.score >= 0.9);

  // 2026-12-08 裁定：当无主国别候选达到要素一名称门槛（>= 0.90）、但存在控股壳仅通过第二研发国（>= 25%）命中公司国别时，
  // 严格核验要素一（含 margin >= 0.10）与要素三（有效域名已过 + 无技术冲突 + 强技术证据通过）：
  // 全部通过则降级为 PENDING_DOMAIN_TECH_VERIFY（绝不给 MATCHED_AUTO）；否则维持冲突拒绝。
  if (
    (nonConflicting.length === 0 || nonConflicting[0]!.score < 0.9) &&
    secondaryOnlyMatches.length > 0
  ) {
    const secBest = secondaryOnlyMatches[0]!;
    const secPool = scoredAll.filter((s) => !s.countryConflict || s.secondaryCountryMatch);
    const secRunnerUp = secPool.find((other) => {
      if (other.cand.id === secBest.cand.id) return false;
      if (sharesRealOperatingEntityLink(secBest.cand, other.cand)) {
        return false;
      }
      return true;
    });
    const secMargin = secBest.score - (secRunnerUp?.score ?? 0);
    if (secMargin < 0.1) {
      return {
        status: 'REJECTED_AMBIGUOUS_MARGIN',
        matchedAssigneeId: null,
        matchedApplicantName: null,
        nameScore: secBest.score,
        margin: secMargin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: secBest.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `存在相近同名异企（${secRunnerUp?.cand.nameNorm ?? 'unknown'}），margin=${secMargin.toFixed(3)} < 0.10`,
        evidenceSource: null,
      };
    }

    const secOfficialAlignment = evaluateOfficialIpcNaceAlignment(extractedInputs, secBest.cand);
    const secDirectKwTerms = findDirectKeywordOverlapTerms(company, secBest.cand, extractedInputs);
    const secDirectKwHit = secDirectKwTerms.length >= 2;
    const { allPresentSectors: secPresentSectors } = inferAssigneeSectorProfile(secBest.cand);
    const {
      strongConflictSectors: secStrongConflictSectors,
      allExclusiveSectors: secAllExclusiveSectors,
    } = inferExclusiveCompanyConflictSectors(company, extractedInputs);

    if (secOfficialAlignment.explicitConflict) {
      return {
        status: 'REJECTED_TECH_MISMATCH',
        matchedAssigneeId: null,
        matchedApplicantName: null,
        nameScore: secBest.score,
        margin: secMargin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: secBest.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `官方行业码（${secOfficialAlignment.recognizedNaceCodes.join(',')}）经 IPC–NACE 对照表与专利主分类零交集`,
        evidenceSource: null,
      };
    }

    if (
      !secOfficialAlignment.hasOfficialCodes &&
      !secDirectKwHit &&
      secStrongConflictSectors.size > 0 &&
      secPresentSectors.size > 0 &&
      [...secAllExclusiveSectors].every((sec) => !secPresentSectors.has(sec))
    ) {
      return {
        status: 'REJECTED_TECH_MISMATCH',
        matchedAssigneeId: null,
        matchedApplicantName: null,
        nameScore: secBest.score,
        margin: secMargin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: secBest.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `主营行业专属技术域（${[...secStrongConflictSectors].join(',')}）与专利技术部类（${[...secPresentSectors].join(',')}）明确冲突`,
        evidenceSource: null,
      };
    }

    const secTechVerified =
      secOfficialAlignment.verified || (secDirectKwHit && !secOfficialAlignment.unresolvedSubclass);
    if (!secTechVerified) {
      return {
        status: 'REJECTED_COUNTRY_CONFLICT',
        matchedAssigneeId: null,
        matchedApplicantName: null,
        nameScore: secBest.score,
        margin: secMargin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: secBest.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `同名控股壳主运营国冲突且缺少要素三强技术证据，不启用第二研发国待核验降级：公司国别=${resolvedCompanyCountry}，主运营国=${secBest.candCountries.join(',')}，第二研发国=${secBest.candSecondaryCountry}`,
        evidenceSource: null,
      };
    }

    const secTechLabels = [
      ...secOfficialAlignment.matchedLabels,
      ...(secDirectKwHit ? secDirectKwTerms.map((t) => `KW:${t}`) : []),
    ];
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: secBest.cand.id,
      matchedApplicantName: secBest.cand.rawNameVariants[0] ?? secBest.cand.nameNorm,
      nameScore: secBest.score,
      margin: secMargin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: [
        ...new Set([...secBest.candCountries, secBest.candSecondaryCountry!]),
      ],
      techOverlapDomains: secTechLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: `要素一与要素三已通过，但国别（${resolvedCompanyCountry}）仅命中控股壳的第二研发国（主运营国=${secBest.candCountries.join(',')}，第二研发国=${secBest.candSecondaryCountry}），降级待核验且绝不自动匹配`,
      evidenceSource: null,
    };
  }

  if (nonConflicting.length === 0) {
    const topConflict = scoredAll[0]!;
    return {
      status:
        topConflict.score >= 0.85
          ? 'REJECTED_COUNTRY_CONFLICT'
          : 'REJECTED_LOW_NAME_SIMILARITY',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: topConflict.score,
      margin: 0,
      resolvedCompanyCountry,
      matchedAssigneeCountries: topConflict.candCountries,
      techOverlapDomains: [],
      nonCorporateCandidateCount: nonCorporateHits,
      reason:
        topConflict.score >= 0.85
          ? `同名企业国别冲突：公司国别=${resolvedCompanyCountry}，专利主体国别=${topConflict.candCountries.join(',')}`
          : '名称相似度低于 0.90 门槛',
      evidenceSource: null,
    };
  }

  let best = nonConflicting[0]!;

  // B2：若最优候选为控股壳，但存在经 family_co_assignee 真实链接的同族运营法人且独立达标，则切换到该运营实体
  if (
    best.isShell &&
    best.cand.operatingAssigneeDictId !== null &&
    (best.cand.shellPenetrationMethod === undefined ||
      best.cand.shellPenetrationMethod === 'family_co_assignee')
  ) {
    const linkedOperating = nonConflicting.find(
      (s) => !s.isShell && s.cand.id === best.cand.operatingAssigneeDictId,
    );
    if (
      linkedOperating &&
      linkedOperating.score >= 0.9 &&
      linkedOperating.exactIdentity &&
      linkedOperating.countryVerified
    ) {
      best = linkedOperating;
    }
  }

  if (best.score < 0.9) {
    return {
      status: 'REJECTED_LOW_NAME_SIMILARITY',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: best.score,
      margin: 0,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: [],
      nonCorporateCandidateCount: nonCorporateHits,
      reason: `最佳名称相似度 ${best.score.toFixed(3)} < 0.90`,
      evidenceSource: null,
    };
  }

  // B2 + S4：次佳候选排除只认真实 operatingAssigneeDictId 链接（或无国别 EP/WO 同名企业变体），不再认普通「同名」
  const bestRunnerUp = nonConflicting.find((other) => {
    if (other.cand.id === best.cand.id) return false;
    if (sharesRealOperatingEntityLink(best.cand, other.cand)) {
      return false;
    }
    // S4：无国别 EP/WO 原文企业行（candCountries 为空）与已验国别的同名企业法人视为同一主体变体
    if (
      !best.isShell &&
      !other.isShell &&
      best.countryVerified &&
      other.candCountries.length === 0 &&
      other.cand.nameNorm === best.cand.nameNorm
    ) {
      return false;
    }
    return true;
  });
  const margin = best.score - (bestRunnerUp?.score ?? 0);

  if (margin < 0.1) {
    // 若竞争次佳候选是未链接同族运营实体的控股壳（如 DUP-01：同国实体法人 + 同名未链接控股壳），
    // 不直接判死，封顶 PENDING_DOMAIN_TECH_VERIFY 并保留实体法人候选供人工/网页核验；其余双实体冲突仍判 REJECTED_AMBIGUOUS_MARGIN。
    if (!best.isShell && bestRunnerUp?.isShell) {
      return {
        status: 'PENDING_DOMAIN_TECH_VERIFY',
        matchedAssigneeId: best.cand.id,
        matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
        nameScore: best.score,
        margin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: best.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `存在未链接同族运营实体的同名控股壳（${bestRunnerUp.cand.rawNameVariants[0] ?? bestRunnerUp.cand.nameNorm}），margin=${margin.toFixed(3)} < 0.10，保留待核验`,
        evidenceSource: null,
      };
    }
    return {
      status: 'REJECTED_AMBIGUOUS_MARGIN',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: [],
      nonCorporateCandidateCount: nonCorporateHits,
      reason: `存在相近同名异企（${bestRunnerUp?.cand.nameNorm ?? 'unknown'}），margin=${margin.toFixed(3)} < 0.10`,
      evidenceSource: null,
    };
  }

  // 3. 要素三：官方 IPC–NACE 对照、代表专利标题/摘要整词重合、以及仅用于明确冲突的专属词干检测（B1）
  const officialAlignment = evaluateOfficialIpcNaceAlignment(extractedInputs, best.cand);
  const directKwTerms = findDirectKeywordOverlapTerms(company, best.cand, extractedInputs);
  const directKwHit = directKwTerms.length >= 2;
  const { allPresentSectors } = inferAssigneeSectorProfile(best.cand);
  const { strongConflictSectors, allExclusiveSectors } =
    inferExclusiveCompanyConflictSectors(company, extractedInputs);

  // 明确冲突检测 ①（B1）：官方行业码经 IPC–NACE 对照与专利主分类零重合（或纯非专利消费/金融/人力服务业）；
  // 路径 ① 判了明确冲突时，路径 ② 绝不可将其翻成 MATCHED_AUTO：无产品重合判 REJECTED_TECH_MISMATCH，有重合也最多封顶 PENDING_DOMAIN_TECH_VERIFY。
  if (officialAlignment.explicitConflict) {
    if (!directKwHit) {
      return {
        status: 'REJECTED_TECH_MISMATCH',
        matchedAssigneeId: null,
        matchedApplicantName: null,
        nameScore: best.score,
        margin,
        resolvedCompanyCountry,
        matchedAssigneeCountries: best.candCountries,
        techOverlapDomains: [],
        nonCorporateCandidateCount: nonCorporateHits,
        reason: `官方行业码（${officialAlignment.recognizedNaceCodes.join(',')}）经 IPC–NACE 对照表与专利主分类零交集`,
        evidenceSource: null,
      };
    }
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: directKwTerms.map((t) => `KW:${t}`),
      nonCorporateCandidateCount: nonCorporateHits,
      reason: `官方行业码（${officialAlignment.recognizedNaceCodes.join(',')}）与专利主分类明确冲突，产品词重合不可推翻官方码冲突，封顶待核验`,
      evidenceSource: null,
    };
  }

  // 明确冲突检测 ②：未提供官方行业码且未直接命中专利标题/摘要时，仅在公司侧单一专属部类命中 >= 2 个不同词干且全部命中与专利部类零交集时判冲突
  if (
    !officialAlignment.hasOfficialCodes &&
    !directKwHit &&
    strongConflictSectors.size > 0 &&
    allPresentSectors.size > 0 &&
    [...allExclusiveSectors].every((sec) => !allPresentSectors.has(sec))
  ) {
    return {
      status: 'REJECTED_TECH_MISMATCH',
      matchedAssigneeId: null,
      matchedApplicantName: null,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: [],
      nonCorporateCandidateCount: nonCorporateHits,
      reason: `主营行业专属技术域（${[...strongConflictSectors].join(',')}）与专利技术部类（${[...allPresentSectors].join(',')}）明确冲突`,
      evidenceSource: null,
    };
  }

  const techEvidenceLabels = [
    ...officialAlignment.matchedLabels,
    ...(directKwHit ? directKwTerms.map((t) => `KW:${t}`) : []),
  ];

  // 4. 核验升级为 MATCHED_AUTO 的全部严格前提（缺任一即封顶 PENDING_DOMAIN_TECH_VERIFY）：
  //    ① 候选非控股壳（B2：无经验证同族运营实体链接的控股壳一律待核验）；
  //    ② 国别双向明确且一致（countryVerified === true，且不含第二运营国）；
  //    ③ 名称精确一致（exactIdentity === true，括号别名/子集/乱序/纯 ASCII 误折叠一律封顶 PENDING）；
  //    ④ 非疑似 2～4 词自然人裸名（M3）、非纯通用词公司名（M2）、非 <= 2 字母短商号（M2）；
  //    ⑤ 候选列表未因上限截断（S6）、且若字典构建早于 #1334 则不含日文假名/韩文谚文；
  //    ⑥ B1 强技术证据二选一：官方 IPC–NACE 对照占比 >= 30%，或产品关键词与代表专利标题/摘要直接重合（>= 2 个独立实词）。
  if (best.isShell) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '专利候选为 IP 控股壳公司，缺少独立通过三要素的同族运营实体链接，封顶待核验',
      evidenceSource: null,
    };
  }

  if (!best.countryVerified) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason:
        resolvedCompanyCountry === null
          ? '公司缺少明确两位国家码（通用域名不可推断国别），封顶待核验'
          : '专利候选缺少明确两位国家码（如 EP/WO 扉页原文），封顶待核验',
      evidenceSource: null,
    };
  }

  if (!best.exactIdentity) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: best.matchedViaAliasOnly
        ? '仅命中未经核验的法定名或专利原始名括号别名，无法排除代理品牌或母子公司关系，封顶待核验'
        : '公司名与专利主体仅子集、乱序或非变音 ASCII 折叠相近，封顶待核验防跨实体误并',
      evidenceSource: null,
    };
  }

  if (isUncertainBarePersonLikeCandidate(best.cand)) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '专利申请人系无商业后缀与组织词的 2～4 词裸名，无法排除同名自然人，封顶待核验',
      evidenceSource: null,
    };
  }

  if (isGenericDescriptiveCompanyName(best.cand.nameNorm)) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '公司名称全由通用商业/行业词组成，同国重名风险高，封顶待核验',
      evidenceSource: null,
    };
  }

  if (isShortLatinTradeName(best.cand.nameNorm)) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '商号不超过 2 个拉丁字符，同国重名概率高，封顶待核验',
      evidenceSource: null,
    };
  }

  if (options.legacyKanaHangulDict && hasKanaOrHangul(company, best.cand)) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason:
        '本地专利字典构建版本早于 #1334（2026-12-07T09:58:23Z），含日文假名或韩文谚文的候选暂封顶待核验，全量重建后自动解除',
      evidenceSource: null,
    };
  }

  if (options.candidatesTruncated) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '候选检索池达到条数上限并被截断，无法排除池外同名异企，封顶待核验',
      evidenceSource: null,
    };
  }

  if (extractedInputs.registryHygieneBlocked) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '公司工商记录存在注销/休眠/逾期/海外分支、法域或跨源注册号冲突，阻断自动匹配并保留待核验',
      evidenceSource: null,
    };
  }

  const techAutoVerified =
    officialAlignment.verified || (directKwHit && !officialAlignment.unresolvedSubclass);

  if (!techAutoVerified) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: techEvidenceLabels,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: officialAlignment.unresolvedSubclass
        ? '专利小类横跨行业，缺少区分行业所需的大组码，保留待核验'
        : '缺少强技术证据（官方行业码经 IPC–NACE 对照占比 >= 30%，或产品关键词与代表专利标题/摘要直接重合 >= 2 实词），保留待核验',
      evidenceSource: null,
    };
  }

  const evidenceSummary = officialAlignment.verified
    ? `官方 IPC–NACE 对照核验通过（占比 ${(officialAlignment.dominantShare * 100).toFixed(1)}%）`
    : `产品关键词与代表专利标题/摘要直接重合（${directKwTerms.slice(0, 5).join(', ')}）`;

  const capturedAtIso =
    typeof options.nowMs === 'number' && Number.isFinite(options.nowMs)
      ? new Date(options.nowMs).toISOString()
      : undefined;

  return {
    status: 'MATCHED_AUTO',
    matchedAssigneeId: best.cand.id,
    matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
    nameScore: best.score,
    margin,
    resolvedCompanyCountry,
    matchedAssigneeCountries: best.candCountries,
    techOverlapDomains: techEvidenceLabels,
    nonCorporateCandidateCount: nonCorporateHits,
    reason: `名称精确一致、国别双向一致、官网域名有效且${evidenceSummary}`,
    evidenceSource: buildGooglePatentsEvidencePayload(best.cand, best.score, capturedAtIso),
  };
}
