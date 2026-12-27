import { countryHintQuery, recordSearxMarketStatus, searxMarketLanguage } from './search-market-wire';
import type { SearchMarket } from '../discovery/search-localization';
/**
 * SearXNG 客户端（自托管元搜索，发现层的公共底座）。
 * 用户已在 SearXNG 启用 84 个引擎、覆盖 general/news/map/science/it/social/files
 * 等分类——这个客户端把这些查询能力参数化，供多种发现工具复用。
 *
 * 仅内网调用（limiter off，勿对外暴露）。
 */

import { acquisitionFailure, startAcquisitionCall, withoutAcquisitionObservation } from '../runtime/acquisition-call-observation';
import { lookup } from 'node:dns/promises';
import { requestDiscoverySourceJson, type DiscoverySourceDispatch } from './discovery-v3-source-http';
import type { ResolvedAddress } from './net-guard';
import type { ObserveDomainLookupPhase } from '../runtime/domain-lookup-timing';
import { isTerminalExternalActionPolicyDenied } from '../tools/tool-contract';

export type SearxCategory =
  | 'general'
  | 'news'
  | 'map'
  | 'science'
  | 'it'
  | 'social media'
  | 'files'
  | 'images'
  | 'videos';

export interface SearxQuery {
  q: string;
  market?: SearchMarket;
  summaryDomain?: string;
  categories?: SearxCategory[];
  engines?: string[]; // 指定单/多引擎，如 ['wikidata'] / ['openstreetmap']
  language?: string; // 'en' | 'de' | 'zh' ...
  timeRange?: 'day' | 'week' | 'month' | 'year'; // 新闻信号常用
  pageno?: number;
  safesearch?: 0 | 1 | 2;
  /** 可选：向 SearXNG 传递单次查询秒级上限（`?timeout_limit=`），避免客户端取消后容器阻塞线程空等。 */
  timeoutLimitSec?: number;
}

export interface SearxResult {
  url: string;
  title: string;
  content?: string;
  engine?: string;
  engines?: string[];
  publishedDate?: string | null;
  // wikidata/结构化引擎可能带的附加字段
  attributes?: { label: string; value: string }[];
  latitude?: number;
  longitude?: number;
}

export type SearxUnresponsiveEngine = readonly [engine: string, reason: string];

export interface SearxResponse {
  results: SearxResult[];
  suggestions: string[];
  infoboxes: unknown[];
  numberOfResults: number;
  unresponsiveEngines?: SearxUnresponsiveEngine[];
}

/**
 * 默认通用搜索必须在线的主力网页引擎（与当前线上启用的主力通用网页引擎一致）。
 * 运行时优先读取环境变量 `SEARXNG_REQUIRED_GENERAL_ENGINES`（逗号分隔）；未配置或为空时使用此默认值。
 * 调用方显式传 `query.engines` 时以传入列表为准。
 */
export const SEARXNG_REQUIRED_GENERAL_ENGINES: readonly string[] = Object.freeze(['yandex']);

export function resolveSearxRequiredGeneralEngines(
  env: NodeJS.ProcessEnv = process.env,
): readonly string[] {
  const raw = env.SEARXNG_REQUIRED_GENERAL_ENGINES;
  if (typeof raw !== 'string') return SEARXNG_REQUIRED_GENERAL_ENGINES;
  const parsed: string[] = [];
  const seen = new Set<string>();
  for (const part of raw.split(',')) {
    const normalized = part.trim().toLowerCase();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    parsed.push(normalized);
  }
  return parsed.length > 0 ? Object.freeze(parsed) : SEARXNG_REQUIRED_GENERAL_ENGINES;
}

export type SearxngUnavailableKind = 'suspended' | 'transient' | 'unavailable';

export class SearxngLookupUnavailable extends Error {
  readonly code: 'SEARXNG_UPSTREAM_SUSPENDED' | 'SEARXNG_UPSTREAM_TRANSIENT' | 'SEARXNG_UNAVAILABLE';
  // Keep metadata in private slots so execution-control-error's plain-failure classifier accepts this Error.
  readonly #kind: SearxngUnavailableKind;
  readonly #upstreamReason?: string;
  readonly #unresponsiveEngines?: readonly SearxUnresponsiveEngine[];

