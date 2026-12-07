/**
 * 存量公司数据归一（2026-11-10）：country 变体 → ISO alpha-2、industry 空缺 → ISIC/NACE 锚定。
 *
 * 背景（dev 库实测）：canonical_company.country 里 `DE` 846 与 `德国` 72 并存，NULL 1169；
 * industry 2303 行为空，非空行是自由文本（中/英混杂）。判定链（judgment/gates.ts 的
 * normalizeCountryIso）按 ISO 读 country——中文国名让国家门静默 NOT_APPLICABLE；
 * 空 industry 让 ICP 行业规则（prefilterAttributes.industry）无从匹配。
 *
 * 本模块全部为**纯函数**（无 IO、无模型），供回填脚本与后续归一逻辑复用：
 *  - `normalizeCountryValue`：词表（vocab.ts，中/英/德）+ alpha-2/alpha-3 → alpha-2；
 *    不认识的值返回 null（绝不猜）。
 *  - `inferCountryFromAttributes`：仅用**确定性证据**补 NULL country——
 *    `attributes.gleif.registered_country`（T1 注册库）与 `website_profile.vat_id` 前缀
 *    （增值税号前两位是 ISO 国家码，DE/AT/CH 等）。
 *  - `inferIndustryFromAttributes`：ISIC_SEED 别名词表（industry-map 同一匹配器）对
 *    keywords/products/website_profile.evidence 做词面匹配，另接 TED CPV 与 FDA product code
 *    交叉表；命中节点按「命中词数 → 码具体度」选最优，产出 ISIC 英文名 + NACE 前缀 + 证据词。
 *
 * 不做什么：不改已有非空 industry（自由文本原样保留）；不从域名 TLD 猜国家；不认识的值
 * 只进报告，不落库。
 */
import { ISIC_SEED, type IsicNode } from './isic-seed';
import { lookupCountryIso } from './vocab';
import { matchIsicNodesForTerms, type IsicNodeMatch } from '../registry/industry-map';

/** ISO 3661-1 alpha-3 → alpha-2（仅覆盖词表国家 + 常见来源输出；其余不猜）。 */
const ISO3_TO_ISO2: Readonly<Record<string, string>> = Object.freeze({
  DEU: 'DE',
  AUT: 'AT',
  CHE: 'CH',
  USA: 'US',
  CHN: 'CN',
  JPN: 'JP',
  ITA: 'IT',
  FRA: 'FR',
  GBR: 'GB',
  IND: 'IN',
  NLD: 'NL',
  POL: 'PL',
  ESP: 'ES',
  MYS: 'MY',
  CAN: 'CA',
  BRA: 'BR',
  TUR: 'TR',
  AUS: 'AU',
});

/**
 * 认识的 alpha-2 码集合：词表国家的值 + 常见贸易国。`normalizeCountryIso`（判定链）把任意
 * 两字母大写直接当 ISO——回填侧更保守：只有认识的码才接受，避免把垃圾两字母值固化成国家。
 */
const KNOWN_ISO2: ReadonlySet<string> = new Set([
  ...Object.values(ISO3_TO_ISO2),
  'SE', 'DK', 'FI', 'NO', 'BE', 'LU', 'CZ', 'SK', 'HU', 'RO', 'BG', 'GR', 'PT', 'IE',
  'CY', 'MT', 'EE', 'LV', 'LT', 'SI', 'HR', 'RS', 'TR', 'UA', 'CA', 'MX', 'BR', 'AU', 'NZ', 'KR',
  'SG', 'IL', 'AE', 'SA', 'ZA', 'EG', 'MA', 'TN', 'VN', 'TH', 'MY', 'ID', 'PH', 'PK',
  'BD', 'LK', 'TW', 'HK', 'MO', 'AR', 'CL', 'CO', 'PE',
]);

const EXPLICIT_COUNTRY_TEXT_MAP: Readonly<Record<string, string>> = Object.freeze({
  'hong kong': 'HK',
  'hong kong, china': 'HK',
  'hong kong sar': 'HK',
  'hong kong sar, china': 'HK',
  hongkong: 'HK',
  '中国香港': 'HK',
  '香港': 'HK',
  taiwan: 'TW',
  'taiwan, province of china': 'TW',
  'taiwan, china': 'TW',
  'republic of china': 'TW',
  '台湾': 'TW',
  '中国台湾': 'TW',
  macao: 'MO',
  macau: 'MO',
  'macao, china': 'MO',
  'macau, china': 'MO',
  '中国澳门': 'MO',
  '澳门': 'MO',
  prc: 'CN',
  'p.r.c.': 'CN',
  'p.r. china': 'CN',
  "people's republic of china": 'CN',
  'mainland china': 'CN',
  '中国大陆': 'CN',
});

