import { Logger } from '@nestjs/common';
import Redis, { type RedisOptions } from 'ioredis';

/**
 * Single-Tenant Hard Technical Cost Circuit Breaker (I5 — Wave 2 Track B).
 *
 * Active EVEN WHEN `WALLET_BILLING_ENABLED=false`, `DISCOVERY_UNCAPPED=on`, or
 * `LEGACY_EXECUTION_BUDGET_MODE=bypass`.
 *
 * Design invariants:
 * - Enforces BOTH per-tenant UTC hourly AND UTC daily hard technical micro-USD ceilings
 *   BEFORE any billable LLM or enrichment/tool call is dispatched.
 * - Backed by Redis (`INCRBY` + `EXPIRE` integer micro-USD counters) so multi-container
 *   workers/API share the same ceiling, PLUS a synchronized process-local shadow ledger
 *   so Redis outages NEVER fail open on runaway loops.
 * - Configurable mode: `hard` (default, throws `TenantTechnicalCostCapExceededError`) vs
 *   `soft_warn` (logs + emits structured alert). Unrecognized modes fail closed to `hard`.
 */

export const TENANT_HARD_HOURLY_USD_CAP_ENV = 'TENANT_HARD_HOURLY_USD_CAP' as const;
export const TENANT_HARD_DAILY_USD_CAP_ENV = 'TENANT_HARD_DAILY_USD_CAP' as const;
export const TENANT_HARD_HOURLY_MICROUSD_CAP_ENV = 'TENANT_HARD_HOURLY_MICROUSD_CAP' as const;
export const TENANT_HARD_DAILY_MICROUSD_CAP_ENV = 'TENANT_HARD_DAILY_MICROUSD_CAP' as const;
export const TENANT_HARD_COST_BREAKER_MODE_ENV = 'TENANT_HARD_COST_BREAKER_MODE' as const;

export const DEFAULT_TENANT_HARD_HOURLY_USD_CAP = 25;
export const DEFAULT_TENANT_HARD_DAILY_USD_CAP = 100;
export const MICROUSD_PER_USD = 1_000_000;

const HOURLY_KEY_TTL_SECONDS = 2 * 3_600;
const DAILY_KEY_TTL_SECONDS = 48 * 3_600;
const KEY_PREFIX = 'tenant:hardcost:v1';
const REDIS_TIMEOUT_MS = 1_500;
const MAX_LOCAL_KEYS = 4_096;

export type TenantHardCostBreakerMode = 'hard' | 'soft_warn';
export type TenantHardCostWindow = 'hourly' | 'daily';

export interface TenantHardCostCapConfig {
  readonly hourlyCapMicrousd: number;
  readonly dailyCapMicrousd: number;
  readonly mode: TenantHardCostBreakerMode;
}

export interface TenantHardCostAlertEvent {
  readonly eventType: 'TenantTechnicalCostCapExceeded';
  readonly code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED';
  readonly mode: TenantHardCostBreakerMode;
  readonly workspaceId: string;
  readonly window: TenantHardCostWindow;
  readonly observedMicrousd: number;
  readonly estimatedMicrousd: number;
  readonly capMicrousd: number;
  readonly operation: string;
  readonly observedAt: string;
}

export interface TenantHardCostCheckResult {
  readonly allowed: boolean;
  readonly mode: TenantHardCostBreakerMode;
  readonly exceededWindow: TenantHardCostWindow | null;
  readonly hourlyObservedMicrousd: number;
  readonly dailyObservedMicrousd: number;
  readonly hourlyCapMicrousd: number;
  readonly dailyCapMicrousd: number;
}

export class TenantTechnicalCostCapExceededError extends Error {
  readonly code = 'TENANT_TECHNICAL_COST_CAP_EXCEEDED' as const;
  readonly statusCode = 429;

  constructor(
    public readonly workspaceId: string,
    public readonly window: TenantHardCostWindow,
    public readonly observedMicrousd: number,
    public readonly capMicrousd: number,
    public readonly operation: string,
  ) {
    super(
      `TENANT_TECHNICAL_COST_CAP_EXCEEDED: workspace=${workspaceId} window=${window} ` +
        `observed=$${(observedMicrousd / MICROUSD_PER_USD).toFixed(4)} cap=$${(capMicrousd / MICROUSD_PER_USD).toFixed(2)} op=${operation}`,
    );
    this.name = 'TenantTechnicalCostCapExceededError';
  }
}

