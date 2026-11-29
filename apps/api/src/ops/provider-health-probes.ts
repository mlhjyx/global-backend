/**
 * Wave 4 I5：只读、有界超时（5 秒）、零密钥泄露的外部供应商余额与存活探针。
 *
 * 仅覆盖具备受批准只读余额/存活接口的供应商：
 * - millionverifier: GET /api/v3/credits
 * - emailable: GET /v1/account（仅取数值额度，严禁读取或返回 owner_email 等 PII）
 * - prospeo: GET /account-information（仅取剩余额度数值，不透出账号信息）
 * - new_api: GET /v1/models（仅校验存活与可用模型数量）
 * - crawl4ai: GET /health（自托管抓取存活检查）
 */

import type { ProviderProbeStatus } from './provider-health.types';

export const DEFAULT_PROVIDER_PROBE_TIMEOUT_MS = 5_000;
export const MAX_PROVIDER_PROBE_BODY_BYTES = 64 * 1024;

export interface ProviderProbeResult {
  readonly probeStatus: ProviderProbeStatus;
  readonly latencyMs: number | null;
  readonly httpStatus: number | null;
  readonly remainingCredits: number | null;
  readonly remainingUnit: 'credits' | 'calls' | null;
  readonly availableModelsCount: number | null;
  readonly errorCode: string | null;
  readonly detail: string;
}

export type ProviderProbeFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

interface ProbeContext {
  readonly env: NodeJS.ProcessEnv;
  readonly fetchImpl: ProviderProbeFetch;
  readonly timeoutMs: number;
}

/** 脱敏任何可能携带密钥或查询参数的错误文本，确保返回值与日志中永不泄露凭据。 */
export function sanitizeProbeText(
  raw: string,
  secrets: readonly (string | null | undefined)[],
): string {
  let clean = raw;
  for (const secret of secrets) {
    const trimmed = secret?.trim();
    if (trimmed && trimmed.length >= 3) {
      clean = clean.split(trimmed).join('[REDACTED]');
    }
  }
  clean = clean.replace(/([?&](?:api|api_key|key|token|secret)=)[^&\s]+/giu, '$1[REDACTED]');
  clean = clean.replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]+/giu, '$1[REDACTED]');
  clean = clean.replace(/(X-KEY[:\s]+)[^\s,:;]+/giu, '$1[REDACTED]');
  return clean.slice(0, 180);
}

function parseFiniteNonNegativeNumber(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) {
    return value;
  }
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (!trimmed) return null;
    const parsed = Number(trimmed);
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

function readBoundedTimeoutMs(env: NodeJS.ProcessEnv): number {
  const raw = Number.parseInt(env.PROVIDER_HEALTH_PROBE_TIMEOUT_MS ?? '', 10);
  return Number.isInteger(raw) && raw >= 500 && raw <= 10_000
    ? raw
    : DEFAULT_PROVIDER_PROBE_TIMEOUT_MS;
}

function trimTrailingSlashes(value: string): string {
  let end = value.length;
  while (end > 0 && value.charCodeAt(end - 1) === 47) {
    end -= 1;
  }
  return value.slice(0, end);
}

function normalizeHttpOrigin(rawUrl: string | undefined, fallback: string): string | null {
  const candidate = (rawUrl ?? '').trim() || fallback;
  try {
    const parsed = new URL(candidate);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (parsed.username || parsed.password) return null;
    return trimTrailingSlashes(candidate);
  } catch {
    return null;
  }
}

function buildServiceHostGatewayBase(env: NodeJS.ProcessEnv): string | null {
  const host = env.MODEL_GATEWAY_SERVICE_HOST?.trim();
  if (!host) return null;
  const scheme =
    (env.MODEL_GATEWAY_SERVICE_SCHEME ?? 'http').trim().toLowerCase() === 'https'
      ? 'https'
      : 'http';
  const portRaw = Number.parseInt(env.MODEL_GATEWAY_SERVICE_PORT ?? '3000', 10);
  const port = Number.isInteger(portRaw) && portRaw >= 1 && portRaw <= 65535 ? portRaw : 3000;
  const rawPath = env.MODEL_GATEWAY_SERVICE_PATH?.trim() || '/v1';
  const path = rawPath.startsWith('/') ? rawPath : `/${rawPath}`;
  return normalizeHttpOrigin(`${scheme}://${host}:${port}${path}`, '');
}

export function resolveNewApiModelsUrl(env: NodeJS.ProcessEnv): string | null {
  const explicit = env.MODEL_GATEWAY_URL?.trim();
  const base = explicit
    ? normalizeHttpOrigin(explicit, '')
    : buildServiceHostGatewayBase(env) ??
      (env.MODEL_GATEWAY_FALLBACK_URL?.trim()
        ? normalizeHttpOrigin(env.MODEL_GATEWAY_FALLBACK_URL.trim(), '')
        : null);
  if (!base) return null;
  return base.endsWith('/v1') ? `${base}/models` : `${base}/v1/models`;
}