/**
 * VAT 号前缀 → ISO alpha-2。只收「前缀即国家」的体系（DE/AT/CH/FR/IT/NL/PL/ES/GB/CN…）；
 * 美国无 VAT，EIN 无前缀语义。AT 号形如 ATU12345678、CH 形如 CHE-123.456.789。
 */
const VAT_PREFIXES: Readonly<Record<string, string>> = Object.freeze({
  DE: 'DE',
  AT: 'AT',
  CH: 'CH',
  FR: 'FR',
  IT: 'IT',
  NL: 'NL',
  PL: 'PL',
  ES: 'ES',
  BE: 'BE',
  LU: 'LU',
  DK: 'DK',
  SE: 'SE',
  FI: 'FI',
  CZ: 'CZ',
  SK: 'SK',
  HU: 'HU',
  RO: 'RO',
  BG: 'BG',
  CY: 'CY',
  EL: 'GR',
  GR: 'GR',
  MT: 'MT',
  PT: 'PT',
  IE: 'IE',
  GB: 'GB',
  XI: 'GB',
  CN: 'CN',
  IN: 'IN',
  JP: 'JP',
  KR: 'KR',
  TR: 'TR',
  UA: 'UA',
  RS: 'RS',
  HR: 'HR',
  SI: 'SI',
  EE: 'EE',
  LV: 'LV',
  LT: 'LT',
  NO: 'NO',
});

/**
 * 原始 country 值 → ISO alpha-2；不认识的值返回 null。
 * 大小写与首尾空白不敏感；词表覆盖中/英/德国名（德国/Deutschland/germany → DE）。
 */
export function normalizeCountryValue(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const lower = trimmed.toLowerCase();
  const explicit = EXPLICIT_COUNTRY_TEXT_MAP[lower];
  if (explicit) return explicit;
  const mapped = lookupCountryIso(trimmed) ?? lookupCountryIso(lower);
  if (mapped) return mapped;
  if (/^[A-Za-z]{2}$/u.test(trimmed)) {
    const code = trimmed.toUpperCase();
    return KNOWN_ISO2.has(code) ? code : null;
  }
  if (/^[A-Za-z]{3}$/u.test(trimmed)) {
    return ISO3_TO_ISO2[trimmed.toUpperCase()] ?? null;
  }
  return null;
}

export interface CountryInference {
  iso: string;
  source: 'vat_id' | 'gleif_registered_country' | 'vies_registered_country';
  /** 触发推断的原始值（vat_id 本身是登记信息，非个人数据；仅用于报告追溯）。 */
  evidence: string;
}

function jsonObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

export function iso2FromVat(raw: string): string | null {
  const compact = raw.replace(/[\s.-]/gu, '').toUpperCase();
  const prefix = compact.slice(0, 2);
  const iso = VAT_PREFIXES[prefix];
  return iso ?? null;
}

/** 仅用确定性证据推断 NULL 国家（兼容粗略国别推断，VIES 与 VAT 提供税务线索）。 */
export function inferCountryFromAttributes(attributes: unknown): CountryInference | null {
  const root = jsonObject(attributes);
  if (!root) return null;
  const gleif = jsonObject(root.gleif);
  const registered = gleif?.registered_country;
  if (typeof registered === 'string') {
    const iso = normalizeCountryValue(registered);
    if (iso) return { iso, source: 'gleif_registered_country', evidence: registered };
  }
  const vies = jsonObject(root.vies);
  const viesRegistered = vies?.registered_country;
  if (typeof viesRegistered === 'string') {
    const iso = normalizeCountryValue(viesRegistered);
    if (iso) return { iso, source: 'vies_registered_country', evidence: viesRegistered };
  }
  const profile = jsonObject(root.website_profile);
  const vat = typeof vies?.vat_id === 'string' ? vies.vat_id : profile?.vat_id;
  if (typeof vat === 'string') {
    const iso = iso2FromVat(vat);
    if (iso) return { iso, source: 'vat_id', evidence: vat };
  }
  return null;
}

/** TED CPV 前缀锚（去尾零：'42120000'→'4212'，覆盖子树 4212xxxx）。 */
function cpvSubtreePrefix(code: string): string {
  return code.replace(/0+$/u, '') || code;
}

