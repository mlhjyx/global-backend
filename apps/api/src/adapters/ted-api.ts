/**
 * TED（Tenders Electronic Daily）Search API v3 —— 欧盟公共采购官方公报，零鉴权 REST 客户端。
 * 中标公告（award notice）= 具名中标供应商 + 国别 + 税号（+ 常有官网）+ 合同金额 + 规模 + 标段描述；
 * 招标公告（contract notice）= 买方 + CPV + 投标截止日 + 采购方联系方式。
 *
 * 契约据 docs/backend/ted-provider-spec.md §1（2026-07-08 活体实测 + 对抗复验）：
 *  - `POST https://api.ted.europa.eu/v3/notices/search`，body 严格拒未知顶层键；排序写进 query 串。
 *  - expert query：`field OP value ... SORT BY field [DESC]`；日期用相对函数 `today(-N)`（首选）。
 *  - `limit≤250`；超 1.5 万走 `paginationMode:"ITERATION"` 滚动（token 原样回传，query 全程不变）。
 *  - 多语言对象（winner-name/buyer-name/buyer-city/notice-title/title-lot/description-lot）按 lang key 解包（组织名优先完整语言，同等覆盖 eng 优先）；**缺键即省略 → 当 null**。
 *  - 无限流响应头 → WAF 以 429/403/CAPTCHA 出现 → 自限 ~1 req/s + 4xx 退避。
 *
 * 合规：官方 REST（不爬），绿事实（公司/组织/CPV/日期）可商用但带 CC BY 4.0 署名义务（§3.1）。
 * 按 2026-12-07 负责人决定及 TED v3 实时接口核验：
 *  - 补请求金额、规模、标题、标段描述、买方网址/城市、买方邮箱（21 字段活体返回 HTTP 200）；
 *  - `winner-email` / `winner-telephone` 经 TED v3 实测返回 HTTP 400（不支持的 fields 值），已移除；
 *  - 采购方邮箱经联系人发现适配器按性质分流写入联系人层或公司渠道（source_type='tender'），不混入 Raw 公司表。
 */

import { isSafeTedNationalIdentifier } from '../discovery/raw-source-field-contract';
import { requestDiscoverySourceJson, type DiscoverySourceDispatch } from './discovery-v3-source-http';
import { normalizeTedProductTerms } from './ted-product-terms';

const OFFICIAL_SEARCH_URL = 'https://api.ted.europa.eu/v3/notices/search';
const SEARCH_URL = process.env.TED_API_URL ?? OFFICIAL_SEARCH_URL;
const MAX_LIMIT = 250; // API 硬上限（500 报 "exceeds maximum allowed value (250)"）
const THROTTLE_MS = 1100; // 自限 ~1 req/s（WAF 无限流头，spec §1.6）
const MAX_RETRIES = 2; // 429/403/5xx/网络抖动退避重试
const MAX_PAGES = 200; // iteration 安全阀（有界样本，绝不 grind 全量）
export const TED_NATIVE_TIMEOUT_MS = 30_000;
const TED_NATIVE_AWARD_LIMIT = 32;

/**
 * 中标公告字段（21 字段，已通过 TED v3 实时接口 HTTP 200 核验）：
 * 含合同金额/币种、中标商规模、公告/标段标题与描述、采购方网址/城市/邮箱。
 * 注：TED v3 不支持 `winner-email` / `winner-telephone`（实测返回 HTTP 400），不得加入。
 */
export const AWARD_FIELDS = [
  'publication-number',
  'publication-date',
  'notice-type',
  'form-type',
  'classification-cpv',
  'total-value',
  'total-value-cur',
  'notice-title',
  'title-lot',
  'description-lot',
  'buyer-name',
  'buyer-country',
  'buyer-city',
  'buyer-internet-address',
  'buyer-email',
  'winner-name',
  'winner-country',
  'winner-identifier',
  'winner-internet-address',
  'winner-city',
  'winner-size',
];

/** 招标公告（buyer 需求）字段：买方 + CPV + 截止日 + 发布日 + 金额/标题/标段描述 + 采购方网址/城市/邮箱。 */
export const CONTRACT_FIELDS = [
  'publication-number',
  'publication-date',
  'notice-type',
  'form-type',
  'classification-cpv',
  'total-value',
  'total-value-cur',
  'notice-title',
  'title-lot',
  'description-lot',
  'buyer-name',
  'buyer-country',
  'buyer-city',
  'buyer-internet-address',
  'buyer-email',
  'deadline-receipt-tender-date-lot',
];