async function readBoundedText(response: Response): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, MAX_PROVIDER_PROBE_BODY_BYTES);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < MAX_PROVIDER_PROBE_BODY_BYTES) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = MAX_PROVIDER_PROBE_BODY_BYTES - total;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function classifyHttpFailure(status: number): {
  errorCode: string;
  probeStatus: ProviderProbeStatus;
  detail: string;
} {
  if (status === 402) {
    return { errorCode: 'http_402', probeStatus: 'error', detail: '上游返回 HTTP 402（额度耗尽或账单欠费）' };
  }
  if (status === 401 || status === 403) {
    return { errorCode: `http_${status}`, probeStatus: 'error', detail: `上游返回 HTTP ${status}（凭据无效或无权访问）` };
  }
  if (status === 429) {
    return { errorCode: 'http_429', probeStatus: 'degraded', detail: '上游返回 HTTP 429（触发频率限制）' };
  }
  if (status >= 500) {
    return { errorCode: `http_${status}`, probeStatus: 'error', detail: `上游返回 HTTP ${status}（服务端异常）` };
  }
  return { errorCode: `http_${status}`, probeStatus: 'error', detail: `上游返回 HTTP ${status}` };
}

function makeProbeResult(
  patch: Partial<ProviderProbeResult> & Pick<ProviderProbeResult, 'probeStatus' | 'detail'>,
): ProviderProbeResult {
  return {
    latencyMs: null,
    httpStatus: null,
    remainingCredits: null,
    remainingUnit: null,
    availableModelsCount: null,
    errorCode: null,
    ...patch,
  };
}

async function runBoundedGet(input: {
  url: string;
  headers?: Record<string, string>;
  timeoutMs: number;
  secrets: readonly (string | null | undefined)[];
  fetchImpl: ProviderProbeFetch;
}): Promise<
  | { ok: true; status: number; latencyMs: number; text: string; json: unknown }
  | { ok: false; result: ProviderProbeResult }
> {
  const startedAt = Date.now();
  let response: Response;
  try {
    response = await input.fetchImpl(input.url, {
      method: 'GET',
      redirect: 'error',
      ...(input.headers ? { headers: input.headers } : {}),
      signal: AbortSignal.timeout(input.timeoutMs),
    });
  } catch (error) {
    const latencyMs = Date.now() - startedAt;
    const isTimeout =
      error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');
    const safeMsg = sanitizeProbeText(
      error instanceof Error ? error.message : String(error),
      input.secrets,
    );
    return {
      ok: false,
      result: makeProbeResult({
        probeStatus: 'error',
        latencyMs,
        errorCode: isTimeout ? 'timeout' : 'network_error',
        detail: isTimeout
          ? `探针请求超时（>${input.timeoutMs}ms）`
          : `探针网络异常：${safeMsg || '连接失败'}`,
      }),
    };
  }

  const latencyMs = Date.now() - startedAt;
  if (!response.ok) {
    const failure = classifyHttpFailure(response.status);
    return {
      ok: false,
      result: makeProbeResult({
        probeStatus: failure.probeStatus,
        latencyMs,
        httpStatus: response.status,
        errorCode: failure.errorCode,
        detail: failure.detail,
      }),
    };
  }

  let text: string;
  try {
    text = await readBoundedText(response);
  } catch {
    return {
      ok: false,
      result: makeProbeResult({
        probeStatus: 'error',
        latencyMs,
        httpStatus: response.status,
        errorCode: 'read_error',
        detail: '读取探针响应体失败',
      }),
    };
  }

  let json: unknown;
  try {
    json = text.trim() ? JSON.parse(text) : null;
  } catch {
    json = null;
  }
  return { ok: true, status: response.status, latencyMs, text, json };
}

function parseMillionVerifierCredits(json: unknown, text: string): number | null {
  if (typeof json === 'number' || typeof json === 'string') {
    return parseFiniteNonNegativeNumber(json);
  }
  if (json && typeof json === 'object') {
    const body = json as Record<string, unknown>;
    return (
      parseFiniteNonNegativeNumber(body.credits) ??
      parseFiniteNonNegativeNumber(body.remaining_credits) ??
      parseFiniteNonNegativeNumber(body.balance)
    );
  }
  return parseFiniteNonNegativeNumber(text);
}

function parseEmailableCredits(json: unknown): number | null {
  if (!json || typeof json !== 'object') return null;
  const body = json as Record<string, unknown>;
  return (
    parseFiniteNonNegativeNumber(body.available_credits) ??
    parseFiniteNonNegativeNumber(body.credits)
  );
}

