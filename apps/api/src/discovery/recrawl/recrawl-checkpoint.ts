import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { PrismaClient } from '@prisma/client';
import type { RecrawlCompanyResult } from './recrawl-types';

const inProcessRecrawlLocks = new Set<string>();

export const DEFAULT_RECRAWL_LOCK_KEY = 'company_recrawl:global_v1';

export function checkpointTargetKey(workspaceId: string, companyId: string): string {
  return `${workspaceId}:${companyId}`;
}

function isSettledCheckpointStatus(status: unknown): boolean {
  return (
    status === 'completed' ||
    status === 'skipped_suppressed' ||
    status === 'skipped_cn_peer' ||
    status === 'skipped_not_found'
  );
}

/**
 * Append-only JSONL checkpoint ledger (0600 permissions, strictly PII-free).
 * Completed/skipped entries let a resumed run skip already-settled companies idempotently.
 * `'failed'`, `'incomplete'`, and `'skipped_cost_cap'` are NEVER treated as settled so a
 * subsequent resume always retries them.
 */
export class RecrawlCheckpointLedger {
  private readonly settledKeys = new Set<string>();

  constructor(readonly filePath: string | null) {
    if (filePath && existsSync(filePath)) {
      this.loadExisting(filePath);
    }
  }

  private loadExisting(path: string): void {
    const content = readFileSync(path, 'utf8');
    for (const rawLine of content.split(/\r?\n/u)) {
      const line = rawLine.trim();
      if (!line) continue;
      try {
        const parsed = JSON.parse(line) as Partial<RecrawlCompanyResult>;
        if (
          typeof parsed.workspaceId === 'string' &&
          typeof parsed.companyId === 'string' &&
          isSettledCheckpointStatus(parsed.status)
        ) {
          this.settledKeys.add(checkpointTargetKey(parsed.workspaceId, parsed.companyId));
        }
      } catch {
        // Ignore truncated trailing line from an interrupted write; company will safely re-run.
      }
    }
  }

  isSettled(workspaceId: string, companyId: string): boolean {
    return this.settledKeys.has(checkpointTargetKey(workspaceId, companyId));
  }

  settledCount(): number {
    return this.settledKeys.size;
  }

  append(entry: RecrawlCompanyResult): void {
    if (isSettledCheckpointStatus(entry.status)) {
      this.settledKeys.add(checkpointTargetKey(entry.workspaceId, entry.companyId));
    }
    if (!this.filePath) return;
    mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
    appendFileSync(this.filePath, JSON.stringify(entry) + '\n', {
      encoding: 'utf8',
      mode: 0o600,
    });
  }
}

/**
 * Coordinates graceful pause via pause-file sentinel or OS signal (`SIGINT` / `SIGTERM`):
 *  - First `SIGINT`/`SIGTERM` stops dispatching new companies so in-flight companies finish cleanly;
 *  - Second `SIGINT`/`SIGTERM` immediately aborts the in-flight `AbortController` (S9).
 */
export class RecrawlPauseController {
  private stopCause: 'paused' | 'signal' | null = null;
  private signalCount = 0;
  private readonly controller = new AbortController();
  private readonly cleanupHandlers: Array<() => void> = [];

  constructor(
    private readonly pauseFilePath: string | null,
    externalSignal?: AbortSignal,
    attachProcessSignals = false,
  ) {
    if (externalSignal) {
      if (externalSignal.aborted) {
        this.stopCause = 'signal';
        this.controller.abort(externalSignal.reason);
      } else {
        const onAbort = () => {
          this.stopCause = this.stopCause ?? 'signal';
          this.controller.abort(externalSignal.reason);
        };
        externalSignal.addEventListener('abort', onAbort, { once: true });
        this.cleanupHandlers.push(() => externalSignal.removeEventListener('abort', onAbort));
      }
    }

    if (attachProcessSignals) {
      const onSig = (sig: string) => {
        this.signalCount += 1;
        if (this.signalCount === 1) {
          this.stopCause = this.stopCause ?? 'signal';
          console.warn(
            `[recrawl] received ${sig} (1st); finishing in-flight companies before exit (send ${sig} again to abort immediately)`,
          );
        } else {
          this.stopCause = 'signal';
          console.warn(`[recrawl] received ${sig} (2nd); aborting in-flight requests immediately`);
          if (!this.controller.signal.aborted) {
            this.controller.abort(new Error(`RECRAWL_ABORTED_BY_SECOND_${sig}`));
          }
        }
      };
      const onSigInt = () => onSig('SIGINT');
      const onSigTerm = () => onSig('SIGTERM');
      process.on('SIGINT', onSigInt);
      process.on('SIGTERM', onSigTerm);
      this.cleanupHandlers.push(() => {
        process.off('SIGINT', onSigInt);
        process.off('SIGTERM', onSigTerm);
      });
    }
  }

  get signal(): AbortSignal {
    return this.controller.signal;
  }

  /** Checks whether new companies should stop being dispatched (file sentinel or signal). */
  checkStopReason(): 'paused' | 'signal' | null {
    if (this.stopCause) return this.stopCause;
    if (this.pauseFilePath && existsSync(this.pauseFilePath)) {
      this.stopCause = 'paused';
      return 'paused';
    }
    return null;
  }

  dispose(): void {
    for (const fn of this.cleanupHandlers.splice(0)) {
      fn();
    }
  }
}

