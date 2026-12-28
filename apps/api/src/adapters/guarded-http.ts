import { X509Certificate } from 'node:crypto';
import { invalidateHttpScope, leasePublicHttpAgent, poolableHeaders, type PublicHttpScope } from './public-http-pool';
import { observationDomain, observeAcquisitionCall } from '../runtime/acquisition-call-observation';
import {
  request as httpRequest,
  type ClientRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type RequestOptions,
} from 'node:http';
import { request as httpsRequest, type RequestOptions as HttpsRequestOptions } from 'node:https';
import type { Socket } from 'node:net';
import { TLSSocket, type SecureContext } from 'node:tls';
import {
  EgressBlockedError,
  resolvePublicHttpUrl,
  type PinnedPublicUrl,
  type PublicUrlResolver } from './url-guard';
import {
  decodeHttpTextWithCharset,
  decompressHttpBody,
} from './bounded-fetch-response';
import {
  AIA_MIN_CALLER_BUDGET_MS,
  forgetHostAiaBinding,
  getDefaultTlsAiaCache,
  isMissingIssuerTlsError,
  isTlsAiaFetchEnabled,
  lookupHostAiaBinding,
  maybeLogTlsAiaMetricsSummary,
  rememberHostAiaBinding,
  resolveMissingIntermediateWithLeafForTarget,
  type AiaRedisClient,
  type TlsAiaCache,
} from './tls/aia-intermediate-fetcher';
import {
  getPublicWebSecureContextWithExtraIntermediates,
  getPublicWebTlsTrustStore,
  refreshPublicWebTlsTrustStoreIfNeeded,
  type PublicWebTlsTrustStore,
} from './tls/public-web-tls-context';
import { PLATFORM_PUBLIC_HTTP_RESPONSE_MAX_BYTES } from '../platform-authority/platform-execution-contract';
import { isAdmissibleSameSiteRedirect } from './same-site-redirect';

export { EgressBlockedError } from './url-guard';
export type { PinnedPublicUrl, PublicUrlResolver } from './url-guard';

/** Around one actual transport and its bounded response read, not a preflight counter. */
export type DispatchPhysicalWire = <T>(execute: (signal?: AbortSignal) => Promise<T>) => Promise<T>;

export interface PublicHttpWireTiming {
  dnsMs: number;
  tcpMs: number | null;
  tlsMs: number | null;
  ttfbMs: number;
  totalMs: number;
  reused: boolean;
}

export interface PublicHttpResponse {
  status: number;
  ok: boolean;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
  finalUrl: string;
}

/** Per-hop wall-clock ceiling, response body included, for every Tool and workflow activity. */
export const PUBLIC_HTTP_TIMEOUT_MAX_MS = 30_000;
/**
 * Per-hop ceiling an owner-run operator download may ask for (the official sanctions lists are
 * 25-30 MB and the dev host's route to them is slow). No Tool input reaches it.
 */
export const PUBLIC_HTTP_OPERATOR_TIMEOUT_MAX_MS = 1_800_000;

export interface PublicHttpRequestOptions {
  method?: 'GET' | 'HEAD' | 'POST';
  headers?: Record<string, string>;
  /** Bounded request body for POST (controlled API providers only; redirects are never followed for POST). */
  body?: string | Buffer;
  /** Per-hop deadline; clamped to [100 ms, PUBLIC_HTTP_TIMEOUT_MAX_MS]. */
  timeoutMs?: number;
  /**
   * Owner-run operator downloads only, never a Tool, provider or activity: replaces timeoutMs
   * and may exceed PUBLIC_HTTP_TIMEOUT_MAX_MS, clamped to PUBLIC_HTTP_OPERATOR_TIMEOUT_MAX_MS.
   */
  operatorTimeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /**
   * Bounded prefix read mode (e.g. pre-render redirect probe): ignores declared
   * `Content-Length` exceeding `maxBytes` and stops reading after `maxBytes` bytes
   * instead of throwing `response_too_large`, closing the socket without pooling.
   */
  truncateBodyAtMaxBytes?: boolean;
  /** Only the first GET /robots.txt may discard a 404 HTML error page. */
  skipRobots404Body?: boolean;
  /**
   * 强制使用独立短连接（`agent: false`），禁止复用任何 keep-alive 连接池 socket
   * （供第二档浏览器身份请求与刚发过 GlobalBot 请求的连接物理隔离）。
   */
  disableConnectionPool?: boolean;
}

