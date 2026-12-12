/**
 * openFDA（api.fda.gov）—— 美国 FDA 官方开放数据 API，零鉴权 REST 客户端。
 * 器械注册目录 `device/registrationlisting` = 在美注册的制造商/品牌委托方/进口商；
 * `device/510k` = 器械上市前清关记录。
 *
 * 合规与口径（2026-12-07 负责人决定及 FDA 字段字典核验）：
 *  - CC0 公共领域（署名非义务）；
 *  - 读取 `owner_operator.official_correspondent`（姓名与电话；实测接口无 title 字段）写入联系人层（source_type='regulatory'）；
 *  - **严格排除 `registration.us_agent`** 以及 `subaccount_company_name` 明显属于第三方代理机构的联络人（数据质量红线）；
 *  - 510(k) 的 `third_party_flag` 经 FDA 官方文档与实测核验表示「是否经 Accredited Persons 第三方审评」，
 *    并非「是否由第三方顾问代办」，因此本模块不把 510(k) `contact` 作为企业内部联系人采集；
 *  - 补读 `k_number`、`reg_expiry_date_year`、`proprietary_name`、街道地址（`address_line_1`/`address_line_2`）与邮编，
 *    并输出 `Specification Developer`（品牌委托代工方）与 `initial_importer` 等企业角色属性；
 *  - 「注册/收录 ≠ FDA 核准」文案红线保持不变。
 */

const BASE_URL = process.env.OPENFDA_API_URL ?? 'https://api.fda.gov';
const API_KEY = process.env.OPENFDA_API_KEY; // 免费 key（可选）→ 提配额到 120k/天
const MAX_LIMIT = 1000; // 每调硬上限
const MAX_SKIP = 25_000; // skip 上限（超返 "Skip value must 25000 or less."）
const THROTTLE_MS = 300; // 自限（240/min ≈ 4/s，留余量）
const MAX_RETRIES = 2; // 429/5xx/网络抖动退避
const MAX_PAGES = 30; // 有界样本安全阀
export const OPENFDA_LICENSE = 'CC0-1.0';
export const OPENFDA_ATTRIBUTION = 'Source: openFDA (U.S. FDA), public domain (CC0 1.0)';
// 文案红线：注册≠核准。绿事实记录统一附此免责，绝不呈现为 FDA 认证/背书。
export const FDA_REGISTRATION_DISCLAIMER = '已在 FDA 注册/清关（自报事实，非 FDA 核准/认证/背书）';

/** device/classification `openfda` 谐调块（分类便利富集；缺块当 null）。 */
export interface OpenFdaDeviceFacts {
  deviceName?: string;
  deviceClass?: string; // "1"/"2"/"3"/"U"/"N"/"F"
  medicalSpecialtyDescription?: string;
  regulationNumber?: string;
}

/**
 * openFDA `registration.owner_operator.official_correspondent`（企业内部官方联络人）。
 * 实测对象仅含 first_name / middle_initial / last_name / phone_number / subaccount_company_name，
 * 不含职位字段（下游写联系人层时统一标 `'FDA Official Correspondent'`）。
 * 严禁将 `registration.us_agent` 混入本结构。
 */
export interface OpenFdaOfficialCorrespondent {
  firstName?: string;
  middleInitial?: string;
  lastName?: string;
  fullName: string;
  phoneNumber?: string;
  subaccountCompanyName?: string;
}

/** 归一化的医疗器械企业角色标签（用于识别 Specification Developer 品牌代工买家与美国首次进口商等）。 */
export type OpenFdaCompanyRole =
  | 'specification_developer'
  | 'initial_importer'
  | 'manufacturer'
  | 'contract_manufacturer'
  | 'contract_sterilizer'
  | 'repackager_relabeler'
  | 'exporter';

