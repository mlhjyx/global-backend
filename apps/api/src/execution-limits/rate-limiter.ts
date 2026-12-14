import type { DirectoryRobotsCooldown } from '../adapters/directory-robots-policy';
import {
  InMemoryCrawlRateLimitFence,
  type CrawlRateLimitFence,
} from './crawl-rate-limit-fence';
import type { CrawlTier2Store } from './crawl-tier2-store';

/**
 * 限流：全局令牌桶（每工具 rps/concurrency）+ 每域串行延迟（对齐 source_policy）。
 * 保护自托管实例（SearXNG/Crawl4AI）与公共 API（Overpass/crt.sh）。进程内实现。
 */

interface Bucket {
  tokens: number;
  lastRefill: number;
  rps: number;
  running: number;
  concurrency: number;
}

export interface RateLimitSpec {
  rps: number;
  concurrency: number;
}

/** Assigned by the server-side caller for a lookup blocking L1. */
export type RateLimitPriority = 'domain_lookup';

export interface RateLimitStore {
  reservePdfVision?(workspaceId: string, runId: string): Promise<boolean>;
  configure(toolId: string, rps: number, concurrency: number): void | Promise<void>;
  acquire(
    toolId: string,
    nowMs?: number,
    workspaceId?: string,
    signal?: AbortSignal,
    priority?: RateLimitPriority,
    queuedSignals?: AbortSignal[],
  ): Promise<() => void | Promise<void>>;
  /** Never sleeps. A running wire holds the domain until finish starts its cooldown. */
  tryDomainRequest?(domain: string, delayMs: number): Promise<number | ((cooldownMs: number) => Promise<void>)>;
  respectDomainDelay(domain: string, delayMs: number, nowMs?: number, signal?: AbortSignal): Promise<void>;
  readonly directoryRobotsCooldown?: DirectoryRobotsCooldown;
  readonly crawlRateLimitFence?: CrawlRateLimitFence;
  readonly crawlTier2Store?: CrawlTier2Store;
  acquireDirectoryDomain?(domain: string, signal?: AbortSignal): Promise<() => Promise<void>>;
  close?(): Promise<void> | void;
}

/** Process-local implementation for explicit unit-test injection only. */
export class RateLimiter implements RateLimitStore {
  private readonly buckets = new Map<string, Bucket>();
  private readonly lastDomainHit = new Map<string, number>();
  readonly crawlRateLimitFence: CrawlRateLimitFence = new InMemoryCrawlRateLimitFence();

  configure(toolId: string, rps: number, concurrency: number): void {
    if (!this.buckets.has(toolId)) {
      this.buckets.set(toolId, { tokens: Math.max(1, rps), lastRefill: 0, rps, running: 0, concurrency });
    }
  }

  /** 获取一个许可（受 rps + concurrency 限制）。返回释放函数。 */
  async acquire(toolId: string, nowMs = Date.now(), _workspaceId?: string): Promise<() => void> {
    const b = this.buckets.get(toolId);
    if (!b) return () => {};
    // 简化的令牌补充（按经过时间）；nowMs 由调用方传入（避免 Date.now 在受限环境）
    for (let attempt = 0; attempt < 1000; attempt++) {
      this.refill(b, nowMs + attempt * 50);
      if (b.tokens >= 1 && b.running < b.concurrency) {
        b.tokens -= 1;
        b.running += 1;
        return () => {
          b.running = Math.max(0, b.running - 1);
        };
      }
      await sleep(50);
    }
    throw new Error(`RATE_LIMIT_ACQUIRE_TIMEOUT: ${toolId}`);
  }

  private readonly nextRequest = new Map<string, number>();
  private readonly delayedRequests = new Set<string>();

  async tryDomainRequest(domain: string, delayMs: number) {
    const remaining = (this.nextRequest.get(domain) ?? 0) - Date.now();
    if (remaining > 0) return Math.min(remaining, delayMs);
    this.delayedRequests.add(domain);
    this.nextRequest.set(domain, Infinity);
    return async (cooldown: number) => {
      this.nextRequest.set(domain, Date.now() + cooldown);
      this.lastDomainHit.set(domain, Date.now());
    };
  }

  /** 每域串行延迟：同一域名两次抓取间至少 delayMs。 */
  async respectDomainDelay(domain: string, delayMs: number, nowMs = Date.now()): Promise<void> {
    if (!delayMs) return;
    const next = this.nextRequest.get(domain) ?? 0;
    if (this.delayedRequests.has(domain)) {
      if (next > nowMs) throw new Error('RATE_LIMIT_ACQUIRE_TIMEOUT: domain');
      this.delayedRequests.delete(domain);
    }
    const last = this.lastDomainHit.get(domain) ?? 0;
    const wait = last + delayMs - nowMs;
    this.nextRequest.set(domain, nowMs + Math.max(0, wait) + delayMs);
    if (wait > 0) await sleep(wait);
    this.lastDomainHit.set(domain, nowMs + Math.max(0, wait));
  }

  private refill(b: Bucket, nowMs: number): void {
    if (!b.lastRefill) {
      b.lastRefill = nowMs;
      return;
    }
    const elapsed = (nowMs - b.lastRefill) / 1000;
    if (elapsed > 0) {
      b.tokens = Math.min(Math.max(1, b.rps), b.tokens + elapsed * b.rps);
      b.lastRefill = nowMs;
    }
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, Math.max(0, ms)));
}