export interface AwardQueryParams {
  /** 8 位 CPV 码或前缀通配（如 `421*`）。按分类发现时必填 —— TED 发现绝不裸拉全库。 */
  cpvCodes?: string[];
  /** 单条公告精确查询键（如 `847843-2026`）；与 `cpvCodes` 二选一，供已落库公司精准回查。 */
  publicationNumber?: string;
  /** 买方国别 ISO-3（DEU/FRA…）；空则不加国别子句。 */
  buyerCountries?: string[];
  /** publication-date>=today(-N)，默认 30。 */
  sinceDays?: number;
  /** Optional product phrases in addition to the required classification. */
  productTerms?: readonly string[];
  /** 默认 can-standard（中标公告）；招标用 cn-standard。 */
  noticeType?: string;
}

export interface SearchAwardParams extends AwardQueryParams {
  /** 每页条数，≤250。 */
  limit?: number;
  /** ALL=全历史全版本 · ACTIVE=当前开放 · LATEST=最新切片。默认 ACTIVE。 */
  scope?: 'ALL' | 'ACTIVE' | 'LATEST';
  /** 跨页累计上限（有界样本）。默认 = limit。 */
  maxRecords?: number;
}

export interface TedWinner {
  name: string;
  /** ISO-3 国别。 */
  country?: string;
  /** 国家税号/注册号（法人标识）。 */
  identifier?: string;
  /** 公司官网（经常缺；仅在可安全归属时置值，绝不臆造）。 */
  internetAddress?: string;
  city?: string;
  /** 欧盟官方企业规模标签（micro / small / medium / large / sme 等）。 */
  size?: string;
}

export interface TedAwardNotice {
  publicationNumber?: string;
  /** 形如 "2026-07-08+02:00"（日期 + 时区偏移，非全时间戳）。 */
  publicationDate?: string;
  noticeType?: string;
  formType?: string;
  cpvCodes: string[];
  totalValue?: number;
  totalValueCurrency?: string;
  noticeTitle?: string;
  lotTitles?: string[];
  lotDescriptions?: string[];
  buyerNames: string[];
  buyerCountries: string[];
  buyerCities?: string[];
  buyerInternetAddresses?: string[];
  buyerEmails?: string[];
  winners: TedWinner[];
}

/** 招标公告（buyer 需求视角）：买方 + CPV + 截止日（原始与归一 ISO）+ 发布日 + 金额/描述 + 采购方联系方式。 */
export interface TedContractNotice {
  publicationNumber?: string;
  publicationDate?: string; // 原始（如 "2026-07-08+02:00"）
  publicationDateIso?: string; // §8.6 归一（"2026-07-08T00:00:00+02:00"），供 Date.parse/评分
  noticeType?: string;
  cpvCodes: string[];
  totalValue?: number;
  totalValueCurrency?: string;
  noticeTitle?: string;
  lotTitles?: string[];
  lotDescriptions?: string[];
  buyerNames: string[]; // eng 优先解包
  buyerCountries: string[]; // ISO-3
  buyerCities?: string[];
  buyerInternetAddresses?: string[];
  buyerEmails?: string[];
  deadlines: string[]; // deadline-receipt-tender-date-lot（投标截止日，原始）
  /** 归一后的全部合法截止日 UTC ISO（去重升序）。 */
  deadlineIsos?: string[];
  /** 多标段中**最晚**的有效截止日 UTC ISO（只要任一标段未截标，该公告仍有效）。 */
  latestDeadlineIso?: string;
}

