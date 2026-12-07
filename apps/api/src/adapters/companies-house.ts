import { setTimeout as delay } from 'node:timers/promises';
import countries from 'world-countries';
/**
 * UK Companies House（`api.company-information.service.gov.uk`）—— 英国官方公司注册处 REST 客户端。
 * 待办 3 第一个身份源：active director（具名经济买家 + 稳定 officer_id）→ Tier 0 externalId 精确并。
 *
 * 契约（2026-07-11 实测通）：
 *  - 鉴权 **Basic**：API key 作 username、**空 password** → `Authorization: Basic base64(key + ":")`。
 *  - `GET /search/companies?q=<名>&items_per_page=N` → `items[{company_number, title, company_status}]`。
 *  - `GET /company/{number}/officers?items_per_page=N` → `{items[{name:"SURNAME, Given",
 *    officer_role:"director|secretary|…", resigned_on, links.officer.appointments:"/officers/{ID}/appointments"}]}`。
 *  - 限流 600 req/5min → 429 退避。
 *
 * 合规（本文件 §6 / trade-fair-intelligence.md §0）：
 *  - 董事 = 🔴 具名个人（GDPR）。本客户端**数据最小化**：只映射 `name / officer_role / resigned_on / officer_id`，
 *    **绝不提取** date_of_birth / nationality / occupation / 住址（源头剥离，非下游过滤）。
 *  - CH 免费数据 = OGL v3.0（Crown copyright），可商用但**署名是 license 义务**（见 COMPANIES_HOUSE_ATTRIBUTION）。
 */

import { normalizeCountryValue } from '../discovery/company-normalization';
import {
  isSafeBusinessText,
  isSafeIsoDate,
  isSafePostalCode,
  normalizeSingleLineText,
} from '../discovery/raw-source-field-contract';
import { requestDiscoverySourceJson, type DiscoverySourceDispatch } from './discovery-v3-source-http';

const OFFICIAL_BASE_URL = 'https://api.company-information.service.gov.uk';
const BASE_URL = process.env.CH_API_URL ?? OFFICIAL_BASE_URL;
const THROTTLE_MS = 500; // 自限（600 req/5min ≈ 2/s，留余量）
const MAX_RETRIES = 2; // 429/5xx/网络抖动退避
const DEFAULT_SEARCH_LIMIT = 5;
const DEFAULT_OFFICER_LIMIT = 50;
export const CH_COMPANY_SEARCH_NATIVE_TIMEOUT_MS = 20_000;
export const CH_COMPANY_SEARCH_URL = OFFICIAL_BASE_URL + '/search/companies';

// OGL v3.0：公共部门信息，可商用、**署名是 license 义务**（展示/证据须附）。
export const COMPANIES_HOUSE_LICENSE = 'OGL-UK-3.0';
export const COMPANIES_HOUSE_ATTRIBUTION =
  'Contains public sector information licensed under the Open Government Licence v3.0 (© Crown copyright, Companies House).';

/** CH 公司搜索命中（🟢 公司事实，最小画像）。 */
export interface ChCompanyHit {
  companyNumber: string;
  title: string;
  /** active / dissolved / liquidation / …（只有 active 才对齐取董事）。 */
  companyStatus: string;
}

/**
 * CH 董事/高管（🔴 具名个人）。
 * 按 2026-12-07 负责人口径：收录 name / officer_role / occupation / appointed_on / resigned_on / officer_id，
 * **继续严格排除** date_of_birth / nationality / country_of_residence / address（`mapOfficer` 从不映射）。
 */
export interface ChOfficer {
  /** CH 原始格式 "SURNAME, Given Middle"（显示归一在 provider 层做）。 */
  name: string;
  /** director / secretary / …（active director 才产联系人）。 */
  officerRole: string;
  /** 职务/职业（如 "Managing Director" / "Sales Director" / "Engineer"），去联系方式与密钥、限长 120 字符。 */
  occupation?: string;
  /** 任职日期（YYYY-MM-DD）。 */
  appointedOn?: string;
  /** 卸任日（非空 = 已卸任，过滤掉）。 */
  resignedOn?: string;
  /** 稳定 officer id（Tier 0 externalId 精确键）——从 links.officer.appointments 抽；缺则无。 */
  officerId?: string;
}

/** 注入点（测试用假 fetch/key；生产走全局 fetch + env key）。 */
export interface CompaniesHouseDeps {
  fetchImpl?: typeof fetch;
  apiKey?: string;
  beforeRequest?: () => Promise<void>;
  signal?: AbortSignal;
  boundedRegistryDiscovery?: boolean;
}

