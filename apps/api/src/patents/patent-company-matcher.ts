/**
 * P0 三要素公司匹配器与判定技术证据包构造器（纯函数，对接 canonical_company 与 evidence-bundle.ts）。
 *
 * 对标《P0 专利本地子集与名称归一技术规格》§4.4、§6.2 第 5 项：
 *  1. 要素一（名称 + 主体性质门）：自动拦截高校科研院所与自然人主体；多语种归一相似度 >= 0.90 且
 *     与次佳独立企业的差值 margin >= 0.10（同集团壳穿透实体合并计分，不互相抵消 margin）；
 *  2. 要素二（国家/地区）：支持国家码直接比对及国家顶级域（.de/.fr/.it/.nl/.co.uk 等）辅助推断，
 *     通用域（.com/.eu/.net/.io 等）视为国别未知；双方均为两位国家码且无交集时立即判 REJECTED_COUNTRY_CONFLICT；
 *  3. 要素三（官网域名有效 + 产品线与专利 CPC/标题领域一致）：拦截缺失/停泊/社媒/黄页域名；
 *     产品行业明确跨界冲突时判 REJECTED_TECH_MISMATCH；缺乏产品信息无法核验第三要素时标
 *     PENDING_DOMAIN_TECH_VERIFY，仅三要素全过才标 MATCHED_AUTO。
 */

import { parse as parseDomain } from 'tldts';
import { normalizeDomain } from '../discovery/identity';
import { trigramDice } from '../registry/merge';
import {
  normalizePatentAssignee,
  type PatentEntityKind,
} from './patent-name-normalizer';

export const PATENT_CC_BY_ATTRIBUTION =
  '"Google Patents Public Data" by IFI CLAIMS Patent Services and Google, licensed under CC BY 4.0 (https://creativecommons.org/licenses/by/4.0/); filtered and normalized';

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
}

export interface AssigneeCandidateForMatch {
  readonly id: number;
  readonly nameNorm: string;
  readonly nameNormAsciiFold: string | null;
  readonly groupBrandStem: string;
  readonly resolvedCountry: string;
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
  hu: 'HU',
  au: 'AU',
};

interface TechMacroDomainRule {
  readonly id: string;
  readonly cpcPrefixes: ReadonlyArray<string>;
  readonly keywords: RegExp;
}