/** expert query 串（过滤 + 排序一体）。支持按单条 publicationNumber 精确查或按 CPV 分类发现，绝不裸拉全库。 */
export function buildAwardQuery(p: AwardQueryParams): string {
  const pubNo = p.publicationNumber?.trim();
  if (pubNo) {
    if (!/^\d{1,9}-\d{4}$/u.test(pubNo)) {
      throw new Error('buildAwardQuery: invalid publicationNumber');
    }
    return `publication-number="${pubNo}"`;
  }
  if (!p.cpvCodes?.length) {
    throw new Error('buildAwardQuery: cpvCodes required (TED 发现必须带 CPV 分类过滤)');
  }
  const sinceDays = p.sinceDays ?? 30;
  const noticeType = p.noticeType ?? 'can-standard';
  const parts = [clause('classification-cpv', p.cpvCodes)];
  if (p.productTerms?.length) {
    const terms = normalizeTedProductTerms(p.productTerms);
    if (!terms.length) throw new Error('TED_PRODUCT_TERMS_INVALID');
    parts.push(`(${terms.map((term) => `FT~"${term}"`).join(' OR ')})`);
  }
  const countries = (p.buyerCountries ?? []).map((c) => c.toUpperCase()).filter(Boolean);
  if (countries.length) parts.push(clause('buyer-country', countries));
  parts.push(`notice-type=${noticeType}`);
  parts.push(`publication-date>=today(-${sinceDays})`);
  return `${parts.join(' AND ')} SORT BY publication-date DESC`;
}

/** 单值用 `=`，多值用 `IN (a b c)`（空格分隔、括号）。 */
function clause(field: string, values: string[]): string {
  return values.length === 1 ? `${field}=${values[0]}` : `${field} IN (${values.join(' ')})`;
}

// Align narrative fields with the durable TED schema before persisting the batch.
// Never shorten identifiers, addresses or party lists to manufacture a unique match.
function noticeText(value: string, limit: number): string {
  const text = value.replace(/\0/gu, '').normalize('NFC');
  if (text.length <= limit) return text;
  const last = text.charCodeAt(limit - 1);
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? limit - 1 : limit);
}

function lotText(value: unknown, limit: number): string[] {
  return dedupeNonEmpty(unpackMultilang(value).map(text => noticeText(text, limit))).slice(0, 32);
}

/**
 * 一条原始 notice（按 field 名投影的对象）→ 归一 TedAwardNotice。
 * TED Search 的各数组独立聚合，等长也不能用下标关联（如 864078-2026）。
 */
export function mapAwardNotice(raw: Record<string, unknown>): TedAwardNotice {
  const winners = mapTedWinners(raw);

  const totalValue = firstNumber(raw['total-value']);
  const totalValueCurrency = firstString(raw['total-value-cur']);
  const noticeTitle = firstString(raw['notice-title']);
  const lotTitles = lotText(raw['title-lot'], 500);
  const lotDescriptions = lotText(raw['description-lot'], 2000);
  const buyerCities = dedupeNonEmpty(unpackMultilang(raw['buyer-city']));
  const buyerInternetAddresses = dedupeNonEmpty(asStringArray(raw['buyer-internet-address']));
  const buyerEmails = dedupeNonEmpty(asStringArray(raw['buyer-email']));

  return {
    publicationNumber: firstString(raw['publication-number']),
    publicationDate: firstString(raw['publication-date']),
    noticeType: firstString(raw['notice-type']),
    formType: firstString(raw['form-type']),
    cpvCodes: dedupeNonEmpty(asStringArray(raw['classification-cpv'])).slice(0, 64),
    ...(totalValue !== undefined && totalValue >= 0 && totalValue <= 1e15 ? { totalValue } : {}),
    ...(totalValueCurrency ? { totalValueCurrency } : {}),
    ...(noticeTitle ? { noticeTitle: noticeText(noticeTitle, 2000) } : {}),
    ...(lotTitles.length ? { lotTitles } : {}),
    ...(lotDescriptions.length ? { lotDescriptions } : {}),
    buyerNames: organizationNameSlots(languageGroups(raw['buyer-name'])),
    buyerCountries: asStringArray(raw['buyer-country']),
    ...(buyerCities.length ? { buyerCities } : {}),
    ...(buyerInternetAddresses.length ? { buyerInternetAddresses } : {}),
    ...(buyerEmails.length ? { buyerEmails } : {}),
    winners,
  };
}

/** 保留所有语言用于判断归属，避免只看英文时把多家公司误判成一家。 */
function languageGroups(value: unknown): unknown[][] {
  if (!value || Array.isArray(value) || typeof value !== 'object') return [asValues(value)];
  return Object.entries(value)
    .sort(([a], [b]) => languageRank(a) - languageRank(b))
    .map(([, group]) => asValues(group));
}