/** 一条 registrationlisting 记录 → 归一 establishment（含新增企业字段与内部官方联络人，严格排除 us_agent）。 */
export interface OpenFdaEstablishment {
  registrationNumber?: string; // FDA 分配（全局唯一）→ 身份主键
  feiNumber?: string;
  name: string;
  country?: string; // ISO alpha-2（registration.iso_country_code）
  city?: string;
  stateCode?: string;
  addressLine1?: string;
  addressLine2?: string;
  postalCode?: string; // registration.zip_code（美国）或 registration.postal_code（境外）
  statusCode?: string;
  /** 注册续费有效年份（registration.reg_expiry_date_year，如 "2026" / "2027"）。 */
  regExpiryDateYear?: string;
  /** 顶层 k_number（直连 510(k) 批件的硬关联键；空串视为缺失）。 */
  kNumber?: string;
  /** 商业品牌名列表（顶层 proprietary_name[]）。 */
  proprietaryNames?: string[];
  /** 贸易角色原文（顶层 establishment_type[]）。 */
  establishmentTypes: string[];
  /** 归一化后的企业角色（如 'specification_developer' / 'initial_importer' / 'manufacturer'）。 */
  companyRoles?: OpenFdaCompanyRole[];
  /** 是否为「Specification Developer」（自己不生产、委托外部 OEM 代工的品牌商）。 */
  isSpecificationDeveloper?: boolean;
  /** §8.1：美国进口商 = `registration.initial_importer_flag:'Y'`。 */
  initialImporter: boolean;
  /** 该 establishment 名下产品的 product code（去重）。 */
  productCodes: string[];
  /** 分类事实：优先取匹配 ICP 搜索码的产品（否则首个带谐调块的产品；缺块当 null）。 */
  deviceFacts?: OpenFdaDeviceFacts;
  /** 全部产品谐调块里的 device_name（去重）。 */
  deviceNames: string[];
  /** products[].owner_operator_number（非个人法人 id）。 */
  ownerOperatorNumbers: string[];
  /** 记录里最早的 product created_date（YYYY-MM-DD，若有）。 */
  createdDate?: string;
  /** 企业内部官方联络人（owner_operator.official_correspondent）；绝不含 us_agent。 */
  officialCorrespondent?: OpenFdaOfficialCorrespondent;
}

export interface RegistrationSearchParams {
  /** product code 集（3 字母码）；按产品发现时至少一个 —— 绝不裸拉全库。 */
  productCodes?: string[];
  /** 单条注册记录精确查询键（registration.registration_number）；与 `productCodes` 二选一。 */
  registrationNumber?: string;
  /** establishment 所在国 ISO-2（如 'CN'/'US'）；空则不加。 */
  isoCountry?: string;
  /** 只要美国进口商（initial_importer_flag:Y）。 */
  importerOnly?: boolean;
  /** 贸易角色过滤（establishment_type，可选）。 */
  establishmentTypes?: string[];
  limit?: number; // ≤1000
  maxRecords?: number; // 跨页累计上限（有界样本）
}

/** search 子句 AND 拼接（`field:value AND field:value`）。 */
export function buildRegistrationSearch(p: RegistrationSearchParams): string {
  const regNo = p.registrationNumber?.trim();
  if (!regNo && !p.productCodes?.length) {
    throw new Error('buildRegistrationSearch: productCodes or registrationNumber required (openFDA 发现必须带产品码或注册号，绝不裸拉全库)');
  }
  const clauses: string[] = [];
  if (regNo) {
    if (!/^\d{1,32}$/u.test(regNo)) {
      throw new Error('buildRegistrationSearch: invalid registrationNumber');
    }
    clauses.push(`registration.registration_number:${regNo}`);
  }
  if (p.productCodes?.length) clauses.push(orClause('products.product_code', p.productCodes));
  if (p.isoCountry) clauses.push(`registration.iso_country_code:${p.isoCountry.toUpperCase()}`);
  if (p.importerOnly) clauses.push('registration.initial_importer_flag:Y');
  if (p.establishmentTypes?.length) clauses.push(orClause('establishment_type', p.establishmentTypes));
  return clauses.join(' AND ');
}

/** 单值 `field:value`；多值 `(field:a OR field:b)`（openFDA 用 OR + 括号，带引号裹含空格值）。 */
function orClause(field: string, values: string[]): string {
  const parts = values.map((v) => `${field}:${/\s/.test(v) ? `"${v}"` : v}`);
  return parts.length === 1 ? parts[0] : `(${parts.join(' OR ')})`;
}

/** 从 `establishment_type[]` 与 `initial_importer_flag` 归纳结构化企业角色。 */
export function deriveOpenFdaCompanyRoles(
  establishmentTypes: readonly string[],
  initialImporter: boolean,
): OpenFdaCompanyRole[] {
  const roles = new Set<OpenFdaCompanyRole>();
  if (initialImporter) roles.add('initial_importer');
  for (const raw of establishmentTypes) {
    const t = raw.trim();
    if (!t) continue;
    if (/specification\s*developer|develop\s+specifications/iu.test(t)) {
      roles.add('specification_developer');
    }
    if (/initial\s*importer/iu.test(t)) {
      roles.add('initial_importer');
    }
    if (/contract\s+manufacturer/iu.test(t)) {
      roles.add('contract_manufacturer');
    } else if (/manufacture\s+medical\s+device/iu.test(t)) {
      roles.add('manufacturer');
    }
    if (/contract\s+sterilizer|sterilize\s+medical\s+device/iu.test(t)) {
      roles.add('contract_sterilizer');
    }
    if (/repackag|relabel/iu.test(t)) {
      roles.add('repackager_relabeler');
    }
    if (/export\s+device/iu.test(t)) {
      roles.add('exporter');
    }
  }
  return [...roles];
}