/** 从 `/officers/{OFFICER_ID}/appointments` 抽 officer id（纯函数）。缺/畸形 → undefined。 */
export function extractOfficerId(appointmentsLink?: string): string | undefined {
  if (!appointmentsLink) return undefined;
  const m = appointmentsLink.match(/\/officers\/([^/]+)\/appointments/);
  return m ? m[1] : undefined;
}

/** 一条原始 search 命中 → ChCompanyHit（🟢 公司事实）。缺 company_number/title → null（主键缺失，不臆造）。 */
export function mapCompanyHit(raw: Record<string, unknown>): ChCompanyHit | null {
  const companyNumber = str(raw['company_number'])?.trim();
  const title = str(raw['title'])?.trim();
  if (!companyNumber || !title) return null;
  return { companyNumber, title, companyStatus: str(raw['company_status'])?.trim().toLowerCase() ?? 'unknown',
  };
}

const IGNORED_OCCUPATION_RE = /^(?:none|n\/?a|not\s+applicable|unknown|[-–—.\s]+)$/iu;

function cleanOfficerOccupation(raw: unknown): string | undefined {
  const cleaned = normalizeSingleLineText(raw);
  if (!cleaned || IGNORED_OCCUPATION_RE.test(cleaned)) return undefined;
  return isSafeBusinessText(cleaned, 120, 360) ? cleaned : undefined;
}

/**
 * 一条原始 officer 记录 → ChOfficer（🔴 具名个人）。
 * 读取 name / officer_role / occupation / appointed_on / resigned_on / officer_id；
 * **继续严格排除** date_of_birth / nationality / country_of_residence / address（源头剥离）。
 * 缺 name/role → null（不臆造）。
 */
export function mapOfficer(raw: Record<string, unknown>): ChOfficer | null {
  const name = str(raw['name'])?.trim();
  const officerRole = str(raw['officer_role'])?.trim().toLowerCase();
  if (!name || !officerRole) return null;
  const links = asObject(raw['links']);
  const officer = asObject(links['officer']);
  const occupation = cleanOfficerOccupation(raw['occupation']);
  const rawAppointedOn = str(raw['appointed_on'])?.trim();
  const appointedOn = rawAppointedOn && isSafeIsoDate(rawAppointedOn) ? rawAppointedOn : undefined;
  return {
    name,
    officerRole,
    ...(occupation ? { occupation } : {}),
    ...(appointedOn ? { appointedOn } : {}),
    resignedOn: str(raw['resigned_on'])?.trim() || undefined,
    officerId: extractOfficerId(str(officer['appointments'])),
  };
}

/** 搜索公司（按名）。网络/鉴权失败向上抛，由 provider fail-safe。无 key → 抛（provider 捕获返空）。 */
export async function searchCompanies(
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT,
  deps?: CompaniesHouseDeps,
): Promise<ChCompanyHit[]> {
  const q = query.trim();
  if (!q) return [];
  const json = await chGet('/search/companies', { q, items_per_page: limit }, deps,
    CH_COMPANY_SEARCH_NATIVE_TIMEOUT_MS, deps?.boundedRegistryDiscovery ? 0 : MAX_RETRIES);
  return mapCompanyItems(json);
}

/** Native discovery can request company search only, never the officers endpoint. */
export async function searchCompaniesNative(
  query: string,
  limit: number = DEFAULT_SEARCH_LIMIT,
  dispatch: DiscoverySourceDispatch,
): Promise<ChCompanyHit[]> {
  if (BASE_URL !== OFFICIAL_BASE_URL) throw new Error('CH_NATIVE_ENDPOINT_NOT_REGISTERED');
  const q = query.trim();
  if (!q || q.length > 500 || !Number.isSafeInteger(limit) || limit < 1 || limit > DEFAULT_SEARCH_LIMIT) {
    throw new Error('CH_NATIVE_QUERY_INVALID');
  }
  const apiKey = process.env.COMPANIES_HOUSE_API_KEY;
  if (!apiKey) throw new Error('COMPANIES_HOUSE_API_KEY not configured');
  const url = new URL('/search/companies', OFFICIAL_BASE_URL);
  url.searchParams.set('q', q);
  url.searchParams.set('items_per_page', String(limit));
  const json = await requestDiscoverySourceJson<ChResponse>(url, {
    source: 'CH', timeoutMs: CH_COMPANY_SEARCH_NATIVE_TIMEOUT_MS,
    headers: { Authorization: companiesHouseAuthHeader(apiKey), Accept: 'application/json' },
    notFound: { items: [] },
  }, dispatch);
  if (!Array.isArray(json.items) || json.items.length > limit) throw new Error('CH_NATIVE_RESPONSE_INVALID');
  return mapCompanyItems(json);
}

