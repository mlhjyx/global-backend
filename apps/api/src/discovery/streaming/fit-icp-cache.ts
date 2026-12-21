import { INSTALLATION_CHANNEL_EVIDENCE, installationChannelEnabled, profileBuyerSegments, SEGMENT_EVIDENCE } from '../buyer-segments';
import { createHash } from 'node:crypto';
import Redis, { type RedisOptions } from 'ioredis';
import {
  isWafOrStubWebsiteSummary,
  MIN_SKIP_CRAWL_SUMMARY_CHARS,
} from '../../shared-facts';
import type { FitV3IcpContext, FitV3Result } from './fit-v3';

/**
 * ICP-Versioned Fit Result Cache (Wave 2 Track B):
 *
 * Deterministic cache key: `(workspaceId, icpVersionHash, domainOrEntityKey, factVersionHash)`.
 * - Unchanged ICP + unchanged company objective fact => instant cache hit (0 LLM tokens).
 * - Modifying ANY ICP criterion (targetMarkets, exclusions, buyer_spec, peer_exclusions, counter examples)
 *   changes `icpVersionHash` => automatic zero-stale invalidation.
 * - Updating objective company facts changes `factVersionHash` => automatic re-evaluation.
 * - Backed by Redis with TTL + safe fallback to in-memory/pass-through when Redis is unavailable.
 */

export const DEFAULT_FIT_ICP_CACHE_TTL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_REDIS_TIMEOUT_MS = 1_500;
const MAX_MEMORY_ENTRIES = 4_096;
const CACHE_KEY_PREFIX = 'fit:icp:v2';

export type SummaryRichnessTier = 'rich' | 'thin';

export interface ProfileSummaryRichness {
  readonly tier: SummaryRichnessTier;
  readonly isWafOrStub: boolean;
  readonly isThinUnclassified: boolean;
}

/**
 * Classifies whether a company's objective profile has a rich non-stub website summary
 * (>= 80 chars, matching `MIN_SKIP_CRAWL_SUMMARY_CHARS`) or is a thin/unclassified
 * crawl stub (e.g. Run 6 `aboenergy.com` len=26 / WAF stub) that must never poison
 * the 24h `fit:icp:v1` cache with stale `mismatch` verdicts.
 */
export function classifyProfileSummaryRichness(profile: {
  readonly summary?: string | null;
  readonly tradeRole?: string | null;
  readonly productTags?: readonly string[] | null;
  readonly partnerBrands?: readonly string[] | null;
}): ProfileSummaryRichness {
  const cleanSummary = (profile.summary ?? '').replace(/\s+/gu, ' ').trim();
  const isWafOrStub = cleanSummary.length > 0 && isWafOrStubWebsiteSummary(cleanSummary);
  const hasRichSummary = cleanSummary.length >= MIN_SKIP_CRAWL_SUMMARY_CHARS && !isWafOrStub;
  const tier: SummaryRichnessTier = hasRichSummary ? 'rich' : 'thin';
  const tradeRole = (profile.tradeRole ?? '').trim().toLowerCase();
  const hasTradeRole = Boolean(tradeRole && tradeRole !== 'unknown');
  const hasSignals =
    (profile.productTags?.length ?? 0) > 0 || (profile.partnerBrands?.length ?? 0) > 0;
  const isThinUnclassified = isWafOrStub || (!hasRichSummary && !hasTradeRole && !hasSignals);
  return { tier, isWafOrStub, isThinUnclassified };
}

export interface FitIcpCacheKeyParts {
  readonly workspaceId: string;
  readonly icpVersionHash: string;
  readonly entityKey: string;
  readonly factVersionHash: string;
  readonly summaryRichnessTier?: SummaryRichnessTier;
}

export interface CachedFitEntry {
  readonly schemaVersion: 'fit-icp-cache/v1';
  readonly result: FitV3Result;
  readonly tier: 'fast' | 'escalated' | 'rule_veto';
  readonly summaryRichnessTier?: SummaryRichnessTier;
  readonly thinUnclassified?: boolean;
  readonly cachedAt: string;
}

export interface FitIcpCacheRedisLike {
  get(key: string): Promise<string | null>;
  set(key: string, value: string, pxMode: 'PX', ttlMs: number): Promise<unknown>;
  connect?(): Promise<void>;
  on?(event: 'error', listener: () => void): unknown;
  quit?(): Promise<unknown>;
  disconnect?(): void;
}

export interface FitIcpCacheBackend {
  get(key: string, nowMs?: number): Promise<string | null>;
  set(key: string, value: string, ttlMs: number, nowMs?: number): Promise<void>;
  close?(): Promise<void>;
}

/** Recursively canonicalizes JSON values with sorted object keys for deterministic hashing. */
export function canonicalizeForHash(value: unknown): unknown {
  if (value === null || value === undefined) return null;
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) return value.map((item) => canonicalizeForHash(item));
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {};
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      const v = (value as Record<string, unknown>)[key];
      if (v !== undefined) out[key] = canonicalizeForHash(v);
    }
    return out;
  }
  return String(value);
}

