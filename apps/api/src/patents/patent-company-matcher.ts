/**
 * P0 三要素公司匹配器与判定技术证据包构造器（纯函数，对接 canonical_company 与 evidence-bundle.ts）。
 *
 * 对标《P0 专利本地子集与名称归一技术规格》§4.4、§6.2 第 5 项及 #1308 独立审查修订要求：
 *  1. 要素一（名称与主体性质严格门）：
 *     - 自动剔除高校科研院所与已识别自然人主体；
 *     - 对 2～3 个纯字母词、无法定后缀、无组织词的疑似个人裸名主体（无法排除同名自然人），封顶给
 *       `PENDING_DOMAIN_TECH_VERIFY`，绝不自动升为 `MATCHED_AUTO`；
 *     - 移除 `technologies / systems / international` 等泛商业尾词的子集加分；纯国家/地区尾词子集匹配
 *       （如 `Krones Deutschland GmbH` 对母公司 `KRONES AG`）封顶 `PENDING_DOMAIN_TECH_VERIFY`；
 *       `MATCHED_AUTO` 仅授予 `nameNorm`、ASCII 折叠或括号并列双名别名**精确一致**且 `margin >= 0.10` 的候选。
 *  2. 要素二（国家/地区双向已知且一致）：
 *     - 双方均有两位国家码但无交集时判 `REJECTED_COUNTRY_CONFLICT`；
 *     - 公司国别未知（通用顶级域如 `.com` 且未填国家）或专利候选国别为空（如 EP/WO 扉页原文无国别）时，
 *       一律封顶 `PENDING_DOMAIN_TECH_VERIFY`，未知国别绝不视作一致放行。
 *  3. 要素三（官网域名有效 + 官方 CPC 部类/大类主分类占比 >= 30% 一致性核验）：
 *     - 宏观技术域映射由 `cpc-official-catalog.generated.ts` 从官方 `patents-public-data.cpc.definition`
 *       快照（2026-06-01T21:25:12.711Z，共 254,274 行，SHA-256 `38e67da4eb7b4f631250663f32e276b846ab69e10802be89fda9d5a14b53684c`）
 *       按部（level 2）、大类（level 4）、小类（level 5）层级与标题自动生成，要求候选主分类占比 >= 30%；
 *     - 关键词辅助核验采用整词匹配 + 通用工程停用词过滤，且**绝不推翻**已判定的宏观技术域冲突。
 */

import { parse as parseDomain } from 'tldts';
import { normalizeDomain } from '../discovery/identity';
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
  expandMultiLangChars,
  normalizePatentAssignee,
  type PatentEntityKind,
} from './patent-name-normalizer';

export const PATENT_CC_BY_ATTRIBUTION =
  '"Google Patents Public Data" by IFI CLAIMS Patent Services and Google, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); filtered and normalized';

/**
 * 专利主分类在某一宏观 CPC 技术域达到自动匹配资格的最低占比阈值（30%）。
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
  readonly legalNames?: ReadonlyArray<string>;
  readonly country?: string | null;
  readonly domain?: string | null;
  readonly industry?: string | null;
  readonly productKeywords?: ReadonlyArray<string>;
}

export interface RepresentativePatentItem {
  readonly publicationNumber: string;
  readonly title: string | null;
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
]);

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

// 专利标题与企业泛化介绍中的通用工程停用词，严禁凭这些词判定产品技术相关性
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
  'equipment',
  'unit',
  'units',
  'control',
  'controller',
  'controllers',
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
  'smart',
  'digital',
  'electronic',
  'electronics',
  'electric',
  'electrical',
  'mechanical',
  'component',
  'components',
  'product',
  'products',
  'solution',
  'solutions',
  'technology',
  'technologies',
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
  'vorrichtung',
  'verfahren',
  'anlage',
  'anlagen',
  'geraet',
  'geraete',
]);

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
): { score: number; exactIdentity: boolean } {
  if (!companyNorm || !assigneeNorm) return { score: 0, exactIdentity: false };
  if (companyNorm === assigneeNorm) return { score: 1.0, exactIdentity: true };
  if (companyAscii && assigneeAscii && companyAscii === assigneeAscii) {
    return { score: 0.97, exactIdentity: true };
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

function matchOfficialSectorsFromText(rawText: string): Set<string> {
  const matched = new Set<string>();
  const trimmed = rawText.trim();
  if (!trimmed) return matched;

  const folded = expandMultiLangChars(trimmed);
  const asciiWords = folded
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter((w) => w.length >= 4 && !GENERIC_TECH_STOPWORDS.has(w));
  const stems = asciiWords
    .map((w) => stemCpcEnglishToken(w))
    .filter((s) => s.length >= 4 && !GENERIC_TECH_STOPWORDS.has(s));

  const bigrams: string[] = [];
  const rawAsciiSeq = folded
    .toLowerCase()
    .split(/[^a-z]+/u)
    .filter((w) => w.length >= 4);
  for (let i = 0; i + 1 < rawAsciiSeq.length; i += 1) {
    const s1 = stemCpcEnglishToken(rawAsciiSeq[i]!);
    const s2 = stemCpcEnglishToken(rawAsciiSeq[i + 1]!);
    if (s1 && s2) {
      bigrams.push(`${s1} ${s2}`);
    }
  }

  for (const sector of CPC_OFFICIAL_MACRO_SECTORS) {
    let hit = false;
    for (const s of stems) {
      if (sector.stemSet.has(s)) {
        hit = true;
        break;
      }
    }
    if (!hit) {
      for (const bg of bigrams) {
        if (sector.bigramSet.has(bg)) {
          hit = true;
          break;
        }
      }
    }
    if (!hit) {
      for (const zh of sector.zhTerms) {
        if (trimmed.includes(zh)) {
          hit = true;
          break;
        }
      }
    }
    if (hit) {
      matched.add(sector.id);
    }
  }
  return matched;
}

function inferCompanyMacroDomains(company: CandidateCompanyForPatentMatch): Set<string> {
  const combined = [company.industry ?? '', ...(company.productKeywords ?? [])]
    .join(' ')
    .trim();
  return matchOfficialSectorsFromText(combined);
}

/**
 * 计算专利申请人的技术域分布：
 * - `dominantSectors`：主分类（或代表 CPC）占比 >= 30% 的主导技术域，用于 `MATCHED_AUTO` 准入；
 * - `allPresentSectors`：占比 >= 15% 或非空命中的技术域，用于跨界冲突识别。
 */