function languageRank(key: string): number {
  const rank = LANG_PREFERENCE.indexOf(key);
  return rank < 0 ? LANG_PREFERENCE.length : rank;
}

function asValues(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [value];
}

function uniqueFact(values: unknown[]): string | undefined {
  const first = values[0];
  if (typeof first !== 'string' || !first.trim()) return undefined;
  return values.every(v => typeof v === 'string' && v.trim() === first.trim()) ? first.trim() : undefined;
}

/** 取覆盖名称最多的语言，避免将同一组织的译名物化为额外公司。 */
function preferredNames(groups: unknown[][]): string[] {
  let best: string[] = [];
  let coverage = 0;
  for (const group of groups) {
    const names = group.filter((v): v is string => typeof v === 'string' && !!v.trim());
    const count = new Set(names.map(name => name.trim())).size;
    if (count > coverage) {
      best = names;
      coverage = count;
    }
  }
  return best;
}

/** 各语言可能分别列出联合采购人。保留同名在任一语言下的最大出现次数，
 * 避免漏掉联合买方，也避免把相同的多语副本重复算为标段。 */
function organizationNameSlots(groups: unknown[][]): string[] {
  const names: string[] = [];
  const occurrences = new Map<string, number>();
  for (const group of groups) {
    const counts = new Map<string, number>();
    for (const raw of group) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      const name = raw.trim();
      const count = (counts.get(name) ?? 0) + 1;
      counts.set(name, count);
      if (count > (occurrences.get(name) ?? 0)) {
        occurrences.set(name, count);
        names.push(name);
      }
    }
  }
  return names;
}

/** 只认覆盖所有不同名称且一致的共同国别，绝不按位置归属。 */
export function sharedTedCountry(names: readonly unknown[], countries: unknown[]): string | undefined {
  const distinctNames = new Set(names.map(v => typeof v === 'string' ? v.trim() : ''));
  if (!distinctNames.size || distinctNames.has('') || (distinctNames.size > 1 && countries.length < names.length)) return undefined;
  return uniqueFact(countries);
}

export function mapTedWinners(raw: Record<string, unknown>): TedWinner[] {
  const groups = languageGroups(raw['winner-name']);
  const names = preferredNames(groups);
  const allNames = groups.flat();
  const country = sharedTedCountry(organizationNameSlots(groups), asValues(raw['winner-country']));
  if (!uniqueFact(allNames) || (raw['winner-country'] != null && !country)) {
    return names.map(name => ({ name, country }));
  }

  // 在持久化查询结果之前使用 Raw 的同一守卫，不拼接或纠正疑似电话号码。
  const identifier = uniqueFact(asValues(raw['winner-identifier']));
  const common = {
    country,
    identifier: isSafeTedNationalIdentifier(identifier) ? identifier : undefined,
    internetAddress: uniqueFact(asValues(raw['winner-internet-address'])),
    city: uniqueFact(languageGroups(raw['winner-city']).flat()),
    size: uniqueFact(asValues(raw['winner-size'])),
  };
  return names.map(name => ({ name, ...common }));
}

/**
 * §8.6 发布日归一到合法 ISO：TED `publication-date`=`2026-07-08+02:00`（缺 T 与时分秒）→
 * `2026-07-08T00:00:00+02:00`，否则 `Date.parse` 判 invalid → NaN → recencyDecay=0 → Intent 不得分。
 * 已含 T 的原样返回；只日期无时区补 `Z`；不可解析返 undefined。
 */
export function tedDateToIso(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (s.includes('T')) return Number.isNaN(Date.parse(s)) ? undefined : s;
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(Z|[+-]\d{2}:\d{2})?$/);
  if (!m) return undefined;
  const iso = `${m[1]}T00:00:00${m[2] ?? 'Z'}`;
  return Number.isNaN(Date.parse(iso)) ? undefined : iso;
}

/**
 * 投标截止日归一到 UTC ISO（B2 修复）：
 * TED `deadline-receipt-tender-date-lot` 常为 `"2027-01-04+01:00"`（仅有日期与时区偏移）。
 * 无具体时分秒的截止日期按该时区当日结束 `23:59:59` 解析并转为标准 UTC ISO（含 `T`），
 * 避免在截标当日把仍可投标的公告误判为已过期，也确保下游 canonical 清洗不会把裸日期误判为电话串。
 */