// 工业/消费宏观技术域：用于第三要素验证公司主营产品线与专利 CPC/标题是否同域或跨界冲突
const TECH_MACRO_DOMAINS: ReadonlyArray<TechMacroDomainRule> = [
  {
    id: 'textile_apparel_bedding',
    cpcPrefixes: ['A41', 'A42', 'A43', 'A47G', 'A47C', 'D01', 'D02', 'D03', 'D04', 'D05', 'D06'],
    keywords:
      /\b(?:bedding|duvet|pillow|mattress|linen|cotton|textile|fabric|garment|apparel|clothing|footwear|towel|curtain|upholstery|weaving|knitting)\b|床品|床单|被套|家纺|纺织|服装|面料|布草/iu,
  },
  {
    id: 'food_agriculture',
    cpcPrefixes: ['A01', 'A21', 'A22', 'A23', 'A24', 'C12'],
    keywords:
      /\b(?:food|beverage|bakery|dairy|meat|confectionery|agricultural|farming|fertilizer|animal\s+feed|brewery)\b|食品|饮料|烘焙|乳制品|农业|饲料/iu,
  },
  {
    id: 'medical_pharma_biotech',
    cpcPrefixes: ['A61', 'C07K', 'C12N', 'C12Q', 'G01N33'],
    keywords:
      /\b(?:medical|surgical|implant|catheter|endoscop\w*|dental|orthop\w*|pharma\w*|therapeutic\w*|vaccine|diagnostic\w*|clinical|hospital|biotech\w*)\b|医疗|手术|植入|牙科|制药|诊断|生物医药/iu,
  },
  {
    id: 'packaging_conveying_printing',
    cpcPrefixes: ['B65', 'B41', 'B31'],
    keywords:
      /\b(?:packaging|thermoforming|cartoning|bottling|filling|labeling|palletiz\w*|conveyor|wrapping|sealing|printing|corrugated)\b|包装|灌装|贴标|码垛|输送|封口|印刷/iu,
  },
  {
    id: 'machining_robotics_automation',
    cpcPrefixes: ['B23', 'B24', 'B25', 'B21', 'B22', 'G05B'],
    keywords:
      /\b(?:robot\w*|cnc|machine\s+tool|milling|lathe|grinding|welding|stamping|manipulator|automation|plc|actuator|mechatron\w*|laser\s+cutting)\b|机器人|机床|数控|焊接|冲压|自动化|机械手|执行器|激光切割/iu,
  },
  {
    id: 'fluid_hvac_chiller_thermal',
    cpcPrefixes: ['F04', 'F15', 'F16K', 'F16L', 'F24', 'F25', 'F28'],
    keywords:
      /\b(?:pump|pumps|compressor|valve|hydraulic|pneumatic|chiller|cooling|refrigerat\w*|heat\s+exchanger|hvac|ventilat\w*|boiler|filtration)\b|水泵|泵|压缩机|阀门|液压|气动|冷水机|制冷|换热器|暖通/iu,
  },
  {
    id: 'mechanical_bearings_drives',
    cpcPrefixes: ['F16C', 'F16D', 'F16H', 'F16B', 'F16F', 'F16J'],
    keywords:
      /\b(?:bearing|linear\s+guide|ball\s+screw|gearbox|transmission|clutch|brake|coupling|fastener|seal|shaft|spindle)\b|轴承|导轨|丝杠|减速机|齿轮箱|离合器|制动器|联轴器|主轴/iu,
  },
  {
    id: 'electrical_power_solar_cable_ev',
    cpcPrefixes: ['H01B', 'H01F', 'H01H', 'H01L31', 'H01M', 'H01R', 'H02', 'B60L', 'Y02E10'],
    keywords:
      /\b(?:cable|wire|harness|connector|photovoltaic|solar|pv\s+module|hjt|inverter|battery|charger|charging|evse|motor|transformer|switchgear|power\s+supply)\b|电缆|软缆|线束|连接器|光伏|组件|电池片|逆变器|储能|充电桩|电机|变压器|配电/iu,
  },
  {
    id: 'optics_laser_lighting_sensor',
    cpcPrefixes: ['G01', 'G02', 'G03', 'H01S', 'F21', 'H05B'],
    keywords:
      /\b(?:laser|optical|optics|photon\w*|lens|sensor|spectromet\w*|microscop\w*|metrology|vision|lidar|encoder|measuring|lighting|luminaire|led\s+light\w*|lamp|studio\s+light\w*)\b|激光|光学|镜头|传感器|光谱|显微镜|视觉|编码器|测量|照明|灯具|摄影灯|补光灯/iu,
  },
  {
    id: 'semiconductor_computing_telecom',
    cpcPrefixes: ['H01L', 'G06', 'G11C', 'H03', 'H04', 'H05K'],
    keywords:
      /\b(?:semiconductor|wafer|lithography|integrated\s+circuit|asic|fpga|pcb|telecom\w*|wireless|antenna|radar|server|cloud\s+software)\b|半导体|晶圆|光刻|芯片|集成电路|电路板|通信|天线|雷达/iu,
  },
  {
    id: 'automotive_transport_aerospace',
    cpcPrefixes: ['B60', 'B61', 'B62', 'B63', 'B64', 'F01', 'F02'],
    keywords:
      /\b(?:automotive|vehicle|passenger\s+car|truck|trailer|caravan|chassis|suspension|wheel|tire|tyre|tpms|powertrain|railway|locomotive|aircraft|aerospace|marine|shipbuilding)\b|汽车|整车|卡车|挂车|房车|底盘|悬架|车桥|轮胎|轮毂|胎压|气门嘴|平衡块|轨道交通|航空|船舶/iu,
  },
  {
    id: 'hospitality_personal_care_consumer',
    cpcPrefixes: ['A45D', 'A46B', 'A47G', 'A47K', 'A61K8'],
    keywords:
      /\b(?:amenities|toiletries|cosmetic\w*|personal\s+care|toothbrush|toothpaste|shampoo|soap|hotel\s+supplies)\b|洗漱|客房用品|酒店用品|个人护理|牙刷|牙膏|沐浴/iu,
  },
  {
    id: 'chemicals_polymers_plastics',
    cpcPrefixes: ['B29', 'C01', 'C07', 'C08', 'C09', 'C10'],
    keywords:
      /\b(?:polymer|plastic|resin|injection\s+molding|extrusion|elastomer|rubber|coating|adhesive|pigment|chemical|petrochemical|catalyst)\b|塑料|树脂|注塑|挤出|橡胶|涂料|胶粘剂|化工|催化剂/iu,
  },
  {
    id: 'construction_building_materials',
    cpcPrefixes: ['E01', 'E02', 'E03', 'E04', 'E05', 'E06', 'C04B'],
    keywords:
      /\b(?:construction|building|concrete|cement|scaffolding|facade|roofing|window|door|civil\s+engineering|excavat\w*)\b|建筑|混凝土|水泥|幕墙|门窗|工程机械/iu,
  },
];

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

