/**
 * Wikidata 结构化企业发现（零爬取的公开开放数据源）。
 * 通过 SPARQL 按「行业 + 国家 + 有官网」直接查出公司名 + 官网 + 员工数 + 坐标，
 * 官网再交给现有 Crawl4AI→Gemini 富化。属 CompanyRegistry/IndustryData 类能力。
 *
 * 合规：Wikidata 是 CC0 公开数据，官方 SPARQL 端点，遵守其 UA 与限流约定。
 */

import { PLATFORM_PUBLIC_HTTP_RESPONSE_MAX_BYTES } from '../platform-authority/platform-execution-contract';
import { decodeJsonBytes, readFetchResponseBodyBounded } from './bounded-fetch-response';

const ENDPOINT = process.env.WIKIDATA_SPARQL_URL ?? 'https://query.wikidata.org/sparql';
const WD_API = process.env.WIKIDATA_API_URL ?? 'https://www.wikidata.org/w/api.php';
const USER_AGENT = process.env.WIKIDATA_UA ?? 'GlobalDiscoveryBot/1.0 (+https://github.com/mlhjyx/global-backend)';
let apiRetryAt = 0;

function assertApiNotCoolingDown(): void {
  if (Date.now() < apiRetryAt) {
    throw Object.assign(new Error('WIKIDATA_RATE_LIMITED_COOLDOWN'), { status: 429 });
  }
}

/** Do not retry a failed operation. Other new API requests respect the server's pause. */
function observeApiRateLimit(response: Response): void {
  if (response.status !== 429) return;
  const header = response.headers.get('retry-after');
  const seconds = header && /^\d+$/u.test(header) ? Number(header) : undefined;
  const dated = header && seconds === undefined ? Date.parse(header) : Number.NaN;
  const until = seconds !== undefined ? Date.now() + seconds * 1_000 : dated;
  apiRetryAt = Math.max(apiRetryAt, Date.now() + 5_000, Number.isSafeInteger(until) && Math.abs(until) <= 8.64e15 ? until : 0);
  void response.body?.cancel().catch(() => undefined);
  throw Object.assign(new Error('WIKIDATA_RATE_LIMITED'), { status: 429 });
}

export interface WikidataCompany {
  qid: string;
  name: string;
  website?: string;
  employees?: number;
  countryCode?: string;
  latitude?: number;
  longitude?: number;
}

export interface WikidataIndustrySearch {
  industryQids: string[];
  countryQid?: string;
  requireWebsite?: boolean;
  limit?: number;
}

type WikidataNativeDispatch = (send: (signal: AbortSignal) => Promise<Response>) => Promise<Response>;

interface SparqlBinding {
  [k: string]: { type: string; value: string } | undefined;
}

/**
 * 按行业 QID + 国家 QID 发现公司。industryQids/countryQid 由查询计划映射提供
 * （词表归一层的产物：ICP 行业词 → Wikidata QID）。
 * 例：金属加工机械制造 industry，德国 country。
 *
 * vNext W4 两段式：公司登记的 P452 行业常是目标行业的**子类**，精确匹配漏掉大量公司。
 * 先跑精确匹配（快路径，P452 直连索引）；零命中时回退 `?industry wdt:P279* ?root`
 * 子类闭包再查一次（P279* 零长路径覆盖自身，WDQS 上属性路径较贵，只做回退）。
 */
export async function discoverCompaniesByIndustry(params: WikidataIndustrySearch,
  beforeRequest?: () => Promise<void>,
): Promise<WikidataCompany[]> {
  const { industryQids, countryQid, requireWebsite = true, limit = 50 } = params;
  if (!industryQids.length) return [];

  const exact = await queryCompaniesByIndustry(
    { industryQids, countryQid, requireWebsite, limit, subclassClosure: false },
    beforeRequest,
  );
  if (exact.length > 0) return exact;
  return queryCompaniesByIndustry(
    { industryQids, countryQid, requireWebsite, limit, subclassClosure: true },
    beforeRequest,
  );
}

export async function discoverCompaniesByIndustryNative(
  params: WikidataIndustrySearch,
  phase: 'exact' | 'subclass',
  beforeRequest: (() => Promise<void>) | undefined,
  dispatch: WikidataNativeDispatch,
): Promise<WikidataCompany[]> {
  const { industryQids, countryQid, requireWebsite = true, limit = 50 } = params;
  if (!industryQids.length || industryQids.some((qid) => !/^Q[1-9][0-9]{0,16}$/.test(qid)) ||
      (countryQid && !/^Q[1-9][0-9]{0,16}$/.test(countryQid))) {
    throw new Error('WIKIDATA_NATIVE_QID_INVALID');
  }
  return queryCompaniesByIndustry({ industryQids, countryQid, requireWebsite, limit, subclassClosure: phase === 'subclass' },
    beforeRequest, dispatch);
}