  constructor(
    message: string,
    options: {
      kind?: SearxngUnavailableKind;
      upstreamReason?: string;
      unresponsiveEngines?: readonly SearxUnresponsiveEngine[];
    } = {},
  ) {
    super(message);
    this.name = 'SearxngLookupUnavailable';
    const kind = options.kind ?? 'unavailable';
    this.#kind = kind;
    this.#upstreamReason = options.upstreamReason;
    this.#unresponsiveEngines = options.unresponsiveEngines;
    this.code =
      kind === 'suspended'
        ? 'SEARXNG_UPSTREAM_SUSPENDED'
        : kind === 'transient'
          ? 'SEARXNG_UPSTREAM_TRANSIENT'
          : 'SEARXNG_UNAVAILABLE';
  }

  get kind(): SearxngUnavailableKind {
    return this.#kind;
  }

  get upstreamReason(): string | undefined {
    return this.#upstreamReason;
  }

  get unresponsiveEngines(): readonly SearxUnresponsiveEngine[] | undefined {
    return this.#unresponsiveEngines;
  }
}

const SUSPENDED_UPSTREAM_REASON_RE =
  /too many requests|access denied|captcha|suspended|forbidden|\b(?:403|429)\b/iu;

export function parseSearxUnresponsiveEngines(raw: unknown): SearxUnresponsiveEngine[] {
  if (!Array.isArray(raw)) return [];
  const out: SearxUnresponsiveEngine[] = [];
  for (const entry of raw) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [eng, reason] = entry;
    if (typeof eng !== 'string' || !eng.trim()) continue;
    out.push([eng.trim().toLowerCase(), typeof reason === 'string' ? reason.trim() : 'unresponsive']);
  }
  return out;
}

export function evaluateSearxRequiredEngines(
  query: Pick<SearxQuery, 'engines' | 'categories'>,
  resultCount: number,
  unresponsiveEngines: readonly SearxUnresponsiveEngine[],
  env: NodeJS.ProcessEnv = process.env,
): void {
  if (unresponsiveEngines.length === 0) return;
  if (!query.engines?.length && query.categories?.length && !query.categories.includes('general')) {
    return;
  }
  const required = query.engines?.length
    ? query.engines.map((e) => e.trim().toLowerCase()).filter(Boolean)
    : resolveSearxRequiredGeneralEngines(env);
  if (required.length === 0) return;
  const byEngine = new Map<string, string>();
  for (const [eng, reason] of unresponsiveEngines) {
    if (!byEngine.has(eng)) byEngine.set(eng, reason);
  }
  const hitRequired = required
    .filter((eng) => byEngine.has(eng))
    .map((eng): SearxUnresponsiveEngine => [eng, byEngine.get(eng)!]);
  if (hitRequired.length === 0) return;

  if (resultCount > 0) {
    console.warn('[searxng] required engine unresponsive with non-empty results', {
      requiredUnresponsive: hitRequired.map(([eng, reason]) => `${eng}:${reason}`),
      resultCount,
      categories: query.categories ?? ['general'],
    });
    return;
  }

  if (hitRequired.length < required.length) return;
  const isSuspended = hitRequired.some(([, reason]) => SUSPENDED_UPSTREAM_REASON_RE.test(reason));
  const kind: SearxngUnavailableKind = isSuspended ? 'suspended' : 'transient';
  const reasonSummary = hitRequired.map(([eng, reason]) => `${eng}: ${reason || 'unresponsive'}`).join('; ');
  throw new SearxngLookupUnavailable(`searxng upstream ${kind} (${reasonSummary})`, {
    kind,
    upstreamReason: reasonSummary,
    unresponsiveEngines,
  });
}

import {
  positiveIntEnv,
  TenantConcurrencySemaphore,
} from '../runtime/tenant-concurrency-semaphore';

let searxngSemaphore: TenantConcurrencySemaphore | undefined;

export function getSearxngTenantSemaphore(): TenantConcurrencySemaphore {
  searxngSemaphore ??= new TenantConcurrencySemaphore({
    name: 'searxng',
    perTenantLimit: positiveIntEnv(process.env, 'SEARXNG_MAX_CONCURRENT_PER_TENANT', 4, 32),
    globalLimit: positiveIntEnv(process.env, 'SEARXNG_MAX_CONCURRENT_GLOBAL', 16, 128),
    acquireTimeoutMs: 30_000,
  });
  return searxngSemaphore;
}