function inferAssigneeSectorProfile(candidate: AssigneeCandidateForMatch): {
  dominantSectors: Set<string>;
  allPresentSectors: Set<string>;
} {
  const sectorWeights = new Map<string, number>();
  let totalWeight = 0;

  // 若提供基于主分类（first/inventive）精确统计的 4 位小类频次表，优先按真实频次计算占比
  const prefixMap = candidate.primaryCpcPrefixCounts;
  if (prefixMap && Object.keys(prefixMap).length > 0) {
    let usedSubclass = false;
    for (const [pref, rawCnt] of Object.entries(prefixMap)) {
      const cnt = Number(rawCnt ?? 0);
      if (!Number.isFinite(cnt) || cnt <= 0) continue;
      // 取 4 位小类（如 B65B、G01N）避免与 3 位/大组重复累加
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

  // 回退使用 topCpcCodes（以及无 CPC 时的 topIpcCodes）按位次统计占比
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
  } else {
    // 仅在完全无分类号时用代表专利标题辅助识别
    const titles = (candidate.representativePatents ?? [])
      .map((p) => p.title ?? '')
      .join(' ');
    for (const sectorId of matchOfficialSectorsFromText(titles)) {
      allPresentSectors.add(sectorId);
      dominantSectors.add(sectorId);
    }
  }

  return { dominantSectors, allPresentSectors };
}

function tokenizeNonStopwordTerms(text: string): Set<string> {
  const folded = expandMultiLangChars(text);
  const rawTokens = folded.split(/[^a-z0-9\p{L}\p{N}]+/gu).filter(Boolean);
  const out = new Set<string>();
  for (const tok of rawTokens) {
    const isCjk = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(
      tok,
    );
    if ((isCjk && tok.length >= 2) || (!isCjk && tok.length >= 4)) {
      if (!GENERIC_TECH_STOPWORDS.has(tok)) {
        out.add(tok);
      }
    }
  }
  return out;
}

/**
 * 整词级专业关键词重叠检测（剔除 system/device/sensor 等通用工程词；且绝不用于推翻已判定的技术域冲突）。
 */
export function hasDirectKeywordOverlap(
  company: CandidateCompanyForPatentMatch,
  candidate: AssigneeCandidateForMatch,
): boolean {
  const titles = (candidate.representativePatents ?? [])
    .map((p) => p.title ?? '')
    .join(' ');
  if (!titles.trim()) return false;

  const titleWordSet = tokenizeNonStopwordTerms(titles);
  if (titleWordSet.size === 0) return false;

  for (const kwPhrase of company.productKeywords ?? []) {
    const kwTokens = [...tokenizeNonStopwordTerms(kwPhrase)];
    if (kwTokens.length === 0) continue;
    // 短语内全部非停用实词均需整词命中专利标题
    if (kwTokens.every((t) => titleWordSet.has(t))) {
      return true;
    }
  }
  return false;
}

/**
 * 识别无法定后缀、无组织词的 2～3 个纯字母词疑似个人裸名候选（即使尚未匹配上本件发明人，也不允许自动升为 MATCHED_AUTO）。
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
  if (tokens.length < 2 || tokens.length > 3) return false;
  if (!tokens.every((t) => /^\p{L}+$/u.test(t))) return false;
  // 若以人名假定（isSelfAssigned: true）重测即变为 natural_person，说明缺少任何企业/行业组织词后缀
  const asIfSelf = normalizePatentAssignee(rawSample, {
    countryCode: candidate.resolvedCountry,
    isSelfAssigned: true,
  });
  return asIfSelf.isNaturalPerson;
}

function effectiveCountriesOfAssignee(candidate: AssigneeCandidateForMatch): string[] {
  const set = new Set<string>();
  for (const c of [
    candidate.inferredOperatingCountry,
    candidate.secondaryOperatingCountry,
    candidate.resolvedCountry,
  ]) {
    const upper = (c ?? '').trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(upper) && upper !== 'EP' && upper !== 'WO') {
      set.add(upper);
    }
  }
  return [...set];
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
): PatentCompanyMatchOutcome {
  // 1. 校验官网域名有效性（要素三前置门）
  const domainCheck = validateCorporateDomain(company.domain);
  const explicitCountry = (company.country ?? '').trim().toUpperCase();
  const resolvedCompanyCountry = /^[A-Z]{2}$/.test(explicitCountry)
    ? explicitCountry
    : domainCheck.inferredCountry;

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
      reason: '候选公司缺少有效企业官网域名（或命中社媒/黄页/停泊域）',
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

  const queryNames = [company.name, ...(company.legalNames ?? [])]
    .map((n) => n.trim())
    .filter(Boolean);
  const normalizedQueries = queryNames.map((q) =>
    normalizePatentAssignee(q, { countryCode: resolvedCompanyCountry }),
  );

  let nonCorporateHits = 0;
  const eligibleCorporates: AssigneeCandidateForMatch[] = [];
  for (const cand of candidates) {
    if (
      cand.isNaturalPerson ||
      cand.entityKind === 'natural_person' ||
      cand.entityKind === 'university_institute'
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
    const candAscii = cand.nameNormAsciiFold ?? cand.nameNorm;

    // 提取专利候选原始变体中的括号并列双名别名
    const candAliases = new Set<string>();
    for (const rawVar of cand.rawNameVariants.slice(0, 4)) {
      const parsedVar = normalizePatentAssignee(rawVar, {
        countryCode: cand.resolvedCountry,
      });
      for (const a of parsedVar.aliasNorms) candAliases.add(a);
    }

    for (const q of normalizedQueries) {
      const qAscii = q.nameNormAsciiFold ?? q.nameNorm;
      const primaryEval = evaluatePatentNameMatch(
        q.nameNorm,
        qAscii,
        cand.nameNorm,
        candAscii,
      );
      if (
        primaryEval.score > bestScore ||
        (primaryEval.score === bestScore && primaryEval.exactIdentity)
      ) {
        bestScore = primaryEval.score;
        exactIdentity = exactIdentity || primaryEval.exactIdentity;
      }

      if (candAliases.has(q.nameNorm)) {
        bestScore = Math.max(bestScore, 0.98);
        exactIdentity = true;
      }

      for (const alias of q.aliasNorms) {
        const aliasEval = evaluatePatentNameMatch(alias, alias, cand.nameNorm, candAscii);
        if (
          aliasEval.score > bestScore ||
          (aliasEval.score === bestScore && aliasEval.exactIdentity)
        ) {
          bestScore = aliasEval.score;
          exactIdentity = exactIdentity || aliasEval.exactIdentity;
        }
      }
    }

    const candCountries = effectiveCountriesOfAssignee(cand);
    const countryConflict =
      resolvedCompanyCountry !== null &&
      candCountries.length > 0 &&
      !candCountries.includes(resolvedCompanyCountry);
    const countryVerified =
      resolvedCompanyCountry !== null &&
      candCountries.length > 0 &&
      candCountries.includes(resolvedCompanyCountry);

    return {
      cand,
      score: bestScore,
      exactIdentity,
      candCountries,
      countryConflict,
      countryVerified,
    };
  });

  scoredAll.sort(
    (a, b) =>
      b.score - a.score ||
      Number(b.exactIdentity) - Number(a.exactIdentity) ||
      Number(b.countryVerified) - Number(a.countryVerified) ||
      b.cand.totalPubCount - a.cand.totalPubCount,
  );

  const nonConflicting = scoredAll.filter((s) => !s.countryConflict);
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

  const best = nonConflicting[0]!;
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

  // 计算与次佳独立异企的差值 margin
  const bestClusterRoot = best.cand.operatingAssigneeDictId ?? best.cand.id;
  const bestRunnerUp = nonConflicting.find((other) => {
    if (other.cand.id === best.cand.id) return false;
    const otherRoot = other.cand.operatingAssigneeDictId ?? other.cand.id;
    if (otherRoot === bestClusterRoot) return false;
    if (
      other.cand.nameNorm === best.cand.nameNorm &&
      best.countryVerified &&
      other.countryVerified
    ) {
      return false;
    }
    return true;
  });
  const margin = best.score - (bestRunnerUp?.score ?? 0);

  if (margin < 0.1) {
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

  // 3. 要素三：技术部类冲突检测优先执行（即使国别未知或子集匹配，只要技术跨界冲突一律直接拒绝）
  const hasCompanyTechInput = Boolean(
    company.industry?.trim() ||
      (company.productKeywords && company.productKeywords.some((k) => k.trim().length > 0)),
  );

  const companyDomains = inferCompanyMacroDomains(company);
  const { dominantSectors, allPresentSectors } = inferAssigneeSectorProfile(best.cand);
  const dominantOverlap = [...companyDomains].filter((d) => dominantSectors.has(d));
  const anySectorOverlap = [...companyDomains].filter((d) => allPresentSectors.has(d));

  // 铁律：一旦公司行业与专利分类双方均明确落入官方宏观技术域且零交集，立即判冲突，绝不允许被通用标题词推翻！
  if (companyDomains.size > 0 && allPresentSectors.size > 0 && anySectorOverlap.length === 0) {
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
      reason: `主营行业（${[...companyDomains].join(',')}）与专利技术部类（${[...allPresentSectors].join(',')}）跨界冲突`,
      evidenceSource: null,
    };
  }

  // 4. 核验是否满足升级为 MATCHED_AUTO 的全部严格前提（缺任一即封顶 PENDING_DOMAIN_TECH_VERIFY）：
  //    ① 国别双向明确且一致（countryVerified === true）；
  //    ② 名称为精确一致（exactIdentity === true，地理尾词子集或反序词集一律封顶 PENDING）；
  //    ③ 候选非疑似个人 2～3 词无后缀裸名；
  //    ④ 候选自身非未验证母体的控股壳（仅直属企业法人或精确同名主体自动放行）；
  //    ⑤ 具备公司产品输入，且与专利占比 >= 30% 的主导 CPC 技术域重叠（或无分类号时专业非停用整词命中）。
  if (!best.countryVerified) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: dominantOverlap,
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
      techOverlapDomains: dominantOverlap,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '公司名与专利主体仅子集或乱序相近（如地区子公司对集团母公司），封顶待核验防跨实体误并',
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
      techOverlapDomains: dominantOverlap,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '专利申请人系无商业后缀与组织词的 2～3 词裸名，无法排除同名自然人，封顶待核验',
      evidenceSource: null,
    };
  }

  if (!hasCompanyTechInput) {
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
      reason: '名称与国别精确一致，但缺少公司产品线/行业词，待抓取产品页核验技术领域',
      evidenceSource: null,
    };
  }

  const directKwHit = hasDirectKeywordOverlap(company, best.cand);
  const techAutoVerified =
    dominantOverlap.length > 0 || (allPresentSectors.size === 0 && directKwHit);

  if (!techAutoVerified) {
    return {
      status: 'PENDING_DOMAIN_TECH_VERIFY',
      matchedAssigneeId: best.cand.id,
      matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
      nameScore: best.score,
      margin,
      resolvedCompanyCountry,
      matchedAssigneeCountries: best.candCountries,
      techOverlapDomains: dominantOverlap,
      nonCorporateCandidateCount: nonCorporateHits,
      reason: '尚未命中专利占比 >= 30% 的主导 CPC 技术部类，保留待核验',
      evidenceSource: null,
    };
  }

  return {
    status: 'MATCHED_AUTO',
    matchedAssigneeId: best.cand.id,
    matchedApplicantName: best.cand.rawNameVariants[0] ?? best.cand.nameNorm,
    nameScore: best.score,
    margin,
    resolvedCompanyCountry,
    matchedAssigneeCountries: best.candCountries,
    techOverlapDomains: dominantOverlap,
    nonCorporateCandidateCount: nonCorporateHits,
    reason: '名称精确一致、国别双向一致、官网域名有效且主导 CPC 技术部类核验通过',
    evidenceSource: buildGooglePatentsEvidencePayload(best.cand, best.score),
  };
}