const LEGAL_SUFFIX_WORDS = new Set([
  'inc', 'incorporated', 'llc', 'ltd', 'limited', 'corp', 'corporation', 'co', 'company',
  'gmbh', 'mbh', 'ag', 'se', 'sa', 'sas', 'sarl', 'bv', 'nv', 'srl', 'spa', 'kg', 'ohg',
  'lp', 'llp', 'plc', 'pty', 'pvt', 'the', 'of', 'and',
]);

function normalizeOrgTokens(raw: string): string[] {
  return raw
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(/\s+/u)
    .filter((token) => token.length > 0 && !LEGAL_SUFFIX_WORDS.has(token));
}

/**
 * 判断 `official_correspondent.subaccount_company_name` 是否与注册主体（或母公司名）一致。
 * 若 subaccount 非空且与主体名无实质词项重叠（典型为第三方法规代办/咨询机构），则按第三方代理排除（S5）。
 */
export function subaccountMatchesEstablishment(
  subaccountCompanyName: string | undefined,
  establishmentName: string,
  ownerOperatorFirmName?: string,
): boolean {
  const sub = subaccountCompanyName?.trim();
  if (!sub) return true;
  const subTokens = normalizeOrgTokens(sub);
  if (!subTokens.length) return true;
  const candidates = [establishmentName, ownerOperatorFirmName].filter(isNonEmpty);
  for (const candidate of candidates) {
    const targetTokens = normalizeOrgTokens(candidate);
    if (!targetTokens.length) continue;
    const subJoined = subTokens.join(' ');
    const targetJoined = targetTokens.join(' ');
    if (subJoined === targetJoined) return true;
    if (subJoined.length >= 4 && targetJoined.includes(subJoined)) return true;
    if (targetJoined.length >= 4 && subJoined.includes(targetJoined)) return true;
    const targetSet = new Set(targetTokens);
    const shared = subTokens.filter((t) => targetSet.has(t));
    if (shared.length > 0 && (subTokens[0] === targetTokens[0] || shared.length / Math.min(subTokens.length, targetTokens.length) >= 0.5)) {
      return true;
    }
  }
  return false;
}

function extractOfficialCorrespondent(
  reg: Record<string, unknown>,
  establishmentName: string,
): OpenFdaOfficialCorrespondent | undefined {
  // 严格只读 registration.owner_operator.official_correspondent，绝不读取 registration.us_agent。
  const ownerOp = asObject(reg['owner_operator']);
  const ownerOpFirmName = nonEmptyStr(ownerOp['firm_name']);
  const corr = asObject(ownerOp['official_correspondent']);
  if (!Object.keys(corr).length) return undefined;

  const firstName = nonEmptyStr(corr['first_name']);
  const middleInitial = nonEmptyStr(corr['middle_initial']);
  const lastName = nonEmptyStr(corr['last_name']);
  const fullName = [firstName, middleInitial, lastName].filter(isNonEmpty).join(' ').replace(/\s+/gu, ' ').trim();
  if (!fullName) return undefined;

  const subaccountCompanyName = nonEmptyStr(corr['subaccount_company_name']);
  if (!subaccountMatchesEstablishment(subaccountCompanyName, establishmentName, ownerOpFirmName)) {
    return undefined;
  }

  const phoneNumber = nonEmptyStr(corr['phone_number']);
  return {
    ...(firstName ? { firstName } : {}),
    ...(middleInitial ? { middleInitial } : {}),
    ...(lastName ? { lastName } : {}),
    fullName,
    ...(phoneNumber ? { phoneNumber } : {}),
    ...(subaccountCompanyName ? { subaccountCompanyName } : {}),
  };
}

/**
 * 一条原始 registrationlisting 记录 → 归一 establishment。
 * 读取企业属性（含 k_number / reg_expiry_date_year / proprietary_name / 街道邮编 / 角色）
 * 及企业内部官方联络人 `owner_operator.official_correspondent`；
 * **绝不读取 `registration.us_agent`**（第三方挂靠代理）。
 */