function stringArray(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
    : [];
}

export interface IndustryInference {
  isicCode: string;
  /** ISIC 英文名（回填写入 canonical_company.industry 的值）。 */
  isicName: string;
  nacePrefixes: string[];
  /** 命中的词/码（截断后随 attributes.industry_normalization 落库，供复核）。 */
  matchedTerms: string[];
  /** 证据来自哪些属性域（keywords/products/website_profile/ted/fda）。 */
  sources: string[];
}

const MAX_STORED_TERMS = 8;
const MAX_TERM_CHARS = 80;

function storableTerm(term: string): boolean {
  return term.length <= MAX_TERM_CHARS && !/\d{7,}/u.test(term);
}

/** 推断可选端口：FDA product code 无内置交叉表，由调用方从 canonical_taxonomy 提供 code→panel。 */
export interface IndustryInferencePorts {
  fdaPanelOf?: (code: string) => string | null;
}

/**
 * 空 industry 的确定性推断。证据域：
 *  - keywords / products：受控词（已是短词）；
 *  - website_profile.evidence：官网抽取的证据句——句子本身不落库，落库的只有命中的别名；
 *  - ted.cpv：中标公告 CPV 码 → ISIC crosswalks.cpv 前缀锚；
 *  - fda.product_codes：FDA 器械产品码 →（ports 提供 code→panel）→ ISIC crosswalks.fdaPanels。
 * 没有任何命中返回 null（绝不猜）。
 */