async function queryCompaniesByIndustry(
  args: {
    industryQids: string[];
    countryQid?: string;
    requireWebsite: boolean;
    limit: number;
    /** true = 沿 P279* 子类闭包匹配；false = P452 精确匹配（快路径）。 */
    subclassClosure: boolean;
  },
  beforeRequest?: () => Promise<void>,
  dispatch?: WikidataNativeDispatch,
): Promise<WikidataCompany[]> {
  const values = args.industryQids.map((q) => `wd:${q}`).join(' ');
  const websiteClause = args.requireWebsite ? '?company wdt:P856 ?website .' : 'OPTIONAL { ?company wdt:P856 ?website }';
  const countryClause = args.countryQid
    ? `?company wdt:P17 ?country . FILTER(?country = wd:${args.countryQid})`
    : '';
  const countryCodeClause = args.countryQid
    ? 'OPTIONAL { ?country wdt:P297 ?countryCode }'
    : 'OPTIONAL { ?company wdt:P17 ?country . ?country wdt:P297 ?countryCode }';
  const industryClause = args.subclassClosure
    ? `VALUES ?root { ${values} }
  ?industry wdt:P279* ?root .
  ?company wdt:P452 ?industry .`
    : `VALUES ?industry { ${values} }
  ?company wdt:P452 ?industry .`;
  const query = `
SELECT ?company ?companyLabel ?website ?employees ?coord ?countryCode WHERE {
  ${industryClause}
  ${countryClause}
  ${websiteClause}
  OPTIONAL { ?company wdt:P1128 ?employees }
  OPTIONAL { ?company wdt:P625 ?coord }
  ${countryCodeClause}
  SERVICE wikibase:label { bd:serviceParam wikibase:language "en,de,zh" }
} LIMIT ${Math.min(args.limit, 200)}`;

  const rows = await runSparql(query, 40_000, beforeRequest, dispatch);
  return rows.map(bindingToCompany).filter((c): c is WikidataCompany => c !== null);
}

/** 通用 SPARQL 执行（供未来更多结构化查询复用）。 */
export async function runSparql(
  query: string,
  timeoutMs = 40_000,
  beforeRequest?: () => Promise<void>,
  dispatch?: WikidataNativeDispatch,
): Promise<SparqlBinding[]> {
  if (dispatch && ENDPOINT !== 'https://query.wikidata.org/sparql') throw new Error('WIKIDATA_NATIVE_ENDPOINT_NOT_REGISTERED');
  await beforeRequest?.();
  const request = (signal: AbortSignal) => fetch(`${ENDPOINT}?query=${encodeURIComponent(query)}`, {
    headers: {
      Accept: 'application/sparql-results+json',
      'User-Agent': USER_AGENT,
    },
    signal,
    ...(dispatch ? { redirect: 'error' } : {}),
  });
  const res = dispatch ? await dispatch(request) : await request(AbortSignal.timeout(timeoutMs));
  try {
    if (!res.ok) throw new Error(`wikidata ${res.status}`);
    const bytes = await readFetchResponseBodyBounded(
      res, PLATFORM_PUBLIC_HTTP_RESPONSE_MAX_BYTES, 'wikidata_response_too_large',
    );
    const json = decodeJsonBytes<unknown>(bytes, 'wikidata_sparql_json_invalid');
    if (
      !isRecord(json) || !isRecord(json.results) ||
      !Array.isArray(json.results.bindings) || !json.results.bindings.every(isRecord)
    ) {
      throw new Error('wikidata_sparql_schema_invalid');
    }
    return json.results.bindings as SparqlBinding[];
  } catch (error) {
    // Also release unread bodies rejected by status or declared content length.
    void res.body?.cancel().catch(() => undefined);
    throw error;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

// ── Wikidata REST API（www.wikidata.org/w/api.php）——用于按名富集 ──────────────
// 与 SPARQL 发现互补，且不依赖 query.wikidata.org（该端点偶发限流/不可达）。

export interface WikidataEntitySummary {
  qid: string;
  label: string;
  description?: string;
}

/** wbsearchentities：按名（模糊）搜实体，返回 QID + 标签 + 描述（描述助消歧）。 */
export async function wikidataSearchEntity(
  name: string,
  limit = 7,
  beforeRequest?: () => Promise<void>,
  beforePhysicalWire?: () => Promise<void>,
): Promise<WikidataEntitySummary[]> {
  assertApiNotCoolingDown();
  const url =
    `${WD_API}?action=wbsearchentities&search=${encodeURIComponent(name)}` +
    `&language=en&uselang=en&type=item&format=json&origin=*&limit=${Math.min(limit, 20)}`;
  await beforeRequest?.();
  assertApiNotCoolingDown();
  await beforePhysicalWire?.();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(20_000),
  });
  observeApiRateLimit(res);
  if (!res.ok) {
    throw Object.assign(
      new Error(`wikidata search ${res.status}: ${(await res.text()).slice(0, 160)}`),
      { status: res.status },
    );
  }
  const json = (await res.json()) as {
    search?: { id: string; label?: string; description?: string }[];
  };
  return (json.search ?? [])
    .filter((r) => r.id && r.label)
    .map((r) => ({ qid: r.id, label: r.label!, description: r.description }));
}