interface PinnedHttpResult {
  status: number;
  headers: Record<string, string>;
  body: Buffer;
  text: string;
}

// Node 22 http.request forwards these net connection options at runtime；当前仓库的
// @types/node 版本尚未把它们暴露在 RequestOptions 上，故在本地交叉类型补齐。
type HappyEyeballsRequestOptions = (RequestOptions & HttpsRequestOptions) & {
  autoSelectFamily: boolean;
  autoSelectFamilyAttemptTimeout: number;
};

export interface PublicWebTlsDependencies {
  readonly trustStore?: PublicWebTlsTrustStore;
  readonly aiaEnabled?: boolean;
  readonly aiaCache?: TlsAiaCache;
  readonly aiaResolver?: PublicUrlResolver;
  readonly aiaRedis?: AiaRedisClient;
  readonly now?: () => number;
}

export type PinnedHttpExecutor = (
  target: PinnedPublicUrl,
  options: Required<Omit<PublicHttpRequestOptions, 'headers' | 'operatorTimeoutMs' | 'body'>> & {
    headers: Record<string, string>;
    body?: Buffer;
    scope?: PublicHttpScope;
    onTiming?: (timing: Omit<PublicHttpWireTiming, 'dnsMs'>) => void;
    signal?: AbortSignal;
    tls?: PublicWebTlsDependencies;
  },
) => Promise<PinnedHttpResult>;

export interface PublicHttpRedirectDirective {
  robotsWaitMs?: number;
  /** Optional HTTPS rewrite for a same-site `http://` redirect target (no plain HTTP fallback). */
  rewriteUrl?: string;
}

export interface PublicHttpRedirectContext {
  readonly status: number;
  readonly fromUrl: string;
}

export interface PublicHttpDependencies {
  scope?: PublicHttpScope;
  onTiming?: (timing: PublicHttpWireTiming) => void;
  beforeRedirect?: (
    nextUrl: string,
    context?: PublicHttpRedirectContext,
  ) => Promise<void | PublicHttpRedirectDirective>;
  signal?: AbortSignal;
  resolver?: PublicUrlResolver;
  executePinned?: PinnedHttpExecutor;
  tls?: PublicWebTlsDependencies;
  /** Acquisition suppression admission, rechecked before DNS and every wire hop. */
  authorizeExternalAction?: () => Promise<boolean>;
  /** Exact one-shot fence/counter immediately before every pinned wire. */
  beforePhysicalWire?: () => Promise<void>;
  dispatchPhysicalWire?: DispatchPhysicalWire;
}

export class ExternalHttpActionDeniedError extends Error {
  readonly decision = 'suppression_action_gate';

  constructor(options?: { cause?: unknown }) {
    super('external action denied: suppression_action_gate', options);
    this.name = 'ExternalHttpActionDeniedError';
  }
}

export class ExternalHttpPhysicalWireDeniedError extends Error {
  readonly decision = 'physical_wire_gate';

  constructor(options?: { cause?: unknown }) {
    super('external physical wire denied', options);
    this.name = 'ExternalHttpPhysicalWireDeniedError';
  }
}

export function isExternalHttpPhysicalWireDeniedError(
  error: unknown,
): boolean {
  return error instanceof ExternalHttpPhysicalWireDeniedError || Boolean(
    error && typeof error === 'object' &&
      (error as { name?: unknown }).name === 'ExternalHttpPhysicalWireDeniedError',
  );
}

async function assertExternalHttpActionAuthorized(authorizeExternalAction?: () => Promise<boolean>, signal?: AbortSignal): Promise<void> {
  signal?.throwIfAborted();
  if (!authorizeExternalAction) return;
  try {
    const allowed = await authorizeExternalAction();
    signal?.throwIfAborted();
    if (allowed === true) return;
  } catch (cause) {
    signal?.throwIfAborted();
    throw new ExternalHttpActionDeniedError({ cause });
  }
  throw new ExternalHttpActionDeniedError();
}