function baseUrl(): string {
  return process.env.SEARXNG_URL ?? 'http://localhost:8081';
}

function searchParams(query: SearxQuery): URLSearchParams {
  const q = query.market && !query.summaryDomain ? countryHintQuery(query.q, query.market, 1_000) : query.q;
  const params = new URLSearchParams({ q, format: 'json' });
  if (query.categories?.length) params.set('categories', query.categories.join(','));
  if (query.engines?.length) params.set('engines', query.engines.join(','));
  params.set('language', query.market ? searxMarketLanguage(query.market) : query.language ?? 'en');
  if (query.timeRange) params.set('time_range', query.timeRange);
  if (query.pageno && query.pageno > 1) params.set('pageno', String(query.pageno));
  params.set('safesearch', String(query.safesearch ?? 0));
  if (
    typeof query.timeoutLimitSec === 'number' &&
    Number.isFinite(query.timeoutLimitSec) &&
    query.timeoutLimitSec > 0
  ) {
    params.set('timeout_limit', String(query.timeoutLimitSec));
  }
  return params;
}

/** The service header attests timed engines. JSON can also attest hits or engine errors. */
function observeSearxEngines(
  results: readonly (SearxResult & { engines?: unknown })[],
  failures: readonly SearxUnresponsiveEngine[],
  header: string | undefined,
): void {
  const timings = new Map<string, number>();
  for (const metric of header?.split(',').slice(0, 256) ?? []) {
    const match = /^total_[0-9]+_([a-z0-9 _-]{1,48});dur=([0-9]+(?:\.[0-9]+)?)$/iu.exec(metric.trim());
    if (match && Number.isFinite(Number(match[2]))) timings.set(match[1]!.toLowerCase(), Number(match[2]));
  }
  const hits = new Set<string>();
  for (const result of results) {
    if (typeof result?.url !== 'string' || !result.url) continue;
    const engines: unknown[] = [result.engine, ...(Array.isArray(result.engines) ? result.engines : [])];
    for (const engine of engines) {
      if (typeof engine === 'string' && /^[a-z0-9][a-z0-9 _-]{0,47}$/iu.test(engine)) hits.add(engine.toLowerCase());
    }
  }
  const failed = new Map(failures.filter(([engine]) => /^[a-z0-9][a-z0-9 _-]{0,47}$/iu.test(engine)));
  for (const engine of new Set([...timings.keys(), ...hits, ...failed.keys()])) {
    const error = failed.get(engine);
    const outcome = hits.has(engine) ? 'results'
      : error ? (/timeout|timed out/iu.test(error) ? 'timeout' : 'error') : 'empty';
    startAcquisitionCall('search_engine', `searxng/${engine}`)?.(outcome, undefined, timings.get(engine));
  }
}