function mapCompanyItems(json: ChResponse): ChCompanyHit[] {
  const items = Array.isArray(json.items) ? json.items : [];
  return items.map((it) => mapCompanyHit(it as Record<string, unknown>)).filter((c): c is ChCompanyHit => c !== null);
}

/** 取某公司高管列表（数据最小化映射）。网络/鉴权失败向上抛，由 provider fail-safe。 */
export async function listOfficers(
  companyNumber: string,
  limit: number = DEFAULT_OFFICER_LIMIT,
  deps?: CompaniesHouseDeps,
): Promise<ChOfficer[]> {
  const num = companyNumber.trim();
  if (!num) return [];
  const json = await chGet(`/company/${encodeURIComponent(num)}/officers`, { items_per_page: limit }, deps);
  const items = Array.isArray(json.items) ? json.items : [];
  return items.map((it) => mapOfficer(it as Record<string, unknown>)).filter((o): o is ChOfficer => o !== null);
}

export interface ChCompanyProfile extends ChCompanyHit {
  sicCodes: string[];
  previousNames: string[];
  incorporationDate?: string;
  lastAccountsType?: string;
  accountsNextDue?: string;
  accountsOverdue: boolean;
  registeredAddress?: string;
  registeredAddressLine1?: string;
  registeredAddressLine2?: string;
  registeredPostalCode?: string;
  registeredCity?: string;
}

export function isCompaniesHouseCompanyNumber(value: string): boolean {
  return /^(?:[A-Z]{2}\d{6}|\d{8})$/u.test(value);
}

export interface ChCorporateController {
  name: string;
  registrationNumber?: string;
}

export interface ChPscSummary {
  corporateControllers: ChCorporateController[];
  foreignSignificantControl?: true;
}

const UK_JURISDICTION =
  /^(?:united kingdom(?: of great britain and northern ireland)?|u\.?k\.?|(?:great )?britain|england(?: (?:and|&) wales)?|scotland|northern ireland|wales)$/iu;
const FOREIGN_COUNTRIES = new Set(countries.filter(c => c.cca2 !== 'GB')
  .flatMap(c => [c.cca2, c.cca3, c.name.common, c.name.official, ...(c.altSpellings ?? [])])
  .map(value => value.normalize('NFKC').trim().toLowerCase()));
const FOREIGN_NATIONALITIES = new Set(countries.filter(c => c.cca2 !== 'GB')
  .flatMap(c => Object.values(c.demonyms?.eng ?? {})).map(value => value.toLowerCase()));
const SHARES_OR_VOTES = /^(?:ownership-of-shares|voting-rights)-(25-to-50|50-to-75|75-to-100)-percent$/u;

function pscJurisdiction(raw: unknown): 'uk' | 'foreign' | undefined {
  const label = str(raw)?.normalize('NFKC').trim();
  if (!label) return undefined;
  const iso = normalizeCountryValue(label);
  if (iso === 'GB' || UK_JURISDICTION.test(label)) return 'uk';
  return iso || FOREIGN_COUNTRIES.has(label.toLowerCase()) ? 'foreign' : undefined;
}

/** Summarize one bounded PSC response. Individual records and personal fields stay in this adapter. */
export async function readSignificantControl(number: string, deps?: CompaniesHouseDeps): Promise<ChPscSummary | undefined> {
  if (!isCompaniesHouseCompanyNumber(number)) return undefined;
  const response = await chGet('/company/' + number + '/persons-with-significant-control',
    { items_per_page: 25, start_index: 0 }, deps, 3_000, 0);
  if (!Array.isArray(response.items)) return response.total_results === 0 ? { corporateControllers: [] } : undefined;
  const summary: ChPscSummary = { corporateControllers: [] };
  for (const item of response.items.slice(0, 25)) {
    const psc = asObject(item);
    if (psc.ceased_on || psc.ceased === true || !Array.isArray(psc.natures_of_control)) continue;
    const bands = psc.natures_of_control.flatMap(control =>
      typeof control === 'string' ? SHARES_OR_VOTES.exec(control)?.slice(1) ?? [] : []);
    if (!bands.length) continue;
    const foreignResidence = pscJurisdiction(psc.country_of_residence) === 'foreign';
    if (psc.kind === 'individual-person-with-significant-control') {
      const nationality = str(psc.nationality)?.trim().toLowerCase() ?? '';
      if (foreignResidence || FOREIGN_NATIONALITIES.has(nationality) ||
          nationality.split(/[,;/]|\s+(?:and|&)\s+/u).some(value => FOREIGN_NATIONALITIES.has(value.trim()))) {
        summary.foreignSignificantControl = true;
      }
      continue;
    }
    const corporate = psc.kind === 'corporate-entity-person-with-significant-control';
    if (!corporate && psc.kind !== 'legal-person-person-with-significant-control') continue;
    const id = asObject(psc.identification);
    const registrationJurisdictions = [pscJurisdiction(id.country_registered), pscJurisdiction(id.place_registered)];
    const foreignRegistration = registrationJurisdictions.includes('foreign');
    if (foreignResidence || foreignRegistration) {
      summary.foreignSignificantControl = true;
    }
    if (!corporate || !bands.some(band => band !== '25-to-50')) continue;
    const name = str(psc.name)?.trim();
    if (!name || name.length > 160) continue;
    const registrationNumber = str(id.registration_number)?.trim().toUpperCase();
    summary.corporateControllers.push({ name,
      ...(!foreignRegistration && registrationJurisdictions.includes('uk') && registrationNumber &&
          isCompaniesHouseCompanyNumber(registrationNumber)
        ? { registrationNumber } : {}) });
  }
  return summary;
}