export function isTenantTechnicalCostCapError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  if (error instanceof TenantTechnicalCostCapExceededError) return true;
  const rec = error as { code?: unknown; name?: unknown; cause?: unknown };
  if (rec.code === 'TENANT_TECHNICAL_COST_CAP_EXCEEDED') return true;
  if (rec.name === 'TenantTechnicalCostCapExceededError') return true;
  if (rec.cause && rec.cause !== error) return isTenantTechnicalCostCapError(rec.cause);
  return false;
}

function parsePositiveUsdToMicrousd(raw: string | undefined, fallbackUsd: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return Math.round(fallbackUsd * MICROUSD_PER_USD);
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) {
    return Math.round(fallbackUsd * MICROUSD_PER_USD);
  }
  return Math.max(1, Math.round(parsed * MICROUSD_PER_USD));
}

function parsePositiveMicrousd(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  if (!Number.isFinite(parsed) || parsed <= 0) return null;
  return Math.max(1, Math.trunc(parsed));
}

export function resolveTenantHardCostCapConfig(
  env: NodeJS.ProcessEnv = process.env,
): TenantHardCostCapConfig {
  const hourlyMicro =
    parsePositiveMicrousd(env[TENANT_HARD_HOURLY_MICROUSD_CAP_ENV]) ??
    parsePositiveUsdToMicrousd(env[TENANT_HARD_HOURLY_USD_CAP_ENV], DEFAULT_TENANT_HARD_HOURLY_USD_CAP);
  const dailyMicro =
    parsePositiveMicrousd(env[TENANT_HARD_DAILY_MICROUSD_CAP_ENV]) ??
    parsePositiveUsdToMicrousd(env[TENANT_HARD_DAILY_USD_CAP_ENV], DEFAULT_TENANT_HARD_DAILY_USD_CAP);
  const rawMode = env[TENANT_HARD_COST_BREAKER_MODE_ENV]?.trim().toLowerCase();
  const mode: TenantHardCostBreakerMode = rawMode === 'soft_warn' || rawMode === 'soft' ? 'soft_warn' : 'hard';
  return {
    hourlyCapMicrousd: hourlyMicro,
    dailyCapMicrousd: Math.max(dailyMicro, hourlyMicro),
    mode,
  };
}