export function inferIndustryFromAttributes(
  attributes: unknown,
  ports?: IndustryInferencePorts,
): IndustryInference | null {
  const root = jsonObject(attributes);
  if (!root) return null;
  const bySource: Array<[string, string[]]> = [
    ['keywords', stringArray(root.keywords)],
    ['products', stringArray(root.products)],
    ['streaming_extraction', stringArray(jsonObject(root.streaming_extraction)?.mainProducts)],
    ['website_profile', stringArray(jsonObject(root.website_profile)?.evidence)],
  ];
  const matches = new Map<
    string,
    { match: IsicNodeMatch; sources: Set<string>; weight: number; weightedSources: Set<string> }
  >();
  // 受控词（keywords/products/streaming_extraction.mainProducts）命中权重 2，自由证据句（website_profile.evidence）权重 1：
  // 官网整句常顺带提到材质/配件词（如「不锈钢」），加权后不会盖过受控词的直接证据。
  // 落库口径：受控词存原词；自由证据句**只存命中的词表别名**（`alias:pump`）——证据句可能
  // 含人名/联系方式（PII），整句绝不进入 attributes 与报告。
  const absorb = (nodeMatches: IsicNodeMatch[], source: string): void => {
    if (nodeMatches.length === 0) return;
    const controlled =
      source === 'keywords' || source === 'products' || source === 'streaming_extraction';
    const perTermWeight = controlled ? 2 : 1;
    for (const nodeMatch of nodeMatches) {
      const current = matches.get(nodeMatch.code) ?? {
        match: { ...nodeMatch, matchedTerms: [], matchedAliases: [] },
        sources: new Set<string>(),
        weight: 0,
        weightedSources: new Set<string>(),
      };
      if (controlled) {
        for (const term of nodeMatch.matchedTerms) {
          if (!current.match.matchedTerms.includes(term)) {
            current.match.matchedTerms.push(term);
            current.weight += perTermWeight;
          }
        }
      } else {
        // 自由文本源：别名全部留痕，但**每个源对该节点最多计 1 分**——一句提到两个别名
        // 不得盖过受控词（受控词每词 2 分）。
        if (!current.weightedSources.has(source)) {
          current.weight += perTermWeight;
          current.weightedSources.add(source);
        }
        for (const alias of nodeMatch.matchedAliases) {
          const term = `alias:${alias}`;
          if (!current.match.matchedTerms.includes(term)) current.match.matchedTerms.push(term);
        }
      }
      current.sources.add(source);
      matches.set(nodeMatch.code, current);
    }
  };
  for (const [source, terms] of bySource) {
    absorb(matchIsicNodesForTerms(terms), source);
  }
  // 官方工商行业码（UK Companies House 5 位 SIC / 法国 INPI NAF 等）→ NACE Rev.2 前缀锚。
  const registryCodes: Array<{ source: string; raw: string; naceDigits: string }> = [];
  for (const code of stringArray(jsonObject(root.ch_registry)?.sic_codes)) {
    const digits = code.replace(/\D/gu, '');
    if (digits.length >= 4) registryCodes.push({ source: 'ch_registry', raw: code, naceDigits: digits.slice(0, 4) });
  }
  for (const code of stringArray(jsonObject(root.registry)?.sic_codes)) {
    const digits = code.replace(/\D/gu, '');
    if (digits.length >= 2) registryCodes.push({ source: 'registry', raw: code, naceDigits: digits.slice(0, 4) });
  }
  if (registryCodes.length > 0) {
    for (const entry of registryCodes) {
      let bestNode: IsicNode | null = null;
      let bestAnchorLen = 0;
      for (const node of ISIC_SEED as readonly IsicNode[]) {
        const anchors = node.crosswalks?.nace ?? [];
        for (const anchor of anchors) {
          const anchorDigits = anchor.replace(/\D/gu, '');
          if (!anchorDigits) continue;
          if (entry.naceDigits.startsWith(anchorDigits) && anchorDigits.length > bestAnchorLen) {
            bestNode = node;
            bestAnchorLen = anchorDigits.length;
          }
        }
      }
      if (!bestNode) continue;
      const current = matches.get(bestNode.code) ?? {
        match: {
          code: bestNode.code,
          en: bestNode.en,
          nacePrefixes: [...(bestNode.crosswalks?.nace ?? [])],
          matchedTerms: [],
          matchedAliases: [],
        },
        sources: new Set<string>(),
        weight: 0,
        weightedSources: new Set<string>(),
      };
      const term = `nace:${entry.raw}`;
      if (!current.match.matchedTerms.includes(term)) {
        current.match.matchedTerms.push(term);
        current.weight += 3;
      }
      current.sources.add(entry.source);
      matches.set(bestNode.code, current);
    }
  }
  // TED CPV：反向查 ISIC crosswalks.cpv 前缀锚。
  const cpvCodes = stringArray(jsonObject(root.ted)?.cpv);
  if (cpvCodes.length > 0) {
    for (const node of ISIC_SEED as readonly IsicNode[]) {
      const anchors = node.crosswalks?.cpv ?? [];
      if (anchors.length === 0) continue;
      const hit = cpvCodes.find((code) =>
        anchors.some((anchor) => code.startsWith(cpvSubtreePrefix(anchor))),
      );
      if (!hit) continue;
      const current = matches.get(node.code) ?? {
        match: {
          code: node.code,
          en: node.en,
          nacePrefixes: [...(node.crosswalks?.nace ?? [])],
          matchedTerms: [],
          matchedAliases: [],
        },
        sources: new Set<string>(),
        weight: 0,
        weightedSources: new Set<string>(),
      };
      // 存前缀形态（去尾零）：8 位原码会被 sanitizer 的电话形态规则丢弃。
      const term = `cpv:${cpvSubtreePrefix(hit)}`;
      if (!current.match.matchedTerms.includes(term)) {
        current.match.matchedTerms.push(term);
        current.weight += 1;
      }
      current.sources.add('ted');
      matches.set(node.code, current);
    }
  }
  // FDA product code：code→panel 由调用方提供，再查 ISIC crosswalks.fdaPanels。
  const fdaCodes = stringArray(jsonObject(root.fda)?.product_codes);
  if (fdaCodes.length > 0 && ports?.fdaPanelOf) {
    const panelsByCode = new Map<string, string>();
    for (const code of fdaCodes) {
      const panel = ports.fdaPanelOf(code);
      if (panel) panelsByCode.set(code, panel);
    }
    for (const node of ISIC_SEED as readonly IsicNode[]) {
      const panels = node.crosswalks?.fdaPanels ?? [];
      const hit = [...panelsByCode.entries()].find(([, panel]) => panels.includes(panel));
      if (!hit) continue;
      const code = hit[0];
      const current = matches.get(node.code) ?? {
        match: {
          code: node.code,
          en: node.en,
          nacePrefixes: [...(node.crosswalks?.nace ?? [])],
          matchedTerms: [],
          matchedAliases: [],
        },
        sources: new Set<string>(),
        weight: 0,
        weightedSources: new Set<string>(),
      };
      const term = `fda:${code}`;
      if (!current.match.matchedTerms.includes(term)) {
        current.match.matchedTerms.push(term);
        current.weight += 1;
      }
      current.sources.add('fda');
      matches.set(node.code, current);
    }
  }
  if (matches.size === 0) return null;
  const best = [...matches.values()].sort(
    (a, b) =>
      b.weight - a.weight ||
      b.match.matchedTerms.length - a.match.matchedTerms.length ||
      b.match.code.length - a.match.code.length ||
      a.match.code.localeCompare(b.match.code),
  )[0]!;
  return {
    isicCode: best.match.code,
    isicName: best.match.en,
    nacePrefixes: best.match.nacePrefixes,
    // 证据句截断后落库（只留命中依据；整句可能含电话形态被 sanitizer 拒收）。
    matchedTerms: best.match.matchedTerms
      .map((term) =>
        term.length > MAX_TERM_CHARS ? `${term.slice(0, MAX_TERM_CHARS - 1)}…` : term,
      )
      .filter(storableTerm)
      .slice(0, MAX_STORED_TERMS),
    sources: [...best.sources].sort(),
  };
}