export interface RawEntity {
  claims?: Record<
    string,
    {
      mainsnak?: { datavalue?: { value?: unknown } };
      qualifiers?: Record<string, unknown[]>;
    }[]
  >;
  labels?: Record<string, { value?: string }>;
}

/** wbgetentities：批量取实体（claims + labels，英文）。 */
export async function wikidataGetEntities(
  qids: string[],
  props = 'claims|labels',
  beforeRequest?: () => Promise<void>,
  beforePhysicalWire?: () => Promise<void>,
): Promise<Record<string, RawEntity>> {
  if (!qids.length) return {};
  assertApiNotCoolingDown();
  const url =
    `${WD_API}?action=wbgetentities&ids=${qids.slice(0, 50).join('|')}` +
    `&props=${encodeURIComponent(props)}&languages=en&format=json&origin=*`;
  await beforeRequest?.();
  assertApiNotCoolingDown();
  await beforePhysicalWire?.();
  const res = await fetch(url, {
    headers: { 'User-Agent': USER_AGENT },
    signal: AbortSignal.timeout(25_000),
  });
  observeApiRateLimit(res);
  if (!res.ok) {
    throw Object.assign(
      new Error(`wikidata getentities ${res.status}: ${(await res.text()).slice(0, 160)}`),
      { status: res.status },
    );
  }
  const json = (await res.json()) as { entities?: Record<string, RawEntity> };
  return json.entities ?? {};
}

export interface WikidataCompanyFacts {
  qid: string;
  label: string;
  isCompany: boolean;
  website?: string;
  industries: string[];
  products: string[];
  employees?: number;
  inceptionYear?: number;
  parentQid?: string;
  parentName?: string;
  subsidiaryCount?: number;
  lei?: string;
  isin?: string;
  countryQid?: string;
  countryName?: string;
  headquartersName?: string;
  stockExchangeName?: string;
}

// Wikidata 属性号
const P = {
  instanceOf: 'P31',
  industry: 'P452',
  product: 'P1056',
  employees: 'P1128',
  inception: 'P571',
  parent: 'P749',
  subsidiary: 'P355',
  lei: 'P1278',
  isin: 'P946',
  website: 'P856',
  country: 'P17',
  headquarters: 'P159',
  stockExchange: 'P414',
} as const;

// 判「是公司/组织」的 instance-of 目标（含常见子类）
const COMPANY_INSTANCE_QIDS = new Set([
  'Q4830453',
  'Q6881511',
  'Q783794',
  'Q891723',
  'Q18388277',
  'Q43229',
  'Q167037',
  'Q4830453',
  'Q1058914',
  'Q210167',
  'Q2085381',
  'Q3918',
  'Q1589009',
]);