export interface TenantHardCostRedisLike {
  mget(...keys: string[]): Promise<Array<string | null>>;
  incrby(key: string, increment: number): Promise<number>;
  expire(key: string, seconds: number): Promise<number>;
  connect?(): Promise<void>;
  on?(event: 'error', listener: () => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface TenantHardCostCounterStore {
  readBuckets(hourlyKey: string, dailyKey: string, nowMs: number): Promise<{ hourly: number; daily: number }>;
  incrementBuckets(
    hourlyKey: string,
    dailyKey: string,
    deltaMicrousd: number,
    nowMs: number,
  ): Promise<{ hourly: number; daily: number }>;
  close?(): Promise<void>;
}

export class InMemoryTenantCostCounterStore implements TenantHardCostCounterStore {
  private readonly buckets = new Map<string, { value: number; expiresAtMs: number }>();

  private readOne(key: string, nowMs: number): number {
    const entry = this.buckets.get(key);
    if (!entry) return 0;
    if (entry.expiresAtMs <= nowMs) {
      this.buckets.delete(key);
      return 0;
    }
    return entry.value;
  }

  private addOne(key: string, delta: number, ttlSeconds: number, nowMs: number): number {
    const current = this.readOne(key, nowMs);
    const next = current + delta;
    if (!this.buckets.has(key) && this.buckets.size >= MAX_LOCAL_KEYS) {
      const oldest = this.buckets.keys().next().value;
      if (oldest !== undefined) this.buckets.delete(oldest);
    }
    this.buckets.set(key, { value: next, expiresAtMs: nowMs + ttlSeconds * 1_000 });
    return next;
  }

  async readBuckets(hourlyKey: string, dailyKey: string, nowMs: number): Promise<{ hourly: number; daily: number }> {
    return {
      hourly: this.readOne(hourlyKey, nowMs),
      daily: this.readOne(dailyKey, nowMs),
    };
  }

  async incrementBuckets(
    hourlyKey: string,
    dailyKey: string,
    deltaMicrousd: number,
    nowMs: number,
  ): Promise<{ hourly: number; daily: number }> {
    return {
      hourly: this.addOne(hourlyKey, deltaMicrousd, HOURLY_KEY_TTL_SECONDS, nowMs),
      daily: this.addOne(dailyKey, deltaMicrousd, DAILY_KEY_TTL_SECONDS, nowMs),
    };
  }
}

export class RedisTenantCostCounterStore implements TenantHardCostCounterStore {
  constructor(private readonly client: TenantHardCostRedisLike) {}

  async readBuckets(hourlyKey: string, dailyKey: string): Promise<{ hourly: number; daily: number }> {
    const [rawHourly, rawDaily] = await this.client.mget(hourlyKey, dailyKey);
    const parse = (v: string | null | undefined) => {
      const n = Number(v ?? 0);
      return Number.isFinite(n) && n > 0 ? Math.trunc(n) : 0;
    };
    return { hourly: parse(rawHourly), daily: parse(rawDaily) };
  }

  async incrementBuckets(
    hourlyKey: string,
    dailyKey: string,
    deltaMicrousd: number,
  ): Promise<{ hourly: number; daily: number }> {
    const [hourly, daily] = await Promise.all([
      this.client.incrby(hourlyKey, deltaMicrousd),
      this.client.incrby(dailyKey, deltaMicrousd),
    ]);
    await Promise.all([
      this.client.expire(hourlyKey, HOURLY_KEY_TTL_SECONDS).catch(() => undefined),
      this.client.expire(dailyKey, DAILY_KEY_TTL_SECONDS).catch(() => undefined),
    ]);
    return { hourly, daily };
  }

  async close(): Promise<void> {
    if (this.client.quit) {
      await this.client.quit().catch(() => {
        this.client.disconnect?.();
      });
    } else {
      this.client.disconnect?.();
    }
  }
}

export interface TenantHardCostBreakerOptions {
  readonly config?: Partial<TenantHardCostCapConfig>;
  readonly store?: TenantHardCostCounterStore;
  readonly shadowStore?: TenantHardCostCounterStore;
  readonly now?: () => Date;
  readonly onAlert?: (event: TenantHardCostAlertEvent) => void | Promise<void>;
  /** When true, a Redis read failure trips closed rather than falling back to local shadow. Default false (shadow protects runaway loops). */
  readonly failClosedOnStoreError?: boolean;
}

function bucketKeys(workspaceId: string, now: Date): { hourlyKey: string; dailyKey: string } {
  const iso = now.toISOString();
  const day = iso.slice(0, 10).replace(/-/gu, '');
  const hour = `${day}${iso.slice(11, 13)}`;
  const ws = workspaceId.trim().toLowerCase();
  return {
    hourlyKey: `${KEY_PREFIX}:h:${ws}:${hour}`,
    dailyKey: `${KEY_PREFIX}:d:${ws}:${day}`,
  };
}

export class TenantHardCostBreaker {
  private readonly logger = new Logger('TenantHardCostBreaker');
  private readonly config: TenantHardCostCapConfig;
  private readonly store: TenantHardCostCounterStore;
  private readonly shadowStore: TenantHardCostCounterStore;
  private readonly now: () => Date;
  private readonly failClosedOnStoreError: boolean;
  private readonly onAlert?: (event: TenantHardCostAlertEvent) => void | Promise<void>;

  constructor(options: TenantHardCostBreakerOptions = {}) {
    const defaults = resolveTenantHardCostCapConfig();
    this.config = {
      hourlyCapMicrousd: options.config?.hourlyCapMicrousd ?? defaults.hourlyCapMicrousd,
      dailyCapMicrousd: options.config?.dailyCapMicrousd ?? defaults.dailyCapMicrousd,
      mode: options.config?.mode ?? defaults.mode,
    };
    this.shadowStore = options.shadowStore ?? new InMemoryTenantCostCounterStore();
    this.store = options.store ?? this.shadowStore;
    this.now = options.now ?? (() => new Date());
    this.failClosedOnStoreError = options.failClosedOnStoreError ?? false;
    this.onAlert = options.onAlert;
  }

  getConfig(): TenantHardCostCapConfig {
    return this.config;
  }

  async assertAllowed(input: {
    readonly workspaceId: string;
    readonly estimatedMicrousd?: number;
    readonly operation: string;
  }): Promise<TenantHardCostCheckResult> {
    if (!input.workspaceId || input.workspaceId === 'platform') {
      return {
        allowed: true,
        mode: this.config.mode,
        exceededWindow: null,
        hourlyObservedMicrousd: 0,
        dailyObservedMicrousd: 0,
        hourlyCapMicrousd: this.config.hourlyCapMicrousd,
        dailyCapMicrousd: this.config.dailyCapMicrousd,
      };
    }

    const now = this.now();
    const nowMs = now.getTime();
    const { hourlyKey, dailyKey } = bucketKeys(input.workspaceId, now);
    const est = Math.max(0, Math.trunc(input.estimatedMicrousd ?? 0));

    const local = await this.shadowStore.readBuckets(hourlyKey, dailyKey, nowMs);
    let remote = local;
    if (this.store !== this.shadowStore) {
      try {
        remote = await this.store.readBuckets(hourlyKey, dailyKey, nowMs);
      } catch (err) {
        this.logger.warn(
          `hard cost breaker store read failed workspace=${input.workspaceId}: ${err instanceof Error ? err.message.slice(0, 140) : 'unknown'}`,
        );
        if (this.failClosedOnStoreError && this.config.mode === 'hard') {
          throw new TenantTechnicalCostCapExceededError(
            input.workspaceId,
            'hourly',
            local.hourly,
            this.config.hourlyCapMicrousd,
            `${input.operation}:store_unavailable`,
          );
        }
      }
    }

    const hourlyObserved = Math.max(local.hourly, remote.hourly);
    const dailyObserved = Math.max(local.daily, remote.daily);
    const hourlyExceeded =
      hourlyObserved >= this.config.hourlyCapMicrousd ||
      (est > 0 && hourlyObserved + est > this.config.hourlyCapMicrousd);
    const dailyExceeded =
      dailyObserved >= this.config.dailyCapMicrousd ||
      (est > 0 && dailyObserved + est > this.config.dailyCapMicrousd);

    const exceededWindow: TenantHardCostWindow | null = hourlyExceeded
      ? 'hourly'
      : dailyExceeded
        ? 'daily'
        : null;

    if (!exceededWindow) {
      return {
        allowed: true,
        mode: this.config.mode,
        exceededWindow: null,
        hourlyObservedMicrousd: hourlyObserved,
        dailyObservedMicrousd: dailyObserved,
        hourlyCapMicrousd: this.config.hourlyCapMicrousd,
        dailyCapMicrousd: this.config.dailyCapMicrousd,
      };
    }

    const observedMicrousd = exceededWindow === 'hourly' ? hourlyObserved : dailyObserved;
    const capMicrousd =
      exceededWindow === 'hourly' ? this.config.hourlyCapMicrousd : this.config.dailyCapMicrousd;
    const event: TenantHardCostAlertEvent = {
      eventType: 'TenantTechnicalCostCapExceeded',
      code: 'TENANT_TECHNICAL_COST_CAP_EXCEEDED',
      mode: this.config.mode,
      workspaceId: input.workspaceId,
      window: exceededWindow,
      observedMicrousd,
      estimatedMicrousd: est,
      capMicrousd,
      operation: input.operation,
      observedAt: now.toISOString(),
    };
    if (this.config.mode === 'soft_warn') {
      this.logger.warn(
        `[hard-cost-breaker:soft_warn] workspace=${input.workspaceId} window=${exceededWindow} observedMicrousd=${observedMicrousd} capMicrousd=${capMicrousd} op=${input.operation}`,
      );
      await Promise.resolve(this.onAlert?.(event)).catch(() => undefined);
      return {
        allowed: true,
        mode: this.config.mode,
        exceededWindow,
        hourlyObservedMicrousd: hourlyObserved,
        dailyObservedMicrousd: dailyObserved,
        hourlyCapMicrousd: this.config.hourlyCapMicrousd,
        dailyCapMicrousd: this.config.dailyCapMicrousd,
      };
    }

    this.logger.error(
      `[hard-cost-breaker:tripped] workspace=${input.workspaceId} window=${exceededWindow} observedMicrousd=${observedMicrousd} capMicrousd=${capMicrousd} op=${input.operation}`,
    );
    await Promise.resolve(this.onAlert?.(event)).catch(() => undefined);
    throw new TenantTechnicalCostCapExceededError(
      input.workspaceId,
      exceededWindow,
      observedMicrousd,
      capMicrousd,
      input.operation,
    );
  }

  async recordSpend(input: {
    readonly workspaceId: string;
    readonly observedMicrousd: number;
    readonly operation?: string;
  }): Promise<void> {
    if (!input.workspaceId || input.workspaceId === 'platform') return;
    const delta = Math.trunc(input.observedMicrousd);
    if (!Number.isFinite(delta) || delta <= 0) return;
    const now = this.now();
    const nowMs = now.getTime();
    const { hourlyKey, dailyKey } = bucketKeys(input.workspaceId, now);
    await this.shadowStore.incrementBuckets(hourlyKey, dailyKey, delta, nowMs);
    if (this.store !== this.shadowStore) {
      try {
        await this.store.incrementBuckets(hourlyKey, dailyKey, delta, nowMs);
      } catch (err) {
        this.logger.warn(
          `hard cost breaker spend write failed workspace=${input.workspaceId}: ${err instanceof Error ? err.message.slice(0, 140) : 'unknown'}`,
        );
      }
    }
  }

  recordSpendUsd(workspaceId: string, deltaUsd: number, operation?: string): void {
    if (!Number.isFinite(deltaUsd) || deltaUsd <= 0) return;
    const deltaMicrousd = Math.max(1, Math.ceil(deltaUsd * MICROUSD_PER_USD));
    void this.recordSpend({ workspaceId, observedMicrousd: deltaMicrousd, operation }).catch(() => undefined);
  }

  async close(): Promise<void> {
    await this.store.close?.().catch(() => undefined);
  }
}

function parseOptionalRedisUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = (env.TENANT_HARD_COST_REDIS_URL ?? env.REDIS_URL)?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:' ? raw : null;
  } catch {
    return null;
  }
}