export function tedDeadlineToIso(raw?: string): string | undefined {
  if (!raw) return undefined;
  const s = raw.trim();
  if (!s) return undefined;
  if (s.includes('T')) {
    const normalized = /(?:Z|[+-]\d{2}:?\d{2})$/iu.test(s) ? s : `${s}Z`;
    const ms = Date.parse(normalized);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  const m = s.match(/^(\d{4}-\d{2}-\d{2})(Z|[+-]\d{2}:\d{2})?$/);
  if (!m) return undefined;
  const ms = Date.parse(`${m[1]}T23:59:59${m[2] ?? 'Z'}`);
  return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
}

/** 从多标段截止日列表挑出最晚的有效 UTC ISO（空或全非法 → undefined）。 */
export function latestTedDeadlineIso(deadlines: readonly string[]): string | undefined {
  let latestMs = Number.NEGATIVE_INFINITY;
  let latestIso: string | undefined;
  for (const raw of deadlines) {
    const iso = tedDeadlineToIso(raw);
    if (!iso) continue;
    const ms = Date.parse(iso);
    if (Number.isFinite(ms) && ms > latestMs) {
      latestMs = ms;
      latestIso = iso;
    }
  }
  return latestIso;
}

/**
 * 一条原始招标公告（contract notice）→ 归一 TedContractNotice。
 * 买方需求视角：buyer + CPV + 截止日（含归一 latestDeadlineIso）+ 发布日 + 金额/描述 + 采购方联系方式。
 */
export function mapContractNotice(raw: Record<string, unknown>): TedContractNotice {
  const publicationDate = firstString(raw['publication-date']);
  const deadlines = dedupeNonEmpty(asStringArray(raw['deadline-receipt-tender-date-lot']));
  const deadlineIsos = dedupeNonEmpty(
    deadlines.map((d) => tedDeadlineToIso(d)).filter((d): d is string => !!d),
  ).sort();
  const latestDeadlineIso = deadlineIsos.length ? deadlineIsos[deadlineIsos.length - 1] : undefined;

  const totalValue = firstNumber(raw['total-value']);
  const totalValueCurrency = firstString(raw['total-value-cur']);
  const noticeTitle = firstString(raw['notice-title']);
  const lotTitles = lotText(raw['title-lot'], 500);
  const lotDescriptions = lotText(raw['description-lot'], 2000);
  const buyerCities = dedupeNonEmpty(unpackMultilang(raw['buyer-city']));
  const buyerInternetAddresses = dedupeNonEmpty(asStringArray(raw['buyer-internet-address']));
  const buyerEmails = dedupeNonEmpty(asStringArray(raw['buyer-email']));

  return {
    publicationNumber: firstString(raw['publication-number']),
    publicationDate,
    publicationDateIso: tedDateToIso(publicationDate),
    noticeType: firstString(raw['notice-type']),
    cpvCodes: dedupeNonEmpty(asStringArray(raw['classification-cpv'])).slice(0, 64),
    ...(totalValue !== undefined && totalValue >= 0 && totalValue <= 1e15 ? { totalValue } : {}),
    ...(totalValueCurrency ? { totalValueCurrency } : {}),
    ...(noticeTitle ? { noticeTitle: noticeText(noticeTitle, 2000) } : {}),
    ...(lotTitles.length ? { lotTitles } : {}),
    ...(lotDescriptions.length ? { lotDescriptions } : {}),
    buyerNames: organizationNameSlots(languageGroups(raw['buyer-name'])),
    buyerCountries: asStringArray(raw['buyer-country']),
    ...(buyerCities.length ? { buyerCities } : {}),
    ...(buyerInternetAddresses.length ? { buyerInternetAddresses } : {}),
    ...(buyerEmails.length ? { buyerEmails } : {}),
    deadlines,
    ...(deadlineIsos.length ? { deadlineIsos } : {}),
    ...(latestDeadlineIso ? { latestDeadlineIso } : {}),
  };
}

/** 通用滚动分页拉取（iteration，累计到 maxRecords 或翻完）。返回原始按字段投影的 notice 对象。 */
async function fetchNoticesRaw(
  query: string,
  fields: string[],
  scope: 'ALL' | 'ACTIVE' | 'LATEST',
  limit: number,
  maxRecords: number,
  beforeRequest?: () => Promise<void>,
): Promise<Record<string, unknown>[]> {
  const out: Record<string, unknown>[] = [];
  let token: string | undefined;
  for (let page = 0; page < MAX_PAGES && out.length < maxRecords; page++) {
    const body: Record<string, unknown> = {
      query,
      fields,
      limit,
      scope,
      paginationMode: 'ITERATION',
      // §8.1：ALL 回填必设 onlyLatestVersions，否则被更正 notice 以旧版本重复摄入，污染发现/intent 历史。
      ...(scope === 'ALL' ? { onlyLatestVersions: true } : {}),
    };
    if (token) body.iterationNextToken = token;

    const json = await tedPost(body, beforeRequest);
    const notices = json.notices;
    if (!Array.isArray(notices)) throw new Error('TED_RESPONSE_INVALID');
    for (const n of notices) {
      out.push(n as Record<string, unknown>);
      if (out.length >= maxRecords) break;
    }
    token =
      typeof json.iterationNextToken === 'string' && json.iterationNextToken ? json.iterationNextToken : undefined;
    if (!token || !notices.length) break;
    await sleep(THROTTLE_MS);
  }
  return out;
}

/** 拉中标公告（award notice，winner-* 揭示中标商）。网络失败向上抛，由 provider fail-safe。 */
export async function searchAwardNotices(
  params: SearchAwardParams,
  beforeRequest?: () => Promise<void>,
): Promise<TedAwardNotice[]> {
  const scope = params.scope ?? (params.publicationNumber ? 'ALL' : 'ACTIVE');
  const limit = Math.min(params.limit ?? (params.publicationNumber ? 2 : MAX_LIMIT), MAX_LIMIT);
  const raw = await fetchNoticesRaw(
    buildAwardQuery(params),
    AWARD_FIELDS,
    scope,
    limit,
    params.maxRecords ?? limit,
    beforeRequest,
  );
  return raw.map(mapAwardNotice);
}

/** Native discovery reads one bounded page of award notice fields. */
export async function searchAwardNoticesNative(
  params: SearchAwardParams,
  dispatch: DiscoverySourceDispatch,
): Promise<TedAwardNotice[]> {
  if (SEARCH_URL !== OFFICIAL_SEARCH_URL) throw new Error('TED_NATIVE_ENDPOINT_NOT_REGISTERED');
  const limit = Math.min(params.limit ?? MAX_LIMIT, params.maxRecords ?? MAX_LIMIT, TED_NATIVE_AWARD_LIMIT);
  const sinceDays = params.sinceDays ?? 30;
  const scope = params.scope ?? 'ACTIVE';
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    !Number.isSafeInteger(sinceDays) ||
    sinceDays < 1 ||
    !params.cpvCodes?.length ||
    params.cpvCodes.length > 64 ||
    params.cpvCodes.some((code) => !/^\d{1,8}\*?$/u.test(code)) ||
    (params.buyerCountries ?? []).some((code) => !/^[a-z]{3}$/iu.test(code)) ||
    (params.noticeType !== undefined && params.noticeType !== 'can-standard') ||
    (scope !== 'ALL' && scope !== 'ACTIVE' && scope !== 'LATEST')
  ) {
    throw new Error('TED_NATIVE_QUERY_INVALID');
  }
  const json = await requestDiscoverySourceJson<TedSearchResponse>(
    OFFICIAL_SEARCH_URL,
    {
      source: 'TED',
      method: 'POST',
      timeoutMs: TED_NATIVE_TIMEOUT_MS,
      headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
      body: JSON.stringify({
        query: buildAwardQuery(params),
        fields: AWARD_FIELDS,
        limit,
        scope,
        paginationMode: 'ITERATION',
        ...(scope === 'ALL' ? { onlyLatestVersions: true } : {}),
      }),
    },
    dispatch,
  );
  if (!Array.isArray(json.notices) || json.notices.length > limit) throw new Error('TED_NATIVE_RESPONSE_INVALID');
  return json.notices.map((notice) => mapAwardNotice(notice as Record<string, unknown>));
}