/** 一次 SearXNG JSON 搜索。失败抛错（由调用方决定容错）。 */
export async function searxSearch(
  query: SearxQuery,
  timeoutMs = 30_000,
  workspaceId?: string,
  semaphore: TenantConcurrencySemaphore = getSearxngTenantSemaphore(),
  signal?: AbortSignal,
  observeLookup?: ObserveDomainLookupPhase,
  strictResponse = false,
  beforeRequest?: () => Promise<void>,
): Promise<SearxResponse> {
  const params = searchParams(query);

  observeLookup?.('adapterQueue');
  return semaphore.withTenantSlot(workspaceId, async () => {
    signal?.throwIfAborted();
    // The broker's check predates this tenant queue and any previous page.
    if (beforeRequest) {
      await beforeRequest();
      signal?.throwIfAborted();
    }
    observeLookup?.('searxng');
    let json: Partial<SearxResponse> & { unresponsive_engines?: unknown };
    const timeout = AbortSignal.timeout(timeoutMs);
    const finish = startAcquisitionCall('search', 'searxng');
    let serverTiming: string | undefined;
    try {
      if (query.market) recordSearxMarketStatus(query.market);
      const res = await fetch(`${baseUrl()}/search?${params.toString()}`, {
        signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        headers: { Accept: 'application/json' },
      });
      serverTiming = res.headers.get('server-timing') ?? undefined;
      if (!res.ok) {
        if (res.status === 403 || res.status === 429) {
          void res.body?.cancel().catch(() => undefined);
          throw new SearxngLookupUnavailable(`searxng ${res.status}`, {
            kind: 'suspended',
            upstreamReason: `http_${res.status}`,
          });
        }
        if (res.status === 502 || res.status === 503 || res.status === 504) {
          void res.body?.cancel().catch(() => undefined);
          throw new SearxngLookupUnavailable(`searxng ${res.status}`, {
            kind: 'transient',
            upstreamReason: `http_${res.status}`,
          });
        }
        if (observeLookup) {
          void res.body?.cancel().catch(() => undefined);
          throw new SearxngLookupUnavailable(`searxng ${res.status}`);
        }
        throw new Error(`searxng ${res.status}: ${(await res.text()).slice(0, 200)}`);
      }
      json = await res.json() as Partial<SearxResponse> & { unresponsive_engines?: unknown };
      if ((observeLookup || strictResponse) && !Array.isArray(json?.results)) throw new SearxngLookupUnavailable('searxng invalid response');
    } catch (error) {
      finish?.(acquisitionFailure(error, signal?.aborted ? signal : timeout));
      signal?.throwIfAborted();
      if (error instanceof SearxngLookupUnavailable) throw error;
      if (timeout.aborted) {
        throw new SearxngLookupUnavailable('searxng request timeout', {
          kind: 'transient',
          upstreamReason: 'request_timeout',
        });
      }
      if (!observeLookup) throw error;
      throw new SearxngLookupUnavailable('searxng transport or response failed');
    }
    const results = Array.isArray(json.results) ? json.results : [];
    const unresponsiveEngines = parseSearxUnresponsiveEngines(json.unresponsive_engines);
    if (finish) {
      observeSearxEngines(results, unresponsiveEngines, serverTiming);
      const hasResults = results.some(result => typeof result?.url === 'string' && result.url.length > 0);
      finish(hasResults ? 'results' : unresponsiveEngines.length || !Array.isArray(json.results) ? 'error' : 'empty');
    }
    evaluateSearxRequiredEngines(query, results.length, unresponsiveEngines);
    if (!signal?.aborted) observeLookup?.('local');
    return {
      results,
      suggestions: json.suggestions ?? [],
      infoboxes: json.infoboxes ?? [],
      numberOfResults: json.numberOfResults ?? results.length,
      ...(unresponsiveEngines.length ? { unresponsiveEngines } : {}),
    };
  }, signal);
}

export async function checkSearxSearchHealth(): Promise<{ healthy: boolean; detail: string }> {
  try {
    const response = await withoutAcquisitionObservation(() =>
      searxSearch({ q: 'test', language: 'en' }, 8000, undefined, undefined, undefined, undefined, true),
    );
    const healthy = response.results.some(result => typeof result?.url === 'string' && result.url.length > 0);
    const detail = healthy ? 'results' : response.unresponsiveEngines?.length || response.results.length ? 'error' : 'empty';
    return { healthy, detail };
  } catch {
    return { healthy: false, detail: 'error' };
  }
}

export const SEARXNG_NATIVE_TIMEOUT_MS = 30_000;