export function mapRegistration(
  raw: Record<string, unknown>,
  preferProductCodes?: string[],
): OpenFdaEstablishment | null {
  const reg = asObject(raw['registration']);
  const name = str(reg['name'])?.trim();
  if (!name) return null;

  const products = asArray(raw['products']).map(asObject);
  const productCodes = dedupe(products.map((p) => str(p['product_code'])).filter(isNonEmpty));
  const createdDates = products
    .map((p) => str(p['created_date']))
    .filter(isNonEmpty)
    .sort();
  const deviceFacts = pickDeviceFacts(products, preferProductCodes);
  const deviceNames = dedupe(products.map((p) => first(asObject(p['openfda'])['device_name'])).filter(isNonEmpty));
  const ownerOperatorNumbers = dedupe(products.map((p) => str(p['owner_operator_number'])).filter(isNonEmpty));

  const establishmentTypes = dedupe(asArray(raw['establishment_type']).map((v) => String(v ?? '').trim()).filter(isNonEmpty));
  const initialImporter = str(reg['initial_importer_flag'])?.trim().toUpperCase() === 'Y';
  const companyRoles = deriveOpenFdaCompanyRoles(establishmentTypes, initialImporter);
  const isSpecificationDeveloper = companyRoles.includes('specification_developer');

  const kNumber = nonEmptyStr(raw['k_number']);
  const proprietaryNames = dedupe(
    asArray(raw['proprietary_name']).map((v) => String(v ?? '').trim()).filter(isNonEmpty),
  );
  const regExpiryDateYear = nonEmptyStr(reg['reg_expiry_date_year']);
  const addressLine1 = nonEmptyStr(reg['address_line_1']);
  const addressLine2 = nonEmptyStr(reg['address_line_2']);
  const postalCode = nonEmptyStr(reg['zip_code']) ?? nonEmptyStr(reg['postal_code']);
  const officialCorrespondent = extractOfficialCorrespondent(reg, name);

  return {
    registrationNumber: nonEmptyStr(reg['registration_number']),
    feiNumber: nonEmptyStr(reg['fei_number']),
    name,
    country: nonEmptyStr(reg['iso_country_code'])?.toUpperCase(),
    city: nonEmptyStr(reg['city']),
    stateCode: nonEmptyStr(reg['state_code']),
    ...(addressLine1 ? { addressLine1 } : {}),
    ...(addressLine2 ? { addressLine2 } : {}),
    ...(postalCode ? { postalCode } : {}),
    statusCode: nonEmptyStr(reg['status_code']),
    ...(regExpiryDateYear ? { regExpiryDateYear } : {}),
    ...(kNumber ? { kNumber } : {}),
    ...(proprietaryNames.length ? { proprietaryNames } : {}),
    establishmentTypes,
    ...(companyRoles.length ? { companyRoles } : {}),
    ...(isSpecificationDeveloper ? { isSpecificationDeveloper: true } : {}),
    initialImporter,
    productCodes,
    deviceFacts,
    deviceNames,
    ownerOperatorNumbers,
    createdDate: createdDates[0],
    ...(officialCorrespondent ? { officialCorrespondent } : {}),
  };
}

/** 从产品数组挑分类事实：优先匹配 preferProductCodes 的产品谐调块，否则首个带谐调块的产品；皆无 → undefined。 */
function pickDeviceFacts(
  products: Record<string, unknown>[],
  preferProductCodes?: string[],
): OpenFdaDeviceFacts | undefined {
  const prefer = new Set((preferProductCodes ?? []).map((c) => c.toUpperCase()));
  const withBlock = products.filter((p) => Object.keys(asObject(p['openfda'])).length > 0);
  const matched = prefer.size
    ? withBlock.find((p) => prefer.has(str(p['product_code'])?.toUpperCase() ?? ''))
    : undefined;
  const chosen = matched ?? withBlock[0];
  return chosen ? unpackDeviceFacts(asObject(chosen['openfda'])) : undefined;
}

function unpackDeviceFacts(openfda: Record<string, unknown>): OpenFdaDeviceFacts | undefined {
  const facts: OpenFdaDeviceFacts = {
    deviceName: first(openfda['device_name']),
    deviceClass: first(openfda['device_class']),
    medicalSpecialtyDescription: first(openfda['medical_specialty_description']),
    regulationNumber: first(openfda['regulation_number']),
  };
  return Object.values(facts).some((v) => v != null) ? facts : undefined;
}