function parseProspeoCredits(json: unknown): { credits: number | null; errorCode: string | null } {
  if (!json || typeof json !== 'object') {
    return { credits: null, errorCode: 'malformed_response' };
  }
  const body = json as Record<string, unknown>;
  if (body.error === true) {
    const code = typeof body.error_code === 'string' ? body.error_code.toLowerCase() : 'provider_error';
    return { credits: null, errorCode: code };
  }
  const nested =
    body.response && typeof body.response === 'object'
      ? (body.response as Record<string, unknown>)
      : body;
  const credits =
    parseFiniteNonNegativeNumber(nested.remaining_credits) ??
    parseFiniteNonNegativeNumber(nested.credits) ??
    parseFiniteNonNegativeNumber(body.remaining_credits);
  return { credits, errorCode: credits === null ? 'malformed_response' : null };
}

async function probeMillionVerifier(ctx: ProbeContext): Promise<ProviderProbeResult> {
  const apiKey = ctx.env.MILLIONVERIFIER_API_KEY?.trim() || null;
  if (!apiKey) return makeProbeResult({ probeStatus: 'skipped_unconfigured', errorCode: 'unconfigured', detail: '未配置 MILLIONVERIFIER_API_KEY' });
  const base = normalizeHttpOrigin(ctx.env.MILLIONVERIFIER_BASE_URL, 'https://api.millionverifier.com');
  if (!base) return makeProbeResult({ probeStatus: 'error', errorCode: 'invalid_config', detail: 'MILLIONVERIFIER_BASE_URL 配置非法' });
  const url = new URL(`${base}/api/v3/credits`);
  url.searchParams.set('api', apiKey);
  const res = await runBoundedGet({ url: url.toString(), timeoutMs: ctx.timeoutMs, secrets: [apiKey], fetchImpl: ctx.fetchImpl });
  if (!res.ok) return res.result;
  const credits = parseMillionVerifierCredits(res.json, res.text);
  if (credits === null) {
    return makeProbeResult({ probeStatus: 'error', latencyMs: res.latencyMs, httpStatus: res.status, errorCode: 'malformed_response', detail: 'MillionVerifier 余额响应格式异常' });
  }
  return makeProbeResult({
    probeStatus: 'ok',
    latencyMs: res.latencyMs,
    httpStatus: res.status,
    remainingCredits: credits,
    remainingUnit: 'credits',
    detail: `实时余额探测正常（剩余 ${Math.floor(credits)} 额度）`,
  });
}

async function probeEmailable(ctx: ProbeContext): Promise<ProviderProbeResult> {
  const apiKey = ctx.env.EMAILABLE_API_KEY?.trim() || null;
  if (!apiKey) return makeProbeResult({ probeStatus: 'skipped_unconfigured', errorCode: 'unconfigured', detail: '未配置 EMAILABLE_API_KEY' });
  const base = normalizeHttpOrigin(ctx.env.EMAILABLE_BASE_URL, 'https://api.emailable.com');
  if (!base) return makeProbeResult({ probeStatus: 'error', errorCode: 'invalid_config', detail: 'EMAILABLE_BASE_URL 配置非法' });
  const url = new URL(`${base}/v1/account`);
  url.searchParams.set('api_key', apiKey);
  const res = await runBoundedGet({ url: url.toString(), timeoutMs: ctx.timeoutMs, secrets: [apiKey], fetchImpl: ctx.fetchImpl });
  if (!res.ok) return res.result;
  const credits = parseEmailableCredits(res.json);
  if (credits === null) {
    return makeProbeResult({ probeStatus: 'error', latencyMs: res.latencyMs, httpStatus: res.status, errorCode: 'malformed_response', detail: 'Emailable 账户余额响应格式异常' });
  }
  return makeProbeResult({
    probeStatus: 'ok',
    latencyMs: res.latencyMs,
    httpStatus: res.status,
    remainingCredits: credits,
    remainingUnit: 'credits',
    detail: `实时余额探测正常（剩余 ${Math.floor(credits)} 额度）`,
  });
}