async function assertPhysicalWireAuthorized(
  beforePhysicalWire?: () => Promise<void>,
): Promise<void> {
  if (!beforePhysicalWire) return;
  try {
    await beforePhysicalWire();
  } catch (cause) {
    throw new ExternalHttpPhysicalWireDeniedError({ cause });
  }
}

/**
 * Errors Node raised on a pinned socket, TLS session or HTTP parser: the site itself dropped the
 * connection. Membership is by identity and the error object is left as it is, so every caller
 * that does not ask still classifies it exactly as before (a raw Node error fails closed).
 */
const PUBLIC_HTTP_TRANSPORT_FAILURES = new WeakSet<object>();

export function isPublicHttpTransportFailure(error: unknown): boolean {
  return typeof error === 'object' && error !== null && PUBLIC_HTTP_TRANSPORT_FAILURES.has(error);
}

function normalizeHeaders(headers: IncomingHttpHeaders): Record<string, string> {
  const normalized: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers)) {
    if (typeof value === 'string') normalized[name] = value;
    else if (Array.isArray(value)) normalized[name] = value.join(', ');
  }
  return normalized;
}

const CROSS_ORIGIN_SAFE_REDIRECT_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'accept-language',
  'accept-encoding',
  'user-agent',
]);

/**
 * 同可注册域 HTTPS 跳转时允许保留的无凭据标准浏览器导航头（规格 §2.5（3）第 2 条）：
 * 防止 `https://裸域/ -> 301 https://www.<域>/` 丢失 `Sec-CH-UA*` / `Sec-Fetch-*` 被静态 WAF 误拒，
 * 同时继续严格剥离 `authorization`、`cookie` 及一切自定义头。
 */
const SAME_SITE_HTTPS_REDIRECT_SAFE_HEADERS: ReadonlySet<string> = new Set([
  ...CROSS_ORIGIN_SAFE_REDIRECT_HEADERS,
  'sec-ch-ua',
  'sec-ch-ua-mobile',
  'sec-ch-ua-platform',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'upgrade-insecure-requests',
]);

function filterCrossOriginRedirectHeaders(
  headers: Record<string, string>,
  fromUrl: URL,
  toUrl: URL,
): Record<string, string> {
  const preserveBrowserNavHeaders =
    fromUrl.protocol === 'https:' &&
    toUrl.protocol === 'https:' &&
    isAdmissibleSameSiteRedirect(fromUrl, toUrl);
  const allowed = preserveBrowserNavHeaders
    ? SAME_SITE_HTTPS_REDIRECT_SAFE_HEADERS
    : CROSS_ORIGIN_SAFE_REDIRECT_HEADERS;
  return Object.fromEntries(
    Object.entries(headers).filter(([name]) => allowed.has(name.toLowerCase())),
  );
}

function sanitizeRequestHeaders(headers: Record<string, string> | undefined): Record<string, string> {
  const result: Record<string, string> = {};
  for (const [name, value] of Object.entries(headers ?? {})) {
    const lower = name.toLowerCase();
    if (['host', 'connection', 'proxy-authorization', 'proxy-connection'].includes(lower)) continue;
    result[name] = value;
  }
  return result;
}