export interface CompanyNormalizationPlan {
  /** country 变化：变体归一（德国→DE）或确定性证据补空。 */
  country?: { from: string | null; to: string; reason: 'variant' | CountryInference['source'] };
  /** industry 变化：仅当原值为空（null/空白）时回填。 */
  industry?: { from: null; to: string; inference: IndustryInference };
}

/**
 * 单行归一计划（幂等：已归一/非空的值不再产生变化）。
 * - country 非空但不是标准 alpha-2 → 归一（不认识的值不动，返回 undefined）；
 * - country 空 → 仅当有确定性证据时补；
 * - industry 空 → 有证据时推断，非空值永不覆盖。
 */
export function planCompanyNormalization(
  row: {
    country: string | null | undefined;
    industry: string | null | undefined;
    attributes: unknown;
  },
  ports?: IndustryInferencePorts,
): CompanyNormalizationPlan {
  const plan: CompanyNormalizationPlan = {};
  const countryRaw = typeof row.country === 'string' ? row.country.trim() : '';
  if (countryRaw) {
    const iso = normalizeCountryValue(countryRaw);
    if (iso && iso !== row.country) plan.country = { from: row.country ?? null, to: iso, reason: 'variant' };
  } else {
    const inference = inferCountryFromAttributes(row.attributes);
    if (inference) plan.country = { from: null, to: inference.iso, reason: inference.source };
  }
  const industryRaw = typeof row.industry === 'string' ? row.industry.trim() : '';
  if (!industryRaw) {
    const inference = inferIndustryFromAttributes(row.attributes, ports);
    if (inference) plan.industry = { from: null, to: inference.isicName, inference };
  }
  return plan;
}

export type ChinesePeerFilterReason =
  | 'country_cn'
  | 'cn_registration'
  | 'domain_cn_with_cn_address';

export interface ChinesePeerCandidateInput {
  readonly country?: string | null;
  readonly domain?: string | null;
  readonly attributes?: unknown;
  readonly phones?: readonly string[];
  /** Optional explicit target countries for the workspace/ICP; when containing 'CN', skip filtering. */
  readonly workspaceTargetCountries?: readonly string[];
  /** Optional raw target market labels (e.g. "Greater China", "中国") for target market check. */
  readonly targetMarketLabels?: readonly string[];
}

export interface ChinesePeerCandidateVerdict {
  readonly isChinesePeer: boolean;
  readonly reason: ChinesePeerFilterReason | null;
}

/** 18-character Mainland China Unified Social Credit Code (企业 91/92/93...). */
const CN_USCC_RE = /^9[123]\d{6}[0-9A-HJ-NPQRTUWXY]{10}$/u;
const CN_ICP_FILING_RE =
  /[京津沪渝冀豫云辽黑湘皖鲁新苏浙赣鄂桂甘晋蒙陕吉闽贵粤青藏川宁琼]\s*ICP\s*备/iu;