/** Fetch an explicit page through the fixed, operator-configured SearXNG service. */
export async function searxSearchPageNative(
  query: SearxQuery,
  workspaceId: string,
  dispatch: DiscoverySourceDispatch,
): Promise<SearxResult[]> {
  const page = query.pageno ?? 1;
  if (!query.q.trim() || query.q.length > 1_000 || !Number.isSafeInteger(page) || page < 1 || page > 20) {
    throw new Error('SEARXNG_NATIVE_QUERY_INVALID');
  }
  const endpoint = new URL(baseUrl());
  if ((endpoint.protocol !== 'http:' && endpoint.protocol !== 'https:') || endpoint.username || endpoint.password ||
      endpoint.search || endpoint.hash || endpoint.hostname.startsWith('[')) {
    throw new Error('SEARXNG_NATIVE_ENDPOINT_INVALID');
  }
  endpoint.pathname = `${endpoint.pathname.replace(/\/$/u, '')}/search`;
  endpoint.search = searchParams(query).toString();
  return getSearxngTenantSemaphore().withTenantSlot(workspaceId, async () => {
    let finish: ReturnType<typeof startAcquisitionCall>;
    let serverTiming: string | undefined;
    const observedDispatch: DiscoverySourceDispatch = send => dispatch(signal => {
      finish = startAcquisitionCall('search', 'searxng');
      if (query.market) recordSearxMarketStatus(query.market);
      return send(signal);
    });
    const json = await requestDiscoverySourceJson<Partial<SearxResponse> & { unresponsive_engines?: unknown }>(endpoint, {
      source: 'SEARXNG', timeoutMs: SEARXNG_NATIVE_TIMEOUT_MS, headers: { Accept: 'application/json' },
    }, observedDispatch, async (url) => {
      // The private endpoint is deployment configuration. Query input contributes only URL parameters.
      if (url !== endpoint.href) throw new Error('SEARXNG_NATIVE_ENDPOINT_INVALID');
      const resolved = await lookup(endpoint.hostname, { all: true, verbatim: true });
      const addresses = resolved.flatMap<ResolvedAddress>(({ address, family }) => family === 4 || family === 6
        ? [{ address, family }] : []);
      const pin = addresses[0];
      if (!pin) throw new Error('SEARXNG_NATIVE_ENDPOINT_UNRESOLVED');
      return { url: endpoint, addresses, ip: pin.address, family: pin.family };
    }, headers => { serverTiming = headers['server-timing']; }).catch((error: unknown) => {
      finish?.(acquisitionFailure(error));
      throw error;
    });
    if (!Array.isArray(json.results)) {
      finish?.('error');
      throw new Error('SEARXNG_NATIVE_RESPONSE_INVALID');
    }
    const seen = new Set<string>();
    const deduped = json.results.filter((result) => {
      if (typeof result?.url !== 'string' || seen.has(result.url)) return false;
      seen.add(result.url);
      return true;
    });
    const unresponsiveEngines = parseSearxUnresponsiveEngines(json.unresponsive_engines);
    if (finish) {
      observeSearxEngines(json.results, unresponsiveEngines, serverTiming);
      finish(deduped.length ? 'results' : unresponsiveEngines.length ? 'error' : 'empty');
    }
    evaluateSearxRequiredEngines(query, deduped.length, unresponsiveEngines);
    return deduped;
  });
}

import {
  classifySearxngCooldownReason,
  executeWithSearxngFallback,
  type SearxngFallbackDeps,
  type SearxngFallbackResult,
} from './searxng-fallback';

/**
 * 便捷：多页拉取（分页），用于需要更多候选的发现查询。
 * pages=2 通常够；每页 SearXNG 已聚合多引擎结果。
 * 首页触发 403/429/5xx 限流或封禁错误时显式抛出，便于上层冷却切换至 Serper/Exa；
 * 后续翻页失败保持返回已得结果的容错语义。
 */
export async function searxSearchPaged(
  query: SearxQuery,
  pages = 1,
  timeoutMs = 30_000,
  workspaceId?: string,
  signal?: AbortSignal,
  observeLookup?: ObserveDomainLookupPhase,
  beforeRequest?: () => Promise<void>,
): Promise<SearxResult[]> {
  const out: SearxResult[] = [];
  const seen = new Set<string>();
  for (let p = 1; p <= pages; p++) {
    let resp: SearxResponse;
    try {
      resp = await searxSearch({ ...query, pageno: p }, timeoutMs, workspaceId, undefined, signal, observeLookup, false, beforeRequest);
    } catch (error) {
      signal?.throwIfAborted();
      if (isTerminalExternalActionPolicyDenied(error)) throw error;
      if (
        p === 1 &&
        out.length === 0 &&
        (observeLookup || error instanceof SearxngLookupUnavailable || classifySearxngCooldownReason(error) !== null)
      ) {
        throw error;
      }
      break; // 某页失败则停止翻页，返回已得
    }
    for (const r of resp.results) {
      if (observeLookup && typeof r?.url !== 'string') continue;
      if (!seen.has(r.url)) {
        seen.add(r.url);
        out.push(r);
      }
    }
    if (!resp.results.length) break;
  }
  return out;
}

/** 带 403/429 冷却与 Serper/Exa 自动兜底的分页搜索入口。 */
export async function searxSearchPagedWithFallback(
  query: SearxQuery,
  pages = 1,
  timeoutMs = 30_000,
  deps: SearxngFallbackDeps = {},
): Promise<SearxngFallbackResult> {
  return executeWithSearxngFallback(
    () => searxSearchPaged(query, pages, timeoutMs),
    query,
    { pages, ...deps },
  );
}