function executePinnedHttpOnce(
  target: PinnedPublicUrl,
  options: Parameters<PinnedHttpExecutor>[1],
  secureContext: SecureContext | undefined,
  disablePool: boolean,
  onVerifiedPeerLeaf?: (peerLeafFingerprint256: string | undefined) => void,
): Promise<PinnedHttpResult> {
  return new Promise<PinnedHttpResult>((resolve, reject) => {
    let settled = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let deadlineError: Error | undefined;
    let request: ClientRequest | undefined;
    let activeResponse: IncomingMessage | undefined;
    const lease = disablePool
      ? undefined
      : leasePublicHttpAgent(
          options.scope,
          target,
          options.method,
          options.headers,
          secureContext,
        );
    const start = performance.now();
    let assignedAt = start;
    let connectedAt: number | undefined;
    let securedAt: number | undefined;
    let headersAt = start;
    const connect = () => { connectedAt = performance.now(); };
    const secure = () => { securedAt = performance.now(); };
    const attachedSockets = new Set<Socket>();

    const detach = () => {
      for (const socket of attachedSockets) {
        socket.off('error', finishTransportReject);
        socket.off('connect', connect);
        socket.off('secureConnect', secure);
      }
    };
    const teardown = () => {
      if (
        activeResponse &&
        !activeResponse.destroyed &&
        typeof activeResponse.destroy === 'function'
      ) {
        try {
          activeResponse.destroy();
        } catch {
          /* ignore teardown error after settlement */
        }
      }
      if (request && !request.destroyed && typeof request.destroy === 'function') {
        try {
          request.destroy();
        } catch {
          /* ignore teardown error after settlement */
        }
      }
      for (const socket of attachedSockets) {
        if (!socket.destroyed && typeof socket.destroy === 'function') {
          try {
            socket.destroy();
          } catch {
            /* ignore teardown error after settlement */
          }
        }
      }
    };

    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      try {
        teardown();
      } finally {
        detach();
        lease?.release(false);
        reject(error);
      }
    };

    const finishResolve = (value: PinnedHttpResult, reusable = true) => {
      if (settled) return;
      settled = true;
      if (deadline) clearTimeout(deadline);
      const reused = request?.reusedSocket === true;
      let peerLeafFp: string | undefined;
      if (target.url.protocol === 'https:' && onVerifiedPeerLeaf) {
        const activeSocket = request?.socket;
        if (activeSocket instanceof TLSSocket) {
          try {
            peerLeafFp = activeSocket.getPeerX509Certificate()?.fingerprint256;
          } catch {
            peerLeafFp = undefined;
          }
        }
      }
      if (!reusable) {
        try {
          teardown();
        } finally {
          detach();
          lease?.release(false);
        }
      } else {
        detach();
        lease?.release(true);
      }
      if (target.url.protocol === 'https:' && onVerifiedPeerLeaf) {
        try {
          onVerifiedPeerLeaf(peerLeafFp);
        } catch {
          /* Peer leaf hook is observational/cache-maintenance only. */
        }
      }
      const timing = { reused, tcpMs: reused ? 0 : connectedAt === undefined ? null : connectedAt - assignedAt,
        tlsMs: target.url.protocol !== 'https:' || reused ? 0 : securedAt === undefined || connectedAt === undefined ? null : securedAt - connectedAt,
        ttfbMs: headersAt - start, totalMs: performance.now() - start };
      resolve(value);
      try { options.onTiming?.(timing); } catch { /* Instrumentation is observational. */ }
    };

    const finishTransportReject = (error: unknown) => {
      if (settled) return;
      const err = error instanceof Error ? error : new Error(String(error));
      if (err !== deadlineError) PUBLIC_HTTP_TRANSPORT_FAILURES.add(err);
      finishReject(err);
    };

    const attachSocket = (socket: Socket) => {
      if (attachedSockets.has(socket)) return;
      attachedSockets.add(socket);
      assignedAt = performance.now();
      socket.once('connect', connect);
      socket.once('secureConnect', secure);
      socket.on('error', finishTransportReject);
      if (settled && !socket.destroyed) {
        socket.destroy();
      }
    };

    const isHttps = target.url.protocol === 'https:';
    const requestOptions: HappyEyeballsRequestOptions = {
      protocol: target.url.protocol,
      hostname: target.url.hostname,
      port: target.url.port || undefined,
      path: `${target.url.pathname}${target.url.search}`,
      method: options.method,
      headers: options.headers,
      ...(options.signal ? { signal: options.signal } : {}),
      agent: lease?.agent ?? false,
      ...(isHttps
        ? {
            rejectUnauthorized: true,
            ...(secureContext ? { secureContext } : {}),
          }
        : {}),
      // 强制 Node 取回完整的已验证地址集并做 Happy Eyeballs；不会回到系统 DNS。
      autoSelectFamily: true,
      autoSelectFamilyAttemptTimeout: 250,
      // Host/SNI 保持原域名，但 socket 只连接守卫返回的 pin，关闭 DNS rebinding/TOCTOU。
      lookup: (_hostname, lookupOptions, callback) => {
        // Node 22 的 autoSelectFamily 会以 all=true 请求地址数组；两种 callback 形状都必须
        // 返回同一个已 pin 的地址，不能退回系统解析。
        // 必须像原生 dns.lookup 一样通过 process.nextTick 异步回调：若同步回调，无 IPv6 路由时
        // 单族 IPv6 目标会在 tls.connect() 内部同步触发 ENETUNREACH 并先 destroy TLSSocket
        // （将 _handle 置 null），随后 tls.connect() 调用 setServername() 立即抛 TypeError，
        // 导致孤儿 TLSSocket 在下一 tick 发出未捕获 'error' 事件击穿进程。
        const pinnedAddresses = target.addresses.map((entry) => ({ ...entry }));
        process.nextTick(() => {
          if (settled || request?.destroyed || options.signal?.aborted) return;
          if (typeof lookupOptions === 'object' && lookupOptions.all) {
            const callbackAll = callback as unknown as (
              error: NodeJS.ErrnoException | null,
              addresses: { address: string; family: number }[],
            ) => void;
            callbackAll(null, pinnedAddresses);
            return;
          }
          const callbackOne = callback as unknown as (
            error: NodeJS.ErrnoException | null,
            address: string,
            family: number,
          ) => void;
          callbackOne(null, target.ip, target.family);
        });
      },
    };

    try {
      request = (target.url.protocol === 'https:' ? httpsRequest : httpRequest)(requestOptions, (response) => {
        headersAt = performance.now();
        activeResponse = response;
        if (settled) {
          if (!response.destroyed) response.destroy();
          return;
        }
        // The robots classifier uses status and headers alone for a 404. Never
        // pool a connection with an unread response, or truncate actual rules.
        if (options.skipRobots404Body && response.statusCode === 404 &&
            response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() === 'text/html' &&
            response.headers['retry-after'] === undefined && response.headers['www-authenticate'] === undefined &&
            response.headers['content-encoding'] === undefined) {
          finishResolve({ status: 404, headers: normalizeHeaders(response.headers), body: Buffer.alloc(0), text: '' }, false);
          return;
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let truncated = false;
        const contentLength = Number(response.headers['content-length'] ?? 0);
        if (!options.truncateBodyAtMaxBytes && Number.isFinite(contentLength) && contentLength > options.maxBytes) {
          finishReject(new EgressBlockedError('response_too_large'));
          return;
        }
        const resolveResponse = () => {
          const headers = normalizeHeaders(response.headers);
          const rawBody = options.method === 'HEAD' ? Buffer.alloc(0) : Buffer.concat(chunks);
          let body: Buffer;
          if (truncated) {
            body = rawBody;
          } else {
            try {
              body = decompressHttpBody(rawBody, headers['content-encoding'], options.maxBytes);
            } catch (error) {
              finishReject(error instanceof Error ? error : new EgressBlockedError('invalid_content_encoding'));
              return;
            }
          }
          finishResolve(
            {
              status: response.statusCode ?? 0,
              headers,
              body,
              text: truncated ? '' : decodeHttpTextWithCharset(body, headers['content-type']),
            },
            !truncated,
          );
        };
        response.on('error', (error: unknown) => {
          if (settled) return;
          const errCode =
            error && typeof error === 'object' ? (error as { code?: unknown }).code : undefined;
          const errMsg = error instanceof Error ? error.message : String(error);
          if (
            options.truncateBodyAtMaxBytes &&
            (response.aborted || errMsg === 'aborted' || errCode === 'ECONNRESET')
          ) {
            truncated = true;
            resolveResponse();
            return;
          }
          finishTransportReject(error);
        });
        response.on('data', (chunk: Buffer | string) => {
          if (settled) return;
          const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
          if (options.truncateBodyAtMaxBytes) {
            if (options.method !== 'HEAD') {
              const remaining = options.maxBytes - size;
              if (remaining > 0) {
                chunks.push(buffer.length <= remaining ? buffer : buffer.subarray(0, remaining));
              }
            }
            size += buffer.length;
            if (size >= options.maxBytes) {
              truncated = true;
              resolveResponse();
            }
            return;
          }
          size += buffer.length;
          if (size > options.maxBytes) {
            finishReject(new EgressBlockedError('response_too_large'));
            return;
          }
          if (options.method !== 'HEAD') chunks.push(buffer);
        });
        response.once('end', () => {
          if (settled) return;
          resolveResponse();
        });
        response.once('close', () => {
          if (settled) return;
          if (options.truncateBodyAtMaxBytes && !response.complete) {
            truncated = true;
            resolveResponse();
          }
        });
      });

      request.on('error', finishTransportReject);
      request.on('socket', attachSocket);
      if (request.socket) {
        attachSocket(request.socket);
      }

      // request.setTimeout 只是 socket 空闲超时；慢速端可定期吐 1 字节无限续命。
      // 用墙钟 deadline 给整次响应（含 body）设硬上限。
      deadline = setTimeout(() => {
        deadlineError = new Error('public_http_timeout');
        finishReject(deadlineError);
      }, options.timeoutMs);

      if (options.body !== undefined) {
        request.end(options.body);
      } else {
        request.end();
      }
    } catch (error) {
      finishTransportReject(error);
    }
  });
}