/** 拉招标公告（contract notice，cn-standard；买方需求 = intent/时机）。默认 scope=ACTIVE（当前开放机会）。 */
export async function searchContractNotices(
  params: SearchAwardParams,
  beforeRequest?: () => Promise<void>,
): Promise<TedContractNotice[]> {
  const scope = params.scope ?? 'ACTIVE';
  const limit = Math.min(params.limit ?? MAX_LIMIT, MAX_LIMIT);
  const query = buildAwardQuery({
    ...params,
    noticeType: params.noticeType ?? 'cn-standard',
  });
  const raw = await fetchNoticesRaw(query, CONTRACT_FIELDS, scope, limit, params.maxRecords ?? limit, beforeRequest);
  return raw.map(mapContractNotice);
}

interface TedSearchResponse {
  notices?: unknown[];
  iterationNextToken?: string;
  totalNoticeCount?: number;
}

async function tedPost(body: Record<string, unknown>, beforeRequest?: () => Promise<void>): Promise<TedSearchResponse> {
  const res = await tedFetch(body, 30_000, beforeRequest);
  if (!res.ok) throw new Error(`TED_HTTP_${res.status}`);
  return (await res.json()) as TedSearchResponse;
}

/** 带退避的 POST：429/403/5xx/网络错误重试；其余状态原样交回由调用方判定（不误重试 400 语法错）。 */
async function tedFetch(
  body: Record<string, unknown>,
  timeoutMs = 30_000,
  beforeRequest?: () => Promise<void>,
): Promise<Response> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= MAX_RETRIES; attempt++) {
    await beforeRequest?.();
    try {
      const res = await fetch(SEARCH_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Accept: 'application/json',
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      if ((res.status === 429 || res.status === 403 || res.status >= 500) && attempt < MAX_RETRIES) {
        const retryAfter = Number(res.headers.get('retry-after'));
        await sleep(Number.isFinite(retryAfter) && retryAfter > 0 ? retryAfter * 1000 : backoff(attempt));
        continue;
      }
      return res;
    } catch (err) {
      lastErr = err;
      if (attempt === MAX_RETRIES) throw err;
      await sleep(backoff(attempt));
    }
  }
  throw lastErr;
}