let processSingletonBreaker: TenantHardCostBreaker | undefined;

export function createTenantHardCostBreakerFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: {
    readonly redisFactory?: (url: string, opts: RedisOptions) => TenantHardCostRedisLike;
    readonly now?: () => Date;
    readonly onAlert?: (event: TenantHardCostAlertEvent) => void | Promise<void>;
    readonly failClosedOnStoreError?: boolean;
  } = {},
): TenantHardCostBreaker {
  const config = resolveTenantHardCostCapConfig(env);
  const redisUrl = parseOptionalRedisUrl(env);
  const shadowStore = new InMemoryTenantCostCounterStore();
  if (!redisUrl) {
    return new TenantHardCostBreaker({
      config,
      store: shadowStore,
      shadowStore,
      now: options.now,
      onAlert: options.onAlert,
      failClosedOnStoreError: options.failClosedOnStoreError,
    });
  }
  const makeRedis = options.redisFactory ?? ((url, opts) => new Redis(url, opts));
  const raw = makeRedis(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: REDIS_TIMEOUT_MS,
    commandTimeout: REDIS_TIMEOUT_MS,
    enableOfflineQueue: false,
    ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
  });
  raw.on?.('error', () => {});
  const initialConnect =
    typeof raw.connect === 'function'
      ? Promise.resolve(raw.connect()).catch(() => undefined)
      : null;
  const client: TenantHardCostRedisLike = initialConnect
    ? {
        mget: async (...keys) => { await initialConnect; return raw.mget(...keys); },
        incrby: async (key, increment) => { await initialConnect; return raw.incrby(key, increment); },
        expire: async (key, seconds) => { await initialConnect; return raw.expire(key, seconds); },
        connect: () => raw.connect!(),
        on: raw.on ? (event, listener) => raw.on!(event, listener) : undefined,
        quit: raw.quit ? () => raw.quit!() : undefined,
        disconnect: raw.disconnect ? () => raw.disconnect!() : undefined,
      }
    : raw;
  return new TenantHardCostBreaker({
    config,
    store: new RedisTenantCostCounterStore(client),
    shadowStore,
    now: options.now,
    onAlert: options.onAlert,
    failClosedOnStoreError: options.failClosedOnStoreError,
  });
}

export function getProcessTenantHardCostBreaker(): TenantHardCostBreaker {
  processSingletonBreaker ??= createTenantHardCostBreakerFromEnv(process.env);
  return processSingletonBreaker;
}

export function resetProcessTenantHardCostBreakerForTests(custom?: TenantHardCostBreaker): void {
  processSingletonBreaker = custom;
}