const executePinnedHttp: PinnedHttpExecutor = async (target, options) => {
  const isHttps = target.url.protocol === 'https:';
  const nowMs = options.tls?.now ? options.tls.now() : Date.now();
  const trustStore = isHttps ? (options.tls?.trustStore ?? getPublicWebTlsTrustStore(nowMs)) : undefined;
  if (trustStore) {
    refreshPublicWebTlsTrustStoreIfNeeded(trustStore, nowMs);
  }
  const aiaEnabled = isHttps && (options.tls?.aiaEnabled ?? isTlsAiaFetchEnabled());
  const aiaCache = options.tls?.aiaCache ?? getDefaultTlsAiaCache();
  const deadlineAt = Date.now() + options.timeoutMs;

  let initialSecureContext = trustStore?.baseSecureContext;
  let rememberedBinding: ReturnType<typeof lookupHostAiaBinding>;
  if (isHttps && trustStore && aiaEnabled) {
    const binding = lookupHostAiaBinding(aiaCache, target, nowMs);
    if (binding) {
      try {
        const cachedIntermediate = new X509Certificate(binding.intermediatePem);
        initialSecureContext = getPublicWebSecureContextWithExtraIntermediates(
          [cachedIntermediate],
          trustStore,
          nowMs,
        );
        rememberedBinding = binding;
      } catch {
        // Bound intermediate expired or no longer chains to the refreshed trust store.
        forgetHostAiaBinding(aiaCache, target);
      }
    }
  }

  try {
    return await executePinnedHttpOnce(
      target,
      options,
      initialSecureContext,
      options.disableConnectionPool === true,
      rememberedBinding
        ? (peerLeafFp) => {
            if (peerLeafFp && peerLeafFp !== rememberedBinding.leafFingerprint256) {
              // Server rotated its leaf certificate; drop the old host+leaf binding.
              forgetHostAiaBinding(aiaCache, target);
              return;
            }
            aiaCache.metrics.hostContextCacheHits += 1;
            maybeLogTlsAiaMetricsSummary(aiaCache, nowMs);
          }
        : undefined,
    );
  } catch (error) {
    if (rememberedBinding) {
      forgetHostAiaBinding(aiaCache, target);
    }
    if (!isHttps || !trustStore || !isMissingIssuerTlsError(error) || !aiaEnabled) {
      throw error;
    }

    const remainingBeforeAia = deadlineAt - Date.now();
    if (remainingBeforeAia < AIA_MIN_CALLER_BUDGET_MS || options.signal?.aborted) {
      if (!options.signal?.aborted) {
        aiaCache.metrics.skippedShortBudgetCount += 1;
        maybeLogTlsAiaMetricsSummary(
          aiaCache,
          options.tls?.now ? options.tls.now() : Date.now(),
        );
      }
      throw error;
    }

    const resolved = await resolveMissingIntermediateWithLeafForTarget(target, {
      timeoutMs: remainingBeforeAia,
      signal: options.signal,
      trustStore,
      aiaEnabled,
      aiaCache,
      aiaResolver: options.tls?.aiaResolver,
      aiaRedis: options.tls?.aiaRedis,
      now: options.tls?.now,
    });
    if (!resolved) {
      throw error;
    }

    const remainingForRetry = deadlineAt - Date.now();
    if (remainingForRetry <= 100 || options.signal?.aborted) {
      throw error;
    }

    const retryNowMs = options.tls?.now ? options.tls.now() : Date.now();
    const augmentedContext = getPublicWebSecureContextWithExtraIntermediates(
      [resolved.intermediate],
      trustStore,
      retryNowMs,
    );
    const retryResult = await executePinnedHttpOnce(
      target,
      { ...options, timeoutMs: remainingForRetry },
      augmentedContext,
      options.disableConnectionPool === true,
    );
    rememberHostAiaBinding(
      aiaCache,
      target,
      resolved.leafFingerprint256,
      resolved.leafValidToMs,
      resolved.intermediate,
      retryNowMs,
    );
    return retryResult;
  }
};