// ── 值解包工具（缺键当 null；多语言 eng 优先）──────────────────────────────────

const LANG_PREFERENCE = ['eng', 'en'];

function asStringArray(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v)) return v.filter((x) => x != null).map((x) => String(x));
  if (typeof v === 'string') return [v];
  if (typeof v === 'number' || typeof v === 'boolean') return [String(v)];
  return [];
}

/** 多语言对象 `{lang: string[] | string}` → eng 优先解包；plain 数组/标量原样成数组。 */
function unpackMultilang(v: unknown): string[] {
  if (v == null) return [];
  if (Array.isArray(v) || typeof v === 'string') return asStringArray(v);
  if (typeof v === 'object') {
    const obj = v as Record<string, unknown>;
    const keys = Object.keys(obj);
    if (!keys.length) return [];
    const key = LANG_PREFERENCE.find((k) => k in obj) ?? keys[0];
    return asStringArray(obj[key]);
  }
  return [];
}

/** 标量字段取首值（多语言对象取 eng 优先首项）。 */
function firstString(v: unknown): string | undefined {
  const arr = typeof v === 'object' && v !== null && !Array.isArray(v) ? unpackMultilang(v) : asStringArray(v);
  const val = arr[0]?.trim();
  return val || undefined;
}

/** 数值字段取首个有限非负数（支持 number / string / 数组包装）。 */
function firstNumber(v: unknown): number | undefined {
  const candidates = Array.isArray(v) ? v : [v];
  for (const item of candidates) {
    if (typeof item === 'number' && Number.isFinite(item) && item >= 0) return item;
    if (typeof item === 'string' && item.trim()) {
      const parsed = Number(item.trim());
      if (Number.isFinite(parsed) && parsed >= 0) return parsed;
    }
  }
  return undefined;
}

function dedupeNonEmpty(values: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const v of values) {
    const trimmed = v.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function backoff(attempt: number): number {
  return 1000 * 2 ** attempt; // 1s, 2s
}
function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}