const GREATER_CHINA_MARKET_RE = /\bgreater\s+china\b|大中华|中国大陆/iu;
const NON_MAINLAND_CN_REGION_RE = /\b(?:hong\s*kong|taiwan|macao|macau)\b|香港|台湾|澳门/iu;
const MAINLAND_CN_ADDRESS_RE =
  /\b(?:china|p\.?\s*r\.?\s*china|prc|beijing|shanghai|shenzhen|guangzhou|dongguan|foshan|ningbo|hangzhou|wenzhou|suzhou|wuxi|nanjing|changzhou|kunshan|qingdao|jinan|yantai|tianjin|chongqing|chengdu|wuhan|changsha|zhengzhou|xi'?an|xiamen|fuzhou|quanzhou|hefei|dalian|shenyang|harbin|zhejiang|jiangsu|guangdong|shandong|fujian|hebei|henan|hubei|hunan|sichuan|anhui|liaoning|shaanxi)\b|中国(?!香港|台湾|澳门)|北京|上海|深圳|广州|东莞|佛山|宁波|杭州|温州|苏州|无锡|南京|青岛|天津|重庆|成都|武汉|厦门|福州|浙江|江苏|广东|山东|福建/iu;

function extractStringValuesForCnCheck(attributes: unknown): {
  registrationTokens: string[];
  addressStrings: string[];
} {
  const attrs = jsonObject(attributes);
  if (!attrs) return { registrationTokens: [], addressStrings: [] };
  const wp = jsonObject(attrs.website_profile);
  const reg = jsonObject(attrs.registry);
  const gleif = jsonObject(attrs.gleif);
  const dirAddr = jsonObject(attrs.directory_address);

  const registrationTokens = [
    attrs.registration_number,
    attrs.vat_id,
    wp?.register_number,
    wp?.vat_id,
    reg?.registration_number,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length >= 4);

  const addressStrings = [
    attrs.city,
    attrs.address_line_1,
    attrs.address_line_2,
    attrs.listing_location,
    wp?.registered_address,
    reg?.headquarters_address,
    gleif?.registered_country,
    gleif?.registered_city,
    dirAddr?.raw,
    dirAddr?.city,
    dirAddr?.country,
    dirAddr?.region,
  ].filter((v): v is string => typeof v === 'string' && v.trim().length >= 2);

  return { registrationTokens, addressStrings };
}

function hasMainlandChinaAddressEvidence(addressStrings: readonly string[]): boolean {
  for (const text of addressStrings) {
    if (NON_MAINLAND_CN_REGION_RE.test(text)) continue;
    if (MAINLAND_CN_ADDRESS_RE.test(text)) return true;
  }
  return false;
}

/**
 * 唯一共享的默认中国同行判定（负责人 2026-12-08 决定；#1345 与 #1346 共用，宁可不滤也不误杀海外买家）：
 *  1) 工作空间/ICP 目标市场包含 CN（含 China / 中国 / PRC / Greater China）→ 一律不过滤；
 *  2) 公司国家已确定且不是 CN（含 US/DE/GB/MX/HK/TW/MO 等）→ 一律不过滤，即使有中国办事处电话或 .com.cn 子站；
 *  3) 公司国家已确定且为 CN → 过滤（`country_cn`）；
 *  4) 公司国家未知时，仅强信号才过滤：
 *     - 中国大陆统一社会信用代码（18 位 91/92/93 开头）或 ICP 备案号（`cn_registration`）；
 *     - `.cn` 主域且具备明确中国大陆地址证据（`domain_cn_with_cn_address`）。
 */
export function isChinesePeerCompanyCandidate(
  input: ChinesePeerCandidateInput,
): ChinesePeerCandidateVerdict {
  const targetCandidates = [
    ...(input.workspaceTargetCountries ?? []),
    ...(input.targetMarketLabels ?? []),
  ];
  for (const rawTarget of targetCandidates) {
    if (typeof rawTarget !== 'string') continue;
    if (normalizeCountryValue(rawTarget) === 'CN' || GREATER_CHINA_MARKET_RE.test(rawTarget)) {
      return { isChinesePeer: false, reason: null };
    }
  }

  const normalizedCountry = normalizeCountryValue(input.country);
  if (normalizedCountry === 'CN') {
    return { isChinesePeer: true, reason: 'country_cn' };
  }
  if (normalizedCountry !== null) {
    return { isChinesePeer: false, reason: null };
  }

  const { registrationTokens, addressStrings } = extractStringValuesForCnCheck(input.attributes);
  for (const token of registrationTokens) {
    const compact = token.replace(/[\s.-]/gu, '').toUpperCase();
    if (CN_USCC_RE.test(compact) || CN_ICP_FILING_RE.test(token)) {
      return { isChinesePeer: true, reason: 'cn_registration' };
    }
  }

  const cleanDomain = (input.domain ?? '')
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//u, '')
    .replace(/\/.*$/u, '')
    .replace(/\.+$/u, '');
  const isCnDomain = Boolean(cleanDomain && (cleanDomain === 'cn' || cleanDomain.endsWith('.cn')));
  if (isCnDomain && hasMainlandChinaAddressEvidence(addressStrings)) {
    return { isChinesePeer: true, reason: 'domain_cn_with_cn_address' };
  }

  return { isChinesePeer: false, reason: null };
}