export function computePatentNameSimilarity(
  companyNorm: string,
  companyAscii: string,
  assigneeNorm: string,
  assigneeAscii: string,
): number {
  if (!companyNorm || !assigneeNorm) return 0;
  if (companyNorm === assigneeNorm) return 1.0;
  if (companyAscii && assigneeAscii && companyAscii === assigneeAscii) return 0.97;

  const qTokens = companyNorm.split(' ').filter(Boolean);
  const cTokens = assigneeNorm.split(' ').filter(Boolean);
  if (qTokens.length === 0 || cTokens.length === 0) return 0;

  const qSet = new Set(qTokens);
  const cSet = new Set(cTokens);
  const inter = [...qSet].filter((t) => cSet.has(t)).length;
  const union = qSet.size + cSet.size - inter;
  const jaccard = union > 0 ? inter / union : 0;

  // 若一方完整包含另一方且仅差 1 个地域/通用尾部修饰词，给受控子集分；多词差异严格扣分防泛名误并
  let subsetScore = 0;
  if (inter === qSet.size && cSet.size > qSet.size && qTokens[0] === cTokens[0]) {
    const extraTokens = cTokens.filter((t) => !qSet.has(t));
    const onlyGeoTail = extraTokens.every((t) =>
      /^(?:technologies|technology|technik|systems|systeme|holding|holdings|international|deutschland|germany|europe|uk|italia|france|usa)$/u.test(
        t,
      ),
    );
    subsetScore = onlyGeoTail
      ? Math.max(0.92 - (extraTokens.length - 1) * 0.04, jaccard)
      : Math.max(0.84 - extraTokens.length * 0.06, jaccard);
  } else if (inter === cSet.size && qSet.size > cSet.size && qTokens[0] === cTokens[0]) {
    const extraTokens = qTokens.filter((t) => !cSet.has(t));
    const onlyGeoTail = extraTokens.every((t) =>
      /^(?:technologies|technology|technik|systems|systeme|holding|holdings|international|deutschland|germany|europe|uk|italia|france|usa)$/u.test(
        t,
      ),
    );
    subsetScore = onlyGeoTail
      ? Math.max(0.92 - (extraTokens.length - 1) * 0.04, jaccard)
      : Math.max(0.84 - extraTokens.length * 0.06, jaccard);
  }

  const dice = trigramDice(companyAscii || companyNorm, assigneeAscii || assigneeNorm);
  if (inter === 0) {
    return dice >= 0.92 ? 0.91 : dice * 0.75;
  }
  return Math.max(jaccard, subsetScore, (jaccard + dice) / 2);
}

function inferCompanyMacroDomains(company: CandidateCompanyForPatentMatch): Set<string> {
  const combined = [
    company.industry ?? '',
    ...(company.productKeywords ?? []),
  ]
    .join(' ')
    .trim();
  const matched = new Set<string>();
  if (!combined) return matched;
  for (const rule of TECH_MACRO_DOMAINS) {
    if (rule.keywords.test(combined)) {
      matched.add(rule.id);
    }
  }
  return matched;
}

function inferAssigneeMacroDomains(candidate: AssigneeCandidateForMatch): Set<string> {
  const codes = [...candidate.topCpcCodes, ...candidate.topIpcCodes].map((c) =>
    c.replace(/\s+/gu, '').toUpperCase(),
  );
  const titles = (candidate.representativePatents ?? [])
    .map((p) => p.title ?? '')
    .join(' ');

  const matched = new Set<string>();
  for (const rule of TECH_MACRO_DOMAINS) {
    if (
      codes.some((code) => rule.cpcPrefixes.some((prefix) => code.startsWith(prefix))) ||
      (titles && rule.keywords.test(titles))
    ) {
      matched.add(rule.id);
    }
  }
  return matched;
}

