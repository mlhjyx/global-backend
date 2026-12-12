import {
  appendFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
} from 'node:fs';
import { dirname } from 'node:path';
import { PrismaClient } from '@prisma/client';
import { createHash, randomUUID } from 'node:crypto';
import type { CompanyRecrawlOptions, RecrawlCompanyResult, RecrawlSourceOutcome, RecrawlTargetCompany } from './recrawl-types';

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

// The ingestion batch is retained verbatim for rollback. The internal account key
// must also fit a nested streaming-L2 scope (200 printable characters, including prefix).
export function recrawlCompanyRunId(batchId: string, companyId: string, attemptId: string): string {
  const batchKey = batchId.length > 68 || batchId.includes(':')
    ? createHash('sha256').update(batchId).digest('hex') : batchId;
  return `recrawl:${batchKey}:${companyId}:${attemptId}`;
}

export function recrawlInputDigest(targets: readonly RecrawlTargetCompany[], options: Partial<CompanyRecrawlOptions>): string {
  const sorted = (values: readonly string[] = []) => [...new Set(values)].sort();
  return createHash('sha256').update(JSON.stringify({
    targets: sorted(targets.map(t => [t.workspaceId, t.companyId, t.leadId, t.icpId].join(':'))),
    sources: sorted(options.sources),
    buyerOnly: !!options.leadScope?.buyerOnly,
    fitVerdicts: sorted(options.leadScope?.fitVerdicts),
    queues: sorted(options.leadScope?.queues),
    retryDueBlocked: !!options.retryDueBlocked,
    includeChinesePeers: !!options.includeChinesePeers,
    allowPaidSources: !!options.allowPaidSources,
  })).digest('hex');
}

interface AttemptState {
  readonly attemptId: string;
  readonly stages: Map<string, RecrawlSourceOutcome | null>;
  status?: string;
}

type StageRecord = Pick<RecrawlCompanyResult, 'batchId' | 'inputDigest' | 'attemptId' | 'workspaceId' | 'companyId' | 'ts'> & {
  readonly stage: string;
  readonly receipt: RecrawlSourceOutcome | null;
};

/** Only an exact batch and input can resume. A claim without a receipt needs
 * reconciliation, even after a forced attempt or an interrupted final append. */
export class RecrawlCheckpointLedger {
  private readonly latest = new Map<string, AttemptState>();
  private scopeChanged = false;

  constructor(readonly filePath: string | null, readonly batchId: string, readonly inputDigest: string) {
    if (!filePath || !existsSync(filePath)) return;
    const content = readFileSync(filePath, 'utf8');
    for (const rawLine of content.split(/\r?\n/u)) {
      if (!rawLine.trim()) continue;
      let record: RecrawlCompanyResult | StageRecord;
      try {
        record = JSON.parse(rawLine) as RecrawlCompanyResult | StageRecord;
      } catch {
        // A damaged line may contain a newer claim or failure. Never fall back to old success.
        throw new Error('RECRAWL_CHECKPOINT_DAMAGED_RECONCILE_FIRST');
      }
      if (record.batchId !== batchId || !record.inputDigest) continue; // legacy entries are history only
      if (record.inputDigest !== inputDigest) {
        this.scopeChanged = true;
        continue;
      }
      if (!record.workspaceId || !record.companyId || !record.attemptId) {
        throw new Error('RECRAWL_CHECKPOINT_DAMAGED_RECONCILE_FIRST');
      }
      this.observe(record);
    }
    if (content && !content.endsWith('\n')) this.needsSeparator = true;
  }

  private needsSeparator = false;

  assertSameScope(): void {
    if (this.scopeChanged) throw new Error('RECRAWL_BATCH_INPUT_CHANGED_USE_NEW_BATCH');
  }

  private observe(record: RecrawlCompanyResult | StageRecord): void {
    const key = checkpointTargetKey(record.workspaceId, record.companyId);
    let state = this.latest.get(key);
    if (state?.attemptId !== record.attemptId) {
      state = { attemptId: record.attemptId, stages: new Map() };
      this.latest.set(key, state);
    }
    if ('stage' in record) {
      state.status = undefined;
      state.stages.set(record.stage, record.receipt ?? null);
    } else {
      state.status = record.status;
    }
  }

  private write(record: RecrawlCompanyResult | StageRecord): void {
    this.assertSameScope();
    if (this.filePath) {
      mkdirSync(dirname(this.filePath), { recursive: true, mode: 0o700 });
      const line = (this.needsSeparator ? '\n' : '') + JSON.stringify(record) + '\n';
      appendFileSync(this.filePath, line, { encoding: 'utf8', mode: 0o600, flush: true });
      this.needsSeparator = false;
    }
    this.observe(record);
  }

  isSettled(workspaceId: string, companyId: string): boolean {
    const state = this.latest.get(checkpointTargetKey(workspaceId, companyId));
    return !!state && isSettledCheckpointStatus(state.status) && ![...state.stages.values()].includes(null);
  }

  settledCount(): number {
    return [...this.latest.values()].filter(s => isSettledCheckpointStatus(s.status) &&
      ![...s.stages.values()].includes(null)).length;
  }

  attempt(target: RecrawlTargetCompany, force: boolean) {
    const { workspaceId, companyId } = target;
    const previous = this.latest.get(checkpointTargetKey(workspaceId, companyId));
    const unknown = [...(previous?.stages ?? [])].filter(([, outcome]) =>
      !outcome || outcome.partial || /timeout|abort|unknown|ECONNRESET|P2028/iu.test(outcome.errorCode ?? ''));
    const resume = !force || !!unknown.length ? previous : undefined;
    const attemptId = resume?.attemptId ?? randomUUID();
    const record = (stage: string, receipt: RecrawlSourceOutcome | null) => {
      this.write({ workspaceId, companyId, attemptId, batchId: this.batchId, inputDigest: this.inputDigest,
        ts: new Date().toISOString(), stage, receipt });
    };
    const confirmed = new Map<string, RecrawlSourceOutcome>();
    for (const [stage, receipt] of resume?.stages ?? []) {
      if (receipt && !receipt.errorCode && !receipt.partial &&
        (receipt.succeeded || receipt.skippedReason === 'empty' || receipt.skippedReason === 'miss')) {
        confirmed.set(stage, { ...receipt, stage, replayed: true });
      }
    }
    return { attemptId, confirmed, unknown: unknown.map(([stage]) => stage), record };
  }

  append(entry: RecrawlCompanyResult): void {
    if (entry.batchId !== this.batchId || entry.inputDigest !== this.inputDigest) {
      throw new Error('RECRAWL_CHECKPOINT_SCOPE_MISMATCH');
    }
    this.write(entry);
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