export function isTransactionPooledDatabaseUrl(rawUrl: string): {
  readonly pooled: boolean;
  readonly reason?: 'pgbouncer_param' | 'pgbouncer_port_6432';
} {
  try {
    const parsed = new URL(rawUrl);
    const flag = parsed.searchParams.get('pgbouncer')?.trim().toLowerCase();
    if (flag === 'true' || flag === '1') {
      return { pooled: true, reason: 'pgbouncer_param' };
    }
    const port = parsed.port ? Number.parseInt(parsed.port, 10) : null;
    if (port === 6432) {
      return { pooled: true, reason: 'pgbouncer_port_6432' };
    }
    return { pooled: false };
  } catch {
    return { pooled: false };
  }
}

function buildSingleConnectionLockUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set('connection_limit', '1');
  parsed.searchParams.set('pool_timeout', '15');
  return parsed.toString();
}

export interface RecrawlSingleInstanceLockHandle {
  readonly acquired: boolean;
  readonly backendPid?: number;
  readonly release: () => Promise<void>;
}

/**
 * Resolves the direct PostgreSQL URL for advisory lock acquisition, preferring explicit
 * `RECRAWL_LOCK_DATABASE_URL` / `DIRECT_DATABASE_URL` over `DATABASE_URL`.
 */
export function resolveRecrawlLockDatabaseUrl(
  explicitUrl: string | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  return (
    explicitUrl?.trim() ||
    env.RECRAWL_LOCK_DATABASE_URL?.trim() ||
    env.DIRECT_DATABASE_URL?.trim() ||
    env.DATABASE_URL?.trim() ||
    null
  );
}

/**
 * Single-instance guard (M9):
 *  1) In-process `Set` prevents concurrent runs within the same Node process;
 *  2) Dedicated single-connection (`connection_limit=1`) PostgreSQL session-level
 *     `pg_try_advisory_lock(hashtextextended(lockKey, 0))` prevents multi-process double runs;
 *  3) Rejects PgBouncer URLs (`pgbouncer=true|1` OR port `6432`) fail-closed;
 *  4) Runs two consecutive `pg_backend_pid()` + `pg_locks` verification queries after acquiring
 *     the lock to detect hidden transaction poolers and fail closed (`RECRAWL_LOCK_NOT_SESSION_PINNED`).
 */
export async function acquireRecrawlSingleInstanceLock(args: {
  readonly lockKey?: string;
  readonly lockDatabaseUrl?: string | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly skipDbLock?: boolean;
}): Promise<RecrawlSingleInstanceLockHandle> {
  const lockKey = args.lockKey?.trim() || DEFAULT_RECRAWL_LOCK_KEY;
  if (inProcessRecrawlLocks.has(lockKey)) {
    return { acquired: false, release: async () => undefined };
  }
  inProcessRecrawlLocks.add(lockKey);

  if (args.skipDbLock) {
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        inProcessRecrawlLocks.delete(lockKey);
      },
    };
  }

  const baseUrl = resolveRecrawlLockDatabaseUrl(args.lockDatabaseUrl, args.env);
  if (!baseUrl) {
    inProcessRecrawlLocks.delete(lockKey);
    throw new Error('RECRAWL_LOCK_DATABASE_URL_MISSING');
  }

  const pooledCheck = isTransactionPooledDatabaseUrl(baseUrl);
  if (pooledCheck.pooled) {
    inProcessRecrawlLocks.delete(lockKey);
    throw new Error(
      `RECRAWL_LOCK_REQUIRES_SESSION_CONNECTION:${pooledCheck.reason ?? 'pooled'}`,
    );
  }

  const lockClient = new PrismaClient({
    datasourceUrl: buildSingleConnectionLockUrl(baseUrl),
  });
  try {
    await lockClient.$connect();
    const acquireRows = await lockClient.$queryRaw<Array<{ locked: boolean; pid: number }>>`
      SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0))::boolean AS locked,
             pg_backend_pid()::int AS pid
    `;
    if (!acquireRows?.[0]?.locked) {
      await lockClient.$disconnect().catch(() => undefined);
      inProcessRecrawlLocks.delete(lockKey);
      return { acquired: false, release: async () => undefined };
    }
    const acquiredPid = acquireRows[0].pid;

    const querySessionPin = () =>
      lockClient.$queryRaw<Array<{ pid: number; held: boolean }>>`
        SELECT pg_backend_pid()::int AS pid,
               EXISTS (
                 SELECT 1
                 FROM pg_locks
                 WHERE locktype = 'advisory'
                   AND pid = pg_backend_pid()
                   AND granted = true
                   AND objsubid = 1
                   AND classid = ((hashtextextended(${lockKey}, 0) >> 32) & 4294967295::bigint)::oid
                   AND objid = (hashtextextended(${lockKey}, 0) & 4294967295::bigint)::oid
               )::boolean AS held
      `;

    // Two consecutive queries must execute on the exact same backend PID and see the held lock.
    const check1 = await querySessionPin();
    const check2 = await querySessionPin();
    const pinned =
      Boolean(check1?.[0]?.held) &&
      Boolean(check2?.[0]?.held) &&
      check1[0]!.pid === acquiredPid &&
      check2[0]!.pid === acquiredPid;

    if (!pinned) {
      await lockClient.$queryRaw`
        SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))
      `.catch(() => undefined);
      await lockClient.$disconnect().catch(() => undefined);
      inProcessRecrawlLocks.delete(lockKey);
      throw new Error('RECRAWL_LOCK_NOT_SESSION_PINNED');
    }

    let released = false;
    return {
      acquired: true,
      backendPid: acquiredPid,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await lockClient.$queryRaw`
            SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))
          `;
        } catch {
          // Session disconnect below automatically releases the advisory lock.
        } finally {
          await lockClient.$disconnect().catch(() => undefined);
          inProcessRecrawlLocks.delete(lockKey);
        }
      },
    };
  } catch (error) {
    await lockClient.$disconnect().catch(() => undefined);
    inProcessRecrawlLocks.delete(lockKey);
    throw error;
  }
}