/** 拉器械注册（有界样本分页）。网络/错误向上抛，由 provider fail-safe。0 命中返 []（判 error.NOT_FOUND）。 */
export async function searchRegistrations(
  params: RegistrationSearchParams,
  beforeRequest?: () => Promise<void>,
): Promise<OpenFdaEstablishment[]> {
  const search = buildRegistrationSearch(params);
  const limit = Math.min(params.limit ?? 100, MAX_LIMIT);
  const maxRecords = params.maxRecords ?? limit;
  const out: OpenFdaEstablishment[] = [];
  for (let page = 0; page < MAX_PAGES && out.length < maxRecords; page++) {
    const skip = page * limit;
    if (skip > MAX_SKIP) break;
    const json = await openFdaGet('/device/registrationlisting.json', { search, limit, skip }, 30_000, beforeRequest);
    const results = openFdaRows(json);
    for (const r of results) {
      const est = mapRegistration(r as Record<string, unknown>, params.productCodes);
      if (est) out.push(est);
      if (out.length >= maxRecords) break;
    }
    if (results.length < limit) break;
    await sleep(THROTTLE_MS);
  }
  return out;
}

/** `count=<field>.exact` 服务端聚合（sizing / top 公司）——秒出 term+计数，不拉全量。 */
export async function countField(
  endpoint: string,
  field: string,
  search?: string,
): Promise<{ term: string; count: number }[]> {
  const json = await openFdaGet(endpoint, {
    count: `${field}.exact`,
    ...(search ? { search } : {}),
  });
  return openFdaRows(json)
    .map((r) => ({ term: String(r.term ?? ''), count: Number(r.count ?? 0) }))
    .filter((r) => r.term);
}

// ═══════════════ 510(k) 清关（device/510k）—— 具名申请人 + decision_date + 自申报联系人 ═══════════════

/**
 * FDA 日期归一到 ISO 日期 'YYYY-MM-DD'。
 */
export function fdaDateToIso(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  let iso: string | undefined;
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) iso = s;
  else if (/^\d{8}$/.test(s)) iso = `${s.slice(0, 4)}-${s.slice(4, 6)}-${s.slice(6, 8)}`;
  else if (s.includes('T')) {
    const d = s.slice(0, 10);
    iso = /^\d{4}-\d{2}-\d{2}$/.test(d) ? d : undefined;
  }
  if (!iso) return undefined;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

const CLEARED_DECISION_CODES: ReadonlySet<string> = new Set(['SN', 'ST', 'PT', 'SI', 'DENG']);

/** decision_code 是否代表正向清关/授权。空/未知 → false（不投影）。 */
export function isClearedDecision(decisionCode?: string): boolean {
  if (!decisionCode) return false;
  const c = decisionCode.trim().toUpperCase();
  if (c.startsWith('SE')) return true;
  return CLEARED_DECISION_CODES.has(c);
}

/** 一条 510(k) 清关记录（纯绿公司事实；不采集 510(k) contact，因为 third_party_flag 仅代表第三方审评而非是否由顾问代办）。 */
export interface Fda510kClearance {
  kNumber?: string;
  applicant: string;
  country?: string;
  productCode?: string;
  decisionDateIso?: string;
  decisionCode?: string;
  deviceName?: string;
  deviceFacts?: OpenFdaDeviceFacts;
}

export interface Build510kParams {
  productCodes: string[];
  countries?: string[];
  decisionDateFrom?: string;
  decisionDateTo?: string;
}

export function build510kSearch(p: Build510kParams): string {
  if (!p.productCodes.length) {
    throw new Error('build510kSearch: productCodes required (openFDA 510k 发现必须带产品码，绝不裸拉全库)');
  }
  const clauses: string[] = [orClause('product_code', p.productCodes)];
  const countries = (p.countries ?? []).map((c) => c.toUpperCase()).filter(Boolean);
  if (countries.length) clauses.push(orClause('country_code', countries));
  if (p.decisionDateFrom && p.decisionDateTo)
    clauses.push(`decision_date:[${p.decisionDateFrom} TO ${p.decisionDateTo}]`);
  return clauses.join(' AND ');
}

/**
 * 一条原始 510(k) 记录 → 归一 Fda510kClearance。
 * 经 FDA 官方字典核验：`third_party_flag` 仅表示是否经 Accredited Persons 第三方审评，
 * 无法区分 `contact` 是否为外部法规咨询顾问，因此本函数不读取 `contact`。
 */