/**
 * Deterministic SHA-256 hash of all subjective ICP qualification criteria.
 * Any edit to ICP name, targetMarkets, exclusions, buyer_spec, peer_exclusions,
 * fit_counter_examples, or seller context produces a new hash and invalidates old entries.
 */
export function computeIcpVersionHash(icp: FitV3IcpContext): string {
  const segments = profileBuyerSegments(icp.companyAttributes);
  const canonical = canonicalizeForHash({
    ...(segments.length ? { segmentEvidence: segments.map(segment => SEGMENT_EVIDENCE[segment]) } : {}),
    ...(installationChannelEnabled(icp.companyAttributes) ? { installationEvidence: INSTALLATION_CHANNEL_EVIDENCE } : {}),
    ...(icp.rules?.length ? { rules: icp.rules } : {}),
    name: icp.name,
    targetMarkets: icp.targetMarkets ?? [],
    exclusions: icp.exclusions ?? [],
    companyAttributes: icp.companyAttributes ?? {},
  });
  return createHash('sha256').update(JSON.stringify(canonical), 'utf8').digest('hex');
}

function normalizeEntityKey(raw: string): string {
  return raw.trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/^www\./u, '').replace(/\/.*$/u, '');
}

export function buildFitIcpCacheKey(parts: FitIcpCacheKeyParts): string {
  const ws = parts.workspaceId.trim().toLowerCase();
  const icpDigest = parts.icpVersionHash.trim().toLowerCase().slice(0, 24);
  const entityDigest = createHash('sha256')
    .update(normalizeEntityKey(parts.entityKey), 'utf8')
    .digest('hex')
    .slice(0, 24);
  const factDigest = parts.factVersionHash.trim().toLowerCase().slice(0, 24);
  const baseKey = `${CACHE_KEY_PREFIX}:${ws}:${icpDigest}:${entityDigest}:${factDigest}`;
  return parts.summaryRichnessTier ? `${baseKey}:${parts.summaryRichnessTier}` : baseKey;
}

export class InMemoryFitIcpCacheBackend implements FitIcpCacheBackend {
  private readonly store = new Map<string, { value: string; expiresAtMs: number }>();

  async get(key: string, nowMs = Date.now()): Promise<string | null> {
    const entry = this.store.get(key);
    if (!entry) return null;
    if (entry.expiresAtMs <= nowMs) {
      this.store.delete(key);
      return null;
    }
    return entry.value;
  }

  async set(key: string, value: string, ttlMs: number, nowMs = Date.now()): Promise<void> {
    if (!this.store.has(key) && this.store.size >= MAX_MEMORY_ENTRIES) {
      const oldest = this.store.keys().next().value;
      if (oldest !== undefined) this.store.delete(oldest);
    }
    this.store.set(key, { value, expiresAtMs: nowMs + Math.max(1_000, ttlMs) });
  }
}

export class RedisFitIcpCacheBackend implements FitIcpCacheBackend {
  constructor(private readonly client: FitIcpCacheRedisLike) {}

  async get(key: string): Promise<string | null> {
    return this.client.get(key);
  }