function mapRegisteredOfficeAddress(raw: unknown): {
  registeredAddress?: string;
  registeredAddressLine1?: string;
  registeredAddressLine2?: string;
  registeredPostalCode?: string;
  registeredCity?: string;
} {
  const addr = asObject(raw);
  const premises = normalizeSingleLineText(addr.premises);
  const line1Raw = normalizeSingleLineText(addr.address_line_1);
  const combinedLine1 =
    premises && line1Raw && !line1Raw.toLowerCase().startsWith(premises.toLowerCase())
      ? `${premises}, ${line1Raw}`
      : (line1Raw ?? premises);
  const registeredAddressLine1 =
    combinedLine1 && isSafeBusinessText(combinedLine1, 200, 600) ? combinedLine1 : undefined;
  const line2Raw = normalizeSingleLineText(addr.address_line_2);
  const registeredAddressLine2 =
    line2Raw && isSafeBusinessText(line2Raw, 200, 600) ? line2Raw : undefined;
  const localityRaw = normalizeSingleLineText(addr.locality);
  const registeredCity =
    localityRaw && isSafeBusinessText(localityRaw, 120, 360) ? localityRaw : undefined;
  const regionRaw = normalizeSingleLineText(addr.region);
  const postalRaw = normalizeSingleLineText(addr.postal_code);
  const registeredPostalCode =
    postalRaw && isSafePostalCode(postalRaw) ? postalRaw : undefined;
  const countryRaw = normalizeSingleLineText(addr.country);
  const formattedParts = [
    registeredAddressLine1,
    registeredAddressLine2,
    registeredCity,
    regionRaw && isSafeBusinessText(regionRaw, 120, 360) ? regionRaw : undefined,
    registeredPostalCode,
    countryRaw && isSafeBusinessText(countryRaw, 120, 360) ? countryRaw : undefined,
  ].filter((part): part is string => Boolean(part));
  const formattedCandidate = normalizeSingleLineText(formattedParts.join(', '));
  const registeredAddress =
    formattedCandidate && isSafeBusinessText(formattedCandidate, 300, 900)
      ? formattedCandidate
      : undefined;
  return {
    ...(registeredAddress ? { registeredAddress } : {}),
    ...(registeredAddressLine1 ? { registeredAddressLine1 } : {}),
    ...(registeredAddressLine2 ? { registeredAddressLine2 } : {}),
    ...(registeredPostalCode ? { registeredPostalCode } : {}),
    ...(registeredCity ? { registeredCity } : {}),
  };
}