export function map510k(raw: Record<string, unknown>): Fda510kClearance | null {
  const applicant = str(raw['applicant'])?.trim();
  if (!applicant) return null;
  const openfda = asObject(raw['openfda']);

  return {
    kNumber: nonEmptyStr(raw['k_number']),
    applicant,
    country: nonEmptyStr(raw['country_code'])?.toUpperCase(),
    productCode: nonEmptyStr(raw['product_code']),
    decisionDateIso: fdaDateToIso(str(raw['decision_date'])),
    decisionCode: nonEmptyStr(raw['decision_code']),
    deviceName: nonEmptyStr(raw['device_name']),
    deviceFacts: Object.keys(openfda).length ? unpackDeviceFacts(openfda) : undefined,
  };
}

export interface Search510kParams {
  productCodes: string[];
  countries?: string[];
  sinceDays?: number;
  limit?: number;
  maxRecords?: number;
  clearedOnly?: boolean;
  now?: number;
}

export async function search510kClearances(
  params: Search510kParams,
  beforeRequest?: () => Promise<void>,
): Promise<Fda510kClearance[]> {
  const now = params.now ?? Date.now();
  const search = build510kSearch({
    productCodes: params.productCodes,
    countries: params.countries,
    decisionDateFrom: isoDate(now - (params.sinceDays ?? 365) * 86_400_000),
    decisionDateTo: isoDate(now),
  });
  const limit = Math.min(params.limit ?? 100, MAX_LIMIT);
  const maxRecords = params.maxRecords ?? limit;
  const clearedOnly = params.clearedOnly !== false;
  const out: Fda510kClearance[] = [];
  for (let page = 0; page < MAX_PAGES && out.length < maxRecords; page++) {
    const skip = page * limit;
    if (skip > MAX_SKIP) break;
    const json = await openFdaGet('/device/510k.json', { search, limit, skip }, 30_000, beforeRequest);
    const results = openFdaRows(json);
    for (const r of results) {
      const c = map510k(r as Record<string, unknown>);
      if (!c || !c.decisionDateIso) continue;
      if (clearedOnly && !isClearedDecision(c.decisionCode)) continue;
      out.push(c);
      if (out.length >= maxRecords) break;
    }
    if (results.length < limit) break;
    await sleep(THROTTLE_MS);
  }
  return out;
}

function isoDate(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

interface OpenFdaResponse {
  meta?: { results?: { total?: number } };
  results?: unknown[];
  error?: { code?: string; message?: string };
}

/** Only an explicit absence or a well-formed empty page means no matches. */
function openFdaRows(json: OpenFdaResponse): Record<string, unknown>[] {
  if (json?.error?.code === 'NOT_FOUND') return [];
  if (json?.error) throw new Error('OPENFDA_PROVIDER_ERROR');
  if (!Array.isArray(json?.results) || json.results.some(
    row => !row || typeof row !== 'object' || Array.isArray(row),
  )) throw new Error('OPENFDA_RESPONSE_INVALID');
  return json.results as Record<string, unknown>[];
}

async function openFdaGet(
  path: string,
  params: Record<string, string | number>,
  timeoutMs = 30_000,
  beforeRequest?: () => Promise<void>,
): Promise<OpenFdaResponse> {
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  if (API_KEY) url.searchParams.set('api_key', API_KEY);

  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await beforeRequest?.();
    try {
      const res = await fetch(url, {
        headers: { Accept: 'application/json' },
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }
      if (!res.ok && res.status !== 404) throw new Error(`openfda ${res.status}`);
      return (await res.json()) as OpenFdaResponse;
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES) throw err;
      await sleep(backoff(attempt));
    }
  }
  throw lastErr;
}

// ── 值解包工具（缺键当 null；openFDA 字段多为标量或数组）──────────────────────
function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function asArray(v: unknown): unknown[] {
  return Array.isArray(v) ? v : [];
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}
function nonEmptyStr(v: unknown): string | undefined {
  const s = str(v)?.trim();
  return s || undefined;
}
function first(v: unknown): string | undefined {
  if (Array.isArray(v)) return v.map(str).find(isNonEmpty);
  return str(v);
}
function isNonEmpty(v: string | undefined): v is string {
  return !!v && v.length > 0;
}
function dedupe(arr: string[]): string[] {
  return [...new Set(arr)];
}
function backoff(attempt: number): number {
  return 1000 * 2 ** attempt;
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