  async set(key: string, value: string, ttlMs: number): Promise<void> {
    await this.client.set(key, value, 'PX', Math.max(1_000, Math.trunc(ttlMs)));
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

function isValidCachedFitEntry(value: unknown): value is CachedFitEntry {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const rec = value as Partial<CachedFitEntry>;
  if (rec.schemaVersion !== 'fit-icp-cache/v1') return false;
  if (rec.tier !== 'fast' && rec.tier !== 'escalated' && rec.tier !== 'rule_veto') return false;
  const r = rec.result as Partial<FitV3Result> | undefined;
  if (!r || typeof r !== 'object') return false;
  if (r.verdict !== 'match' && r.verdict !== 'weak' && r.verdict !== 'mismatch') return false;
  if (typeof r.score !== 'number' || !Number.isFinite(r.score)) return false;
  if (!r.fitReasons || typeof r.fitReasons !== 'object' || !Array.isArray(r.fitReasons.reasons)) {
    return false;
  }
  return true;
}

export class FitIcpCache {
  private readonly ttlMs: number;
  private readonly fallback: FitIcpCacheBackend | null;

  constructor(
    private readonly primary: FitIcpCacheBackend,
    options: {
      readonly ttlMs?: number;
      readonly fallback?: FitIcpCacheBackend | null;
    } = {},
  ) {
    this.ttlMs = Math.max(1_000, options.ttlMs ?? DEFAULT_FIT_ICP_CACHE_TTL_MS);
    this.fallback = options.fallback ?? null;
  }

  async get(parts: FitIcpCacheKeyParts, nowMs = Date.now()): Promise<CachedFitEntry | null> {
    const key = buildFitIcpCacheKey(parts);
    const raw = await this.readRaw(key, nowMs);
    if (!raw) return null;
    try {
      const parsed: unknown = JSON.parse(raw);
      if (!isValidCachedFitEntry(parsed)) return null;
      // Never serve a previously cached mismatch that originated from a thin/unclassified stub.
      if (parsed.thinUnclassified === true && parsed.result.verdict === 'mismatch') {
        return null;
      }
      return parsed;
    } catch {
      return null;
    }
  }

  async set(
    parts: FitIcpCacheKeyParts,
    entry: Omit<CachedFitEntry, 'schemaVersion' | 'cachedAt'>,
    nowMs = Date.now(),
  ): Promise<void> {
    // Defense-in-depth: refuse to cache thin/unclassified mismatch verdicts.
    if (entry.thinUnclassified === true && entry.result.verdict === 'mismatch') {
      return;
    }
    const key = buildFitIcpCacheKey(parts);
    const payload = JSON.stringify({
      schemaVersion: 'fit-icp-cache/v1',
      result: entry.result,
      tier: entry.tier,
      ...(entry.summaryRichnessTier ? { summaryRichnessTier: entry.summaryRichnessTier } : {}),
      ...(entry.thinUnclassified !== undefined ? { thinUnclassified: entry.thinUnclassified } : {}),
      cachedAt: new Date(nowMs).toISOString(),
    } satisfies CachedFitEntry);
    try {
      await this.primary.set(key, payload, this.ttlMs, nowMs);
    } catch {
      // Safe fail-open when Redis is unavailable: write to local fallback if configured.
      if (this.fallback) {
        await this.fallback.set(key, payload, this.ttlMs, nowMs).catch(() => undefined);
      }
      return;
    }
    if (this.fallback) {
      await this.fallback.set(key, payload, this.ttlMs, nowMs).catch(() => undefined);
    }
  }

  async close(): Promise<void> {
    await this.primary.close?.().catch(() => undefined);
    await this.fallback?.close?.().catch(() => undefined);
  }

  private async readRaw(key: string, nowMs: number): Promise<string | null> {
    try {
      const hit = await this.primary.get(key, nowMs);
      if (hit !== null) return hit;
    } catch {
      // Safe fallback when Redis is unreachable.
    }
    if (!this.fallback) return null;
    try {
      return await this.fallback.get(key, nowMs);
    } catch {
      return null;
    }
  }
}

function parseOptionalRedisUrl(env: NodeJS.ProcessEnv): string | null {
  const raw = env.REDIS_URL?.trim();
  if (!raw) return null;
  try {
    const parsed = new URL(raw);
    return parsed.protocol === 'redis:' || parsed.protocol === 'rediss:' ? raw : null;
  } catch {
    return null;
  }
}

export function createFitIcpCacheFromEnv(
  env: NodeJS.ProcessEnv = process.env,
  redisFactory: (url: string, options: RedisOptions) => FitIcpCacheRedisLike = (url, opts) =>
    new Redis(url, opts),
): FitIcpCache {
  const rawTtl = Number.parseInt(env.STREAMING_FIT_CACHE_TTL_MS ?? '', 10);
  const ttlMs = Number.isFinite(rawTtl) && rawTtl >= 1_000 ? rawTtl : DEFAULT_FIT_ICP_CACHE_TTL_MS;
  const local = new InMemoryFitIcpCacheBackend();
  const redisUrl = parseOptionalRedisUrl(env);
  if (!redisUrl) {
    return new FitIcpCache(local, { ttlMs });
  }
  const raw = redisFactory(redisUrl, {
    lazyConnect: true,
    maxRetriesPerRequest: 1,
    connectTimeout: DEFAULT_REDIS_TIMEOUT_MS,
    commandTimeout: DEFAULT_REDIS_TIMEOUT_MS,
    enableOfflineQueue: false,
    ...(redisUrl.startsWith('rediss:') ? { tls: { rejectUnauthorized: true } } : {}),
  });
  raw.on?.('error', () => {});
  const initialConnect =
    typeof raw.connect === 'function'
      ? Promise.resolve(raw.connect()).catch(() => undefined)
      : null;
  const client: FitIcpCacheRedisLike = initialConnect
    ? {
        get: async (key) => { await initialConnect; return raw.get(key); },
        set: async (key, value, pxMode, ttlMs) => { await initialConnect; return raw.set(key, value, pxMode, ttlMs); },
        connect: () => raw.connect!(),
        on: raw.on ? (event, listener) => raw.on!(event, listener) : undefined,
        quit: raw.quit ? () => raw.quit!() : undefined,
        disconnect: raw.disconnect ? () => raw.disconnect!() : undefined,
      }
    : raw;
  return new FitIcpCache(new RedisFitIcpCacheBackend(client), { ttlMs, fallback: local });
}