async function probeProspeo(ctx: ProbeContext): Promise<ProviderProbeResult> {
  const apiKey = ctx.env.PROSPEO_API_KEY?.trim() || null;
  if (!apiKey) return makeProbeResult({ probeStatus: 'skipped_unconfigured', errorCode: 'unconfigured', detail: '未配置 PROSPEO_API_KEY' });
  const base = normalizeHttpOrigin(ctx.env.PROSPEO_BASE_URL, 'https://api.prospeo.io');
  if (!base) return makeProbeResult({ probeStatus: 'error', errorCode: 'invalid_config', detail: 'PROSPEO_BASE_URL 配置非法' });
  const res = await runBoundedGet({
    url: `${base}/account-information`,
    headers: { 'x-key': apiKey },
    timeoutMs: ctx.timeoutMs,
    secrets: [apiKey],
    fetchImpl: ctx.fetchImpl,
  });
  if (!res.ok) return res.result;
  const parsed = parseProspeoCredits(res.json);
  if (parsed.credits === null) {
    return makeProbeResult({
      probeStatus: 'error',
      latencyMs: res.latencyMs,
      httpStatus: res.status,
      errorCode: parsed.errorCode ?? 'malformed_response',
      detail: `Prospeo 账户探测失败（${parsed.errorCode ?? '响应格式异常'}）`,
    });
  }
  return makeProbeResult({
    probeStatus: 'ok',
    latencyMs: res.latencyMs,
    httpStatus: res.status,
    remainingCredits: parsed.credits,
    remainingUnit: 'credits',
    detail: `实时余额探测正常（剩余 ${Math.floor(parsed.credits)} 额度）`,
  });
}

async function probeNewApi(ctx: ProbeContext): Promise<ProviderProbeResult> {
  const apiKey = ctx.env.MODEL_GATEWAY_KEY?.trim() || null;
  const modelsUrl = resolveNewApiModelsUrl(ctx.env);
  if (!apiKey || !modelsUrl) {
    return makeProbeResult({ probeStatus: 'skipped_unconfigured', errorCode: 'unconfigured', detail: '未完整配置 MODEL_GATEWAY_URL / MODEL_GATEWAY_KEY' });
  }
  const res = await runBoundedGet({
    url: modelsUrl,
    headers: { authorization: `Bearer ${apiKey}` },
    timeoutMs: ctx.timeoutMs,
    secrets: [apiKey],
    fetchImpl: ctx.fetchImpl,
  });
  if (!res.ok) return res.result;
  const body = res.json && typeof res.json === 'object' ? (res.json as Record<string, unknown>) : null;
  const models = Array.isArray(body?.data) ? body.data.length : null;
  if (models === null) {
    return makeProbeResult({ probeStatus: 'error', latencyMs: res.latencyMs, httpStatus: res.status, errorCode: 'malformed_response', detail: 'New API /v1/models 响应格式异常' });
  }
  return makeProbeResult({
    probeStatus: models > 0 ? 'ok' : 'degraded',
    latencyMs: res.latencyMs,
    httpStatus: res.status,
    availableModelsCount: models,
    errorCode: models > 0 ? null : 'no_models_available',
    detail: models > 0 ? `模型网关存活正常，当前可用模型 ${models} 个` : '模型网关可达但返回 0 个可用模型',
  });
}

async function probeCrawl4ai(ctx: ProbeContext): Promise<ProviderProbeResult> {
  const configuredCrawlerUrl = ctx.env.CRAWLER_URL?.trim() || ctx.env.CRAWL4AI_URL?.trim();
  const base = normalizeHttpOrigin(configuredCrawlerUrl, 'http://localhost:11235');
  if (!base) return makeProbeResult({ probeStatus: 'error', errorCode: 'invalid_config', detail: 'CRAWLER_URL / CRAWL4AI_URL 配置非法' });
  const token = ctx.env.CRAWLER_TOKEN?.trim() || null;
  const res = await runBoundedGet({
    url: `${base}/health`,
    headers: token ? { authorization: `Bearer ${token}` } : undefined,
    timeoutMs: ctx.timeoutMs,
    secrets: [token],
    fetchImpl: ctx.fetchImpl,
  });
  if (!res.ok) return res.result;
  return makeProbeResult({
    probeStatus: 'ok',
    latencyMs: res.latencyMs,
    httpStatus: res.status,
    detail: 'Crawl4AI 网页抓取服务存活正常',
  });
}

const PROBE_HANDLERS: Readonly<Record<string, (ctx: ProbeContext) => Promise<ProviderProbeResult>>> = {
  millionverifier: probeMillionVerifier,
  emailable: probeEmailable,
  prospeo: probeProspeo,
  new_api: probeNewApi,
  crawl4ai: probeCrawl4ai,
};

/** 针对单个已启用且已配置的供应商执行只读探针。 */
export async function executeProviderHealthProbe(input: {
  providerKey: string;
  env?: NodeJS.ProcessEnv;
  fetchImpl?: ProviderProbeFetch;
}): Promise<ProviderProbeResult> {
  const env = input.env ?? process.env;
  const ctx: ProbeContext = {
    env,
    fetchImpl: input.fetchImpl ?? fetch,
    timeoutMs: readBoundedTimeoutMs(env),
  };
  const handler = PROBE_HANDLERS[input.providerKey];
  if (!handler) {
    return makeProbeResult({
      probeStatus: 'unsupported',
      detail: '该供应商无公开只读余额接口，依据 24 小时调用遥测与熔断状态评估',
    });
  }
  return handler(ctx);
}