export function mapCompanyProfile(
  raw: Record<string, unknown>,
  number: string,
  boundedRegistryDiscovery?: boolean,
): ChCompanyProfile | null {
  const hit = mapCompanyHit({ ...raw, title: raw.company_name });
  if (!hit || hit.companyNumber !== number) return null;
  const accounts = asObject(raw.accounts);
  const last = asObject(accounts.last_accounts);
  const date = (v: unknown) => typeof v === 'string' && isSafeIsoDate(v) ? v : undefined;
  const sicCodes = Array.isArray(raw.sic_codes) ? raw.sic_codes.filter((v): v is string =>
    typeof v === 'string' && /^\d{5}$/u.test(v)).slice(0, 5) : [];
  // A partial/malformed list cannot support excluding a candidate.
  const completeSic = Array.isArray(raw.sic_codes) && raw.sic_codes.length === sicCodes.length;
  const addressFields = mapRegisteredOfficeAddress(raw.registered_office_address);
  return {
    ...hit,
    sicCodes: boundedRegistryDiscovery && !completeSic ? [] : sicCodes,
    previousNames: Array.isArray(raw.previous_company_names)
      ? raw.previous_company_names.flatMap((n) => {
          const cleaned = normalizeSingleLineText(asObject(n).name);
          return cleaned && isSafeBusinessText(cleaned, 160, 480) ? [cleaned] : [];
        }).slice(0, 10)
      : [],
    incorporationDate: date(raw.date_of_creation),
    accountsNextDue: date(accounts.next_due),
    lastAccountsType: typeof last.type === 'string' && /^[a-z][a-z-]{0,48}$/u.test(last.type) ? last.type : undefined,
    accountsOverdue: accounts.overdue === true || asObject(accounts.next_accounts).overdue === true,
    ...addressFields,
  };
}

export async function getCompanyProfile(number: string, deps?: CompaniesHouseDeps): Promise<ChCompanyProfile | null> {
  if (!isCompaniesHouseCompanyNumber(number)) return null;
  const raw = asObject(await chGet('/company/' + number, {}, deps, 6_000, 0));
  return mapCompanyProfile(raw, number, deps?.boundedRegistryDiscovery);
}

interface ChResponse {
  items?: unknown[];
  total_results?: number;
}

class CompaniesHouseRegistryRequestFailed extends Error {}

function companiesHouseAuthHeader(apiKey: string): string {
  // Companies House uses the key as user name and an empty password.
  return `Basic ${Buffer.from(`${apiKey}:`).toString('base64')}`;
}

/** 带退避的 GET（Basic auth；429/5xx 退避）。无 key → 抛可捕获错（provider fail-safe 返空）。 */
async function chGet(
  path: string,
  params: Record<string, string | number>,
  deps?: CompaniesHouseDeps,
  timeoutMs = 20_000,
  retries = MAX_RETRIES,
): Promise<ChResponse> {
  const apiKey = deps?.apiKey ?? process.env.COMPANIES_HOUSE_API_KEY;
  if (!apiKey) throw new Error('COMPANIES_HOUSE_API_KEY not configured');
  const fetchImpl = deps?.fetchImpl ?? fetch;
  const beforeRequest = deps?.beforeRequest;
  const url = new URL(path, BASE_URL);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
  const auth = companiesHouseAuthHeader(apiKey);

  let lastErr: unknown;
  for (let attempt = 0; attempt <= retries; attempt++) {
    deps?.signal?.throwIfAborted();
    await beforeRequest?.();
    try {
      const res = await fetchImpl(url, {
        headers: { Authorization: auth, Accept: 'application/json' },
        signal: deps?.signal ? AbortSignal.any([deps.signal, AbortSignal.timeout(timeoutMs)]) : AbortSignal.timeout(timeoutMs),
      });
      if ((res.status === 429 || res.status >= 500) && attempt < retries) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await delay(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt), undefined, { signal: deps?.signal });
        continue;
      }
      if (res.status === 404) return {}; // 无此公司/无高管 → 空（不抛）
      if (!res.ok && deps?.boundedRegistryDiscovery) {
        void res.body?.cancel().catch(() => undefined);
        throw new CompaniesHouseRegistryRequestFailed(`CH_REGISTRY_HTTP_${res.status}`);
      }
      if (!res.ok) throw new Error(`companies-house ${res.status}: ${(await res.text()).slice(0, 200)}`);
      return (await res.json()) as ChResponse;
    } catch (err) {
      lastErr = err;
      if (deps?.boundedRegistryDiscovery) {
        deps?.signal?.throwIfAborted();
        if (err instanceof CompaniesHouseRegistryRequestFailed) throw err;
        if (err instanceof DOMException && err.name === 'TimeoutError') throw err;
        // Only expose the failure class. Transport/response details may carry request data.
        throw new CompaniesHouseRegistryRequestFailed('CH_REGISTRY_REQUEST_FAILED');
      }
      if (attempt === retries) throw err;
      deps?.signal?.throwIfAborted();
      await delay(backoff(attempt), undefined, { signal: deps?.signal });
    }
  }
  throw lastErr;
}

// ── 值解包工具（缺键当 null）────────────────────────────────────────────────
function asObject(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function str(v: unknown): string | undefined {
  return typeof v === 'string' ? v : typeof v === 'number' ? String(v) : undefined;
}
function backoff(attempt: number): number {
  return THROTTLE_MS * 2 ** attempt;
}