function values(e: RawEntity, prop: string): unknown[] {
  return (e.claims?.[prop] ?? []).map((c) => c.mainsnak?.datavalue?.value).filter((v) => v != null);
}
function entityIds(e: RawEntity, prop: string): string[] {
  return values(e, prop)
    .map((v) => (v as { id?: string })?.id)
    .filter((x): x is string => !!x);
}
function strings(e: RawEntity, prop: string): string[] {
  return values(e, prop).filter((v): v is string => typeof v === 'string');
}
function quantityLatest(e: RawEntity, prop: string): number | undefined {
  const claims = e.claims?.[prop] ?? [];
  let best: { amount: number; when: string } | undefined;
  for (const c of claims) {
    const amt = (c.mainsnak?.datavalue?.value as { amount?: string } | undefined)?.amount;
    if (amt == null) continue;
    const when =
      ((c.qualifiers?.['P585']?.[0] as { datavalue?: { value?: { time?: string } } } | undefined)?.datavalue?.value
        ?.time as string) ?? '';
    if (!best || when > best.when) best = { amount: Number(amt), when };
  }
  return best ? Math.round(best.amount) : undefined;
}
function yearOf(e: RawEntity, prop: string): number | undefined {
  const t = (values(e, prop)[0] as { time?: string } | undefined)?.time;
  const m = t?.match(/^[+-](\d{4})/);
  return m ? Number(m[1]) : undefined;
}

/**
 * 解析一个实体为公司事实。referencedLabels 提供被引 QID（行业/产品/母公司/国家…）的英文标签。
 * isCompany：instance-of 命中公司类，或具备公司性属性（行业/员工/官网/LEI）之一。
 */
export function parseCompanyFacts(
  qid: string,
  e: RawEntity,
  referencedLabels: Record<string, string>,
): WikidataCompanyFacts {
  const instanceOf = entityIds(e, P.instanceOf);
  const industries = entityIds(e, P.industry);
  const products = entityIds(e, P.product);
  const parentQid = entityIds(e, P.parent)[0];
  const countryQid = entityIds(e, P.country)[0];
  const lei = strings(e, P.lei)[0];
  const website = strings(e, P.website)[0];
  const label = e.labels?.en?.value ?? qid;
  const isCompany =
    instanceOf.some((q) => COMPANY_INSTANCE_QIDS.has(q)) ||
    industries.length > 0 ||
    !!lei ||
    (!!website && quantityLatest(e, P.employees) != null);

  const lbl = (q?: string) => (q ? referencedLabels[q] : undefined);
  return {
    qid,
    label,
    isCompany,
    website: website || undefined,
    industries: industries.map((q) => lbl(q)).filter((x): x is string => !!x),
    products: products.map((q) => lbl(q)).filter((x): x is string => !!x),
    employees: quantityLatest(e, P.employees),
    inceptionYear: yearOf(e, P.inception),
    parentQid,
    parentName: lbl(parentQid),
    subsidiaryCount: entityIds(e, P.subsidiary).length || undefined,
    lei,
    isin: strings(e, P.isin)[0],
    countryQid,
    countryName: lbl(countryQid),
    headquartersName: lbl(entityIds(e, P.headquarters)[0]),
    stockExchangeName: lbl(entityIds(e, P.stockExchange)[0]),
  };
}

/** 收集一个实体里所有需要解析标签的被引 QID（行业/产品/母公司/国家/总部/交易所）。 */
export function referencedQids(e: RawEntity): string[] {
  return [
    ...entityIds(e, P.industry),
    ...entityIds(e, P.product),
    ...entityIds(e, P.parent),
    ...entityIds(e, P.country),
    ...entityIds(e, P.headquarters),
    ...entityIds(e, P.stockExchange),
  ];
}

function bindingToCompany(b: SparqlBinding): WikidataCompany | null {
  const uri = b?.company?.value;
  const name = b?.companyLabel?.value;
  if (typeof uri !== 'string' || typeof name !== 'string' || !uri || !name) return null;
  if (b.company?.type !== 'uri') return null;
  const entity = /^https?:\/\/www\.wikidata\.org\/entity\/(Q[1-9][0-9]*)$/.exec(uri);
  if (!entity) return null;
  const qid = entity[1];
  if (name === qid) return null; // 无标签，跳过
  const coord = b.coord?.value; // "Point(lon lat)"
  let latitude: number | undefined;
  let longitude: number | undefined;
  const m = coord?.match(/Point\(([-\d.]+)\s+([-\d.]+)\)/);
  if (m) {
    longitude = Number(m[1]);
    latitude = Number(m[2]);
  }
  const employeeValue = b.employees?.value ? Number(b.employees.value) : undefined;
  const countryValue = b.countryCode?.value;
  const country = typeof countryValue === 'string' ? countryValue.trim() : '';
  return {
    qid,
    name,
    website: b.website?.value,
    employees: Number.isFinite(employeeValue) ? employeeValue : undefined,
    countryCode: /^[A-Za-z]{2}$/.test(country) ? country.toUpperCase() : undefined,
    latitude,
    longitude,
  };
}