/**
 * 只访问公网 URL 的 GET/HEAD/POST：初始 URL 与每一跳 redirect 均重新解析校验，实际连接固定到
 * 当次校验 IP；响应流按字节上限中止，避免 robots/sitemap 响应先撑爆内存再 slice。
 * POST 永不跟随 redirect。
 */
export async function requestPublicHttp(
  raw: string,
  options: PublicHttpRequestOptions = {},
  dependencies: PublicHttpDependencies = {},
): Promise<PublicHttpResponse> {
  const method = options.method ?? 'GET';
  const bodyBuffer =
    options.body === undefined
      ? undefined
      : Buffer.isBuffer(options.body)
        ? options.body
        : Buffer.from(options.body, 'utf8');
  if (bodyBuffer !== undefined && method !== 'POST') {
    throw new EgressBlockedError('body_requires_post');
  }
  const sanitizedHeaders = sanitizeRequestHeaders(options.headers);
  if (
    bodyBuffer !== undefined &&
    !Object.keys(sanitizedHeaders).some((name) => name.toLowerCase() === 'content-length')
  ) {
    sanitizedHeaders['content-length'] = String(bodyBuffer.byteLength);
  }
  const effective = {
    method,
    headers: sanitizedHeaders,
    ...(bodyBuffer !== undefined ? { body: bodyBuffer } : {}),
    timeoutMs: options.operatorTimeoutMs === undefined
      ? Math.min(Math.max(options.timeoutMs ?? 15_000, 100), PUBLIC_HTTP_TIMEOUT_MAX_MS)
      : Math.min(Math.max(options.operatorTimeoutMs, 100), PUBLIC_HTTP_OPERATOR_TIMEOUT_MAX_MS),
    maxBytes: Math.min(
      Math.max(options.maxBytes ?? 1_000_000, 1),
      PLATFORM_PUBLIC_HTTP_RESPONSE_MAX_BYTES,
    ),
    maxRedirects: method === 'POST' ? 0 : Math.min(Math.max(options.maxRedirects ?? 3, 0), 5),
    truncateBodyAtMaxBytes: options.truncateBodyAtMaxBytes === true,
    disableConnectionPool: options.disableConnectionPool === true,
  };
  const resolver = dependencies.resolver ?? resolvePublicHttpUrl;
  const execute = dependencies.executePinned ?? executePinnedHttp;
  let scope =
    !effective.disableConnectionPool && poolableHeaders(options.headers)
      ? dependencies.scope
      : undefined;
  let current = raw;
  let currentHeaders = effective.headers;

  let overallDeadlineAt = Date.now() + effective.timeoutMs;
  for (let hop = 0; hop <= effective.maxRedirects; hop++) {
    const hopTimeoutMs = hop === 0 ? effective.timeoutMs : overallDeadlineAt - Date.now();
    if (hopTimeoutMs <= 0) {
      throw new Error('public_http_timeout');
    }
    dependencies.signal?.throwIfAborted();
    let dnsMs: number;
    let target: PinnedPublicUrl;
    try {
      await assertExternalHttpActionAuthorized(dependencies.authorizeExternalAction, dependencies.signal);
      const resolveStarted = performance.now();
      target = await resolver(current);
      dnsMs = performance.now() - resolveStarted;
      await assertExternalHttpActionAuthorized(dependencies.authorizeExternalAction, dependencies.signal);
      await assertPhysicalWireAuthorized(dependencies.beforePhysicalWire);
    } catch (error) {
      invalidateHttpScope(scope);
      throw error;
    }
    const executePhysicalWire = (wireSignal?: AbortSignal) => {
      const signal = wireSignal && dependencies.signal
        ? AbortSignal.any([wireSignal, dependencies.signal]) : wireSignal ?? dependencies.signal;
      signal?.throwIfAborted();
      const remaining = overallDeadlineAt - Date.now();
      if (remaining <= 0) throw new Error('public_http_timeout');
      return observeAcquisitionCall('fetch', 'guarded_http', () => execute(target, {
        ...effective,
        skipRobots404Body: options.skipRobots404Body === true && method === 'GET' && hop === 0 &&
          target.url.pathname === '/robots.txt' && !target.url.search,
        timeoutMs: remaining,
        scope,
        onTiming: dependencies.onTiming ? t => dependencies.onTiming!({ ...t, dnsMs }) : undefined,
        headers: currentHeaders,
        ...(signal ? { signal } : {}),
        ...(dependencies.tls ? { tls: dependencies.tls } : {}),
      }), {
        domain: observationDomain(target.url.hostname),
        signal,
        status: result => result.status,
        outcome: result => result.status >= 400 ? 'error' : 'ok',
      });
    };
    const response = dependencies.dispatchPhysicalWire
      ? await dependencies.dispatchPhysicalWire(executePhysicalWire)
      : await executePhysicalWire();
    if (response.status < 300 || response.status >= 400) {
      return {
        ...response,
        ok: response.status >= 200 && response.status < 300,
        finalUrl: target.url.toString(),
      };
    }
    const location = response.headers.location;
    if (!location) {
      return { ...response, ok: false, finalUrl: target.url.toString() };
    }
    if (hop === effective.maxRedirects) {
      throw new EgressBlockedError('too_many_redirects');
    }
    const headersBeforeRedirect = currentHeaders;
    let nextUrlObj: URL;
    try {
      nextUrlObj = new URL(location, target.url);
      current = nextUrlObj.toString();
    } catch {
      throw new EgressBlockedError('invalid_redirect');
    }
    const redirectCheckStartedAt = Date.now();
    let directive: void | PublicHttpRedirectDirective;
    try {
      directive = await dependencies.beforeRedirect?.(current, {
        status: response.status,
        fromUrl: target.url.toString(),
      });
    } catch (error) {
      invalidateHttpScope(dependencies.scope);
      throw error;
    }
    let effectiveNextUrl = nextUrlObj;
    if (directive?.rewriteUrl && directive.rewriteUrl !== current) {
      try {
        effectiveNextUrl = new URL(directive.rewriteUrl);
        current = effectiveNextUrl.toString();
      } catch {
        throw new EgressBlockedError('invalid_redirect');
      }
    }
    if (effectiveNextUrl.origin !== target.url.origin) {
      scope = undefined;
      // 跨 origin 跳转严格剥离凭据（authorization/cookie）与自定义头；
      // 仅在同注册域 HTTPS 跳转时保留无凭据标准浏览器导航头（Sec-CH-UA* / Sec-Fetch-* / Upgrade-Insecure-Requests）。
      currentHeaders = filterCrossOriginRedirectHeaders(
        headersBeforeRedirect,
        target.url,
        effectiveNextUrl,
      );
    }
    if (
      directive &&
      typeof directive.robotsWaitMs === 'number' &&
      Number.isFinite(directive.robotsWaitMs) &&
      directive.robotsWaitMs > 0
    ) {
      // The caller still enforces a wall-clock deadline for robots plus page reads.
      overallDeadlineAt += Math.min(directive.robotsWaitMs, Math.max(0, Date.now() - redirectCheckStartedAt));
    }
  }

  throw new EgressBlockedError('too_many_redirects');
}