function hasDirectKeywordOverlap(
  company: CandidateCompanyForPatentMatch,
  candidate: AssigneeCandidateForMatch,
): boolean {
  const titles = (candidate.representativePatents ?? [])
    .map((p) => (p.title ?? '').toLowerCase())
    .join(' ');
  if (!titles) return false;
  for (const kw of company.productKeywords ?? []) {
    const clean = kw.trim().toLowerCase();
    if (clean.length >= 4 && titles.includes(clean)) return true;
  }
  return false;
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
  const repPatents = (candidate.representativePatents ?? []).slice(0, 5);
  const latestFilingYear =
    candidate.latestFilingDate && candidate.latestFilingDate >= 18000101
      ? Math.floor(candidate.latestFilingDate / 10000)
      : null;

  return {
    source_page: repPatents[0]?.googlePatentsUrl ?? 'https://patents.google.com/',
    _ts: capturedAtIso,
    match_confidence: Number(confidence.toFixed(4)),
    applicant_name: candidate.rawNameVariants[0] ?? candidate.nameNorm,
    patent_count: candidate.totalPubCount,
    family_count: candidate.familyCount,
    recent_patent_count: candidate.recentPubCount,
    cpc_codes: [...candidate.topCpcCodes].slice(0, 12),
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
  // 先校验官网域名有效性（要素三前置门）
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

  // 计算每个候选的最佳名称分，并区分「国别一致候选」与「国别冲突候选」
  const scoredAll = eligibleCorporates.map((cand) => {
    let bestScore = 0;
    const candAscii = cand.nameNormAsciiFold ?? cand.nameNorm;
    for (const q of normalizedQueries) {
      const qAscii = q.nameNormAsciiFold ?? q.nameNorm;
      const s = computePatentNameSimilarity(q.nameNorm, qAscii, cand.nameNorm, candAscii);
      if (s > bestScore) bestScore = s;
      for (const alias of q.aliasNorms) {
        const aliasScore = computePatentNameSimilarity(alias, alias, cand.nameNorm, candAscii);
        if (aliasScore > bestScore) bestScore = aliasScore;
      }
    }
    const candCountries = effectiveCountriesOfAssignee(cand);
    const countryConflict =
      resolvedCompanyCountry !== null &&
      candCountries.length > 0 &&
      !candCountries.includes(resolvedCompanyCountry);
    return {
      cand,
      score: bestScore,
      candCountries,
      countryConflict,
    };
  });

  scoredAll.sort((a, b) => b.score - a.score || b.cand.totalPubCount - a.cand.totalPubCount);

  const sameCountryCompatible = scoredAll.filter((s) => !s.countryConflict);
  if (sameCountryCompatible.length === 0) {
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

  const best = sameCountryCompatible[0]!;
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

  // 计算与次佳「独立异企」的差值 margin（同实体壳穿透链或完全同名同国双记录不互扣 margin）
  const bestClusterRoot = best.cand.operatingAssigneeDictId ?? best.cand.id;
  const bestRunnerUp = sameCountryCompatible.find((other) => {
    if (other.cand.id === best.cand.id) return false;
    const otherRoot = other.cand.operatingAssigneeDictId ?? other.cand.id;
    if (otherRoot === bestClusterRoot) return false;
    if (other.cand.nameNorm === best.cand.nameNorm && resolvedCompanyCountry !== null) {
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

  // 要素三：产品线与专利 CPC/标题领域一致性核对
  const hasCompanyTechInput = Boolean(
    company.industry?.trim() ||
      (company.productKeywords && company.productKeywords.some((k) => k.trim().length > 0)),
  );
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
      reason: '名称与国别已匹配，但缺少公司产品线/行业词，待抓取产品页核验技术领域',
      evidenceSource: null,
    };
  }

  const companyDomains = inferCompanyMacroDomains(company);
  const assigneeDomains = inferAssigneeMacroDomains(best.cand);
  const overlapDomains = [...companyDomains].filter((d) => assigneeDomains.has(d));
  const directKwHit = hasDirectKeywordOverlap(company, best.cand);

  if (companyDomains.size > 0 && assigneeDomains.size > 0 && overlapDomains.length === 0 && !directKwHit) {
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
      reason: `主营行业（${[...companyDomains].join(',')}）与专利技术部类（${[...assigneeDomains].join(',')}）跨界冲突`,
      evidenceSource: null,
    };
  }

  if (overlapDomains.length === 0 && !directKwHit) {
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
      reason: '公司行业描述偏泛，尚未命中专利 CPC/标题对应技术域，保留待核验',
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
    techOverlapDomains: overlapDomains,
    nonCorporateCandidateCount: nonCorporateHits,
    reason: '名称、国别、官网域名及专利技术部类三要素核验通过',
    evidenceSource: buildGooglePatentsEvidencePayload(best.cand, best.score),
  };
}
