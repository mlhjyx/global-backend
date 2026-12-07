/**
 * P1-19：存量邮箱再验证的**核心编排**（CLI 与 CONTACT_REVERIFY_SWEEP Schedule 共用）。
 *
 * 集成点：
 *  - 发现 run 内（temporal/discovery.run2.pipeline.activities.ts 的 contactsCompanyOnce →
 *    discoverContactsCore + email-guess）负责**新联系人的首验**；本模块负责**存量点的再验证**
 *    （迁移回填进 UNKNOWN 队列的邮箱、90 天 TTL 到期的 VALID、catch-all 复检）。
 *  - 手动单点验证走 DiscoveryService.verifyContactPoint（同一条事件账、同一状态机）；
 *    批处理入口是 apps/api/scripts/reverify-contact-points.mts（CLI）与
 *    temporal/contact-reverify.activities.ts（由 SweepSchedulerService 每日调度，
 *    可用 CONTACT_REVERIFY_SWEEP_ENABLED=off 单独关闭）。
 *  - 事件账 contact_point_verification_event 是唯一验证事实；供应商原始裁决与投票裁决后的
 *    四态分别落事件与点状态（同事务）。
 *
 * 安全/合规门（任一不满足即 fail-closed）：
 *  1) PII_ENCRYPTION_KEY 必须配置（解密 contact_point.value 才能在内存里得到地址）；
 *  2) data_provider.<provider> 行必须 ENABLED（kill switch）；默认 seed 为 DISABLED；
 *  3) source_policy.api.millionverifier.com 必须已登记且未 SUSPENDED、允许 enrichment/discovery 用途；
 *  4) 每个地址过 evaluateEmailGate（人名邮箱需 lawful_basis 或显式开关），命中 suppression 不触网；
 *     提交侧还会锁租户策略并重读抑制（供应商调用窗口内的新抑制只留事件、不写状态）；
 *  5) 幂等键 = sha256(pointId | providerKey | value密文 | 周期桶)；调用供应商前预查事件账，
 *     同桶内重跑不重复计费。
 *
 * 日志纪律：只打印点 id 与统计，绝不打印邮箱/域明文。
 */
import type { Prisma, PrismaClient } from '@prisma/client';
import {
  decryptPii,
  PII_PURPOSE,
} from '../../compliance/pii-crypto';
import { cleanEmail } from '../../acquisition/clean';
import {
  countConsecutiveUnknownRounds,
  emailDomainOfAddress,
  legacyCatchAllFromClass,
  transitionVerificationState,
  VALID_EMAIL_REVERIFY_DAYS,
  verifiedAtStateColumns,
  type EmailVerificationState,
  type VerificationEventVerdict,
} from '../../discovery/contact-point-verification-state';
import {
  applyCircuitOutcome,
  CIRCUIT_QUOTA_OPEN_MS,
  circuitAllowsCall,
  createInMemoryCircuitBreakerStore,
  type CircuitBreakerStore,
} from '../waterfall/circuit-breaker';
import type { LawfulBasis, LawfulBasisKind } from '../../discovery/provider-contract';
import { setEmailPointState } from '../../discovery/contact-point-writer';
import {
  buildVerificationRequestHash,
  recordContactPointVerificationEvent,
} from '../../discovery/contact-point-verification-event';
import {
  evaluateEmailGate,
  isValidLawfulBasis,
  resolveEmailVerificationPolicy,
  type EmailVerificationPolicy,
} from '../../discovery/compliance/email-verification-gate';
import {
  canonicalizeSuppressionValue,
  companyMatchesSuppression,
} from '../../discovery/suppression-value';
import { lockWorkspaceSuppressionPolicy } from '../../discovery/suppression-policy-lock';
import { scoreEmailPoint } from './verification-policy';
import type { EmailVerificationProvider } from './email-verification-provider';
import {
  eventVerdictFromProviderResult,
  runVerificationWaterfall,
} from './verification-waterfall';

export type ReverifyStopReason =
  | 'already_running'
  | 'cost_budget'
  | 'time_budget'
  | 'cancelled'
  | 'circuit_open';

export interface ReverifyProgress {
  processed: number;
  selected: number;
  providerCalls: number;
  costMicrousd: number;
}

export interface ReverifyOptions {
  dryRun: boolean;
  limit: number;
  ratePerSecond: number;
  workspaceId: string | null;
  /** 忽略 next_reverify_at 排期，直接按状态取（迁移后首跑用）。 */
  ignoreSchedule: boolean;
  /** 幂等周期桶（默认 UTC 日期 YYYY-MM-DD）。 */
  requestBucket: string;
  /** 可选单轮成本上限（微美元）；达到后停止后续外呼，不突破计费护栏。 */
  maxCostMicrousd?: number;
  /**
   * 为 true 时将同一 UTC 天内该 actor 已落账的 `cost_microusd` 计入 `maxCostMicrousd`，
   * 避免进程重启或人工补跑放大当日花费。
   */
  enforceDailyCostCap?: boolean;
  /** 可选单轮墙钟时间上限（毫秒）；超时后不再领取新点，正常返回已完成部分。 */
  maxDurationMs?: number;
  /** 批内点级并发度（缺省 1，钳制到 1..4）；仍共享全局 ratePerSecond 令牌与成本/熔断护栏。 */
  concurrency?: number;
  /** 最少可用健康验证器数；缺省为 providers.length >= 2 ? 2 : 1。 */
  minActiveProviders?: number;
}

export interface ReverifySummary {
  selected: number;
  duplicates: number;
  skippedSuppressed: number;
  skippedCompliance: number;
  providerCalls: number;
  errors: number;
  byState: Record<EmailVerificationState, number>;
  costMicrousd: number;
  /** 提前停止原因（正常跑完则为 null）。 */
  stopReason: ReverifyStopReason | null;
}

export const CONTACT_REVERIFY_SWEEP_LOCK_KEY = 'contact-reverify-sweep:single-flight';

const DAY_MS = 24 * 3_600_000;
const VALID_REVERIFY_TTL_MS = VALID_EMAIL_REVERIFY_DAYS * DAY_MS;
/** 合规门拦截冷却期（天）：避免无依据人名邮箱或域名禁联点每天排在队头占满名额。 */
export const COMPLIANCE_BLOCK_COOLDOWN_DAYS = 30;
const COMPLIANCE_BLOCK_COOLDOWN_MS = COMPLIANCE_BLOCK_COOLDOWN_DAYS * DAY_MS;
const MAX_SWEEP_CONCURRENCY = 4;

const inProcessReverifyLocks = new Set<string>();

function extractDatasourceUrlFromPrisma(
  prisma: PrismaClient,
  explicitUrl?: string | null,
): string | null {
  if (explicitUrl && explicitUrl.trim()) return explicitUrl.trim();
  const internal = prisma as unknown as {
    _engineConfig?: {
      overrideDatasources?: { db?: { url?: string } };
      datasources?: Array<{ url?: { value?: string } }>;
    };
  };
  const overrideUrl = internal._engineConfig?.overrideDatasources?.db?.url?.trim();
  if (overrideUrl) return overrideUrl;
  const dsUrl = internal._engineConfig?.datasources?.[0]?.url?.value?.trim();
  if (dsUrl) return dsUrl;
  const envUrl = process.env.DATABASE_URL?.trim();
  return envUrl || null;
}

function isTransactionPooledDatabaseUrl(rawUrl: string): boolean {
  try {
    return new URL(rawUrl).searchParams.get('pgbouncer')?.toLowerCase() === 'true';
  } catch {
    return false;
  }
}

function buildSingleConnectionLockUrl(rawUrl: string): string {
  const parsed = new URL(rawUrl);
  parsed.searchParams.set('connection_limit', '1');
  parsed.searchParams.set('pool_timeout', '15');
  return parsed.toString();
}

interface SingleFlightLockHandle {
  acquired: boolean;
  release: () => Promise<void>;
}

/**
 * 单飞互斥锁（定时活动与手动 CLI 共用同一 lockKey）：
 *  1) 进程内同步 Set：立即拦住同进程并发（避免同会话重入 pg_try_advisory_lock 或共享 mock 连接）；
 *  2) 跨进程独立单连接（connection_limit=1）会话级 `pg_try_advisory_lock`：
 *     全程不开长事务，正常结束主动 unlock + disconnect，进程异常退出随连接断开自动释放。
 */
async function acquireReverifySingleFlightLock(
  prisma: PrismaClient,
  lockKey: string,
  explicitLockUrl?: string | null,
): Promise<SingleFlightLockHandle> {
  if (inProcessReverifyLocks.has(lockKey)) {
    return { acquired: false, release: async () => undefined };
  }
  inProcessReverifyLocks.add(lockKey);

  if (typeof prisma.$queryRaw !== 'function') {
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        inProcessReverifyLocks.delete(lockKey);
      },
    };
  }

  const baseUrl = extractDatasourceUrlFromPrisma(prisma, explicitLockUrl);
  if (!baseUrl) {
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        inProcessReverifyLocks.delete(lockKey);
      },
    };
  }

  // 会话级 advisory lock 在 PgBouncer 事务池（pgbouncer=true）下不可靠：加锁与解锁可能落在不同后端，
  // 锁会泄漏或失效。此时拒绝执行（fail closed），宁可本轮不跑也不在无锁状态下付费外呼。
  if (isTransactionPooledDatabaseUrl(baseUrl)) {
    inProcessReverifyLocks.delete(lockKey);
    throw new Error('CONTACT_REVERIFY_LOCK_REQUIRES_SESSION_CONNECTION');
  }

  const ClientCtor = prisma.constructor as new (args: { datasourceUrl: string }) => PrismaClient;
  const lockClient = new ClientCtor({
    datasourceUrl: buildSingleConnectionLockUrl(baseUrl),
  });
  try {
    await lockClient.$connect();
    const rows = await lockClient.$queryRaw<Array<{ locked: boolean }>>`
      SELECT pg_try_advisory_lock(hashtextextended(${lockKey}, 0))::boolean AS locked
    `;
    if (!rows?.[0]?.locked) {
      await lockClient.$disconnect().catch(() => undefined);
      inProcessReverifyLocks.delete(lockKey);
      return { acquired: false, release: async () => undefined };
    }
    let released = false;
    return {
      acquired: true,
      release: async () => {
        if (released) return;
        released = true;
        try {
          await lockClient.$queryRaw`
            SELECT pg_advisory_unlock(hashtextextended(${lockKey}, 0))
          `;
        } catch {
          // 忽略断开时的解锁报错，连接关闭后 PG 自动释放会话锁。
        } finally {
          await lockClient.$disconnect().catch(() => undefined);
          inProcessReverifyLocks.delete(lockKey);
        }
      },
    };
  } catch (error) {
    await lockClient.$disconnect().catch(() => undefined);
    inProcessReverifyLocks.delete(lockKey);
    throw error;
  }
}

function isQuotaOrAuthError(error: string | null | undefined): boolean {
  return Boolean(error && /(?:quota|credit|insufficient|unauth|forbidden|401|402|403)/iu.test(error));
}

function createAbortError(): Error {
  return new DOMException('Reverify sweep aborted', 'AbortError');
}

function sleepAbortable(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  if (signal?.aborted) return Promise.reject(createAbortError());
  return new Promise<void>((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(createAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

class SweepInterruptError extends Error {
  constructor(readonly reason: ReverifyStopReason) {
    super(`REVERIFY_SWEEP_INTERRUPTED:${reason}`);
    this.name = 'SweepInterruptError';
  }
}

/**
 * 选点：email 点 + 四态过滤 + 排期过滤（next_reverify_at 到期或 VALID 满 90 天）
 * + 排除已 SUPPRESSED 公司 + 排除近 30 天内被 compliance_gate 拦截的点（无依据人名邮箱补齐 legal_basis 后自动恢复）。
 */
async function selectCandidates(
  prisma: PrismaClient,
  options: ReverifyOptions,
  states: EmailVerificationState[],
  now: Date,
  gatePolicy: EmailVerificationPolicy,
): Promise<
  Array<{
    id: string;
    workspaceId: string;
    value: string;
    sourceType?: string | null;
    verificationState: string;
    validSince: Date | null;
    nextReverifyAt: Date | null;
    legalBasis: string | null;
    contact: {
      id: string;
      company: { name: string; domain: string | null; status: string; dedupeKey: string };
    };
  }>
> {
  const validCutoff = new Date(now.getTime() - VALID_REVERIFY_TTL_MS);
  const blockedCutoff = new Date(now.getTime() - COMPLIANCE_BLOCK_COOLDOWN_MS);
  const scheduleOr: Prisma.ContactPointWhereInput[] = [{ nextReverifyAt: { lte: now } }];
  if (states.includes('VALID')) {
    scheduleOr.push(
      { verificationState: 'VALID', verifiedAt: { lte: validCutoff } },
      { verificationState: 'VALID', verifiedAt: null, validSince: { lte: validCutoff } },
    );
  }
  const blockedExclusions: Prisma.ContactPointWhereInput[] = [
    // suppression 拦截点在冷却期内不再重复占名额。
    {
      verificationEvents: {
        some: {
          providerKey: 'compliance_gate',
          verdict: 'blocked',
          createdAt: { gte: blockedCutoff },
          OR: [
            { detail: null },
            { detail: { not: 'lawful_basis_gate:personal_email_no_lawful_basis' } },
          ],
        },
      },
    },
  ];
  if (!gatePolicy.allowPersonalWithoutBasis) {
    // 缺 legal_basis 的人名邮箱在冷却期内不再每天占满名额；一旦补齐 legal_basis，下一轮立即恢复。
    blockedExclusions.push({
      legalBasis: null,
      verificationEvents: {
        some: {
          providerKey: 'compliance_gate',
          verdict: 'blocked',
          detail: 'lawful_basis_gate:personal_email_no_lawful_basis',
          createdAt: { gte: blockedCutoff },
        },
      },
    });
  }
  return prisma.contactPoint.findMany({
    where: {
      type: 'email',
      verificationState: { in: states },
      contact: {
        company: {
          status: { not: 'SUPPRESSED' },
        },
      },
      NOT: { OR: blockedExclusions },
      ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
      ...(options.ignoreSchedule ? {} : { OR: scheduleOr }),
    },
    select: {
      id: true,
      workspaceId: true,
      value: true,
      sourceType: true,
      verificationState: true,
      validSince: true,
      nextReverifyAt: true,
      legalBasis: true,
      contact: {
        select: {
          id: true,
          company: { select: { name: true, domain: true, status: true, dedupeKey: true } },
        },
      },
    },
    orderBy: [
      { nextReverifyAt: { sort: 'asc', nulls: 'last' } },
      { verifiedAt: { sort: 'asc', nulls: 'first' } },
      { id: 'asc' },
    ],
    take: options.limit,
  });
}

/** 供应商前置门：data_provider ENABLED + source_policy 已登记未 SUSPENDED（与 finder 共用）。 */
export { checkProviderGates } from '../provider-gates';

const OFFICIAL_WEBSITE_SOURCE_TYPES = new Set(['impressum', 'contact_page', 'homepage']);

/** 官网原文公示同域邮箱（非 pattern_guess）构成独立先验票；单独存在仍停 UNKNOWN，负票或 accept_all 仍优先。 */
function appendOfficialWebsitePriorVote(
  priorVotes: Array<{
    providerKey: string;
    state: EmailVerificationState;
    catchAllClass: never;
    acceptAll: boolean | null;
  }>,
  sourceType: string | null | undefined,
  emailDomain: string | null,
  companyDomain: string | null | undefined,
): void {
  if (!sourceType || !OFFICIAL_WEBSITE_SOURCE_TYPES.has(sourceType) || !emailDomain || !companyDomain) {
    return;
  }
  const normalizedCompanyDomain = canonicalizeSuppressionValue('domain', companyDomain);
  if (!normalizedCompanyDomain || emailDomain !== normalizedCompanyDomain) return;
  if (priorVotes.some((vote) => vote.providerKey === 'official_website_published')) return;
  priorVotes.push({
    providerKey: 'official_website_published',
    state: 'VALID',
    catchAllClass: 'unknown' as never,
    acceptAll: null,
  });
}

function resolveConfiguredResolverForPoint(
  resolver: EmailVerificationProvider | null | undefined,
  pointId: string,
  value: string,
  requestHashFor: (pointId: string, providerKey: string, value: string) => string,
): { provider: EmailVerificationProvider; requestHash: string } | null {
  if (!resolver || !resolver.isConfigured()) return null;
  return { provider: resolver, requestHash: requestHashFor(pointId, resolver.key, value) };
}

function buildReverifyEventOrClauses(
  candidateHashes: ReadonlyArray<{ provider: EmailVerificationProvider; requestHash: string }>,
  resolverHash: { provider: EmailVerificationProvider; requestHash: string } | null,
  complianceHash: string,
): Array<{ providerKey: string; requestHash: string }> {
  const clauses = candidateHashes.map(({ provider, requestHash }) => ({
    providerKey: provider.key,
    requestHash,
  }));
  if (resolverHash) {
    clauses.push({ providerKey: resolverHash.provider.key, requestHash: resolverHash.requestHash });
  }
  clauses.push({ providerKey: 'compliance_gate', requestHash: complianceHash });
  return clauses;
}

function selectPendingCatchAllResolver(
  resolverHash: { provider: EmailVerificationProvider; requestHash: string } | null,
  doneKeys: ReadonlySet<string>,
): EmailVerificationProvider | null {
  return resolverHash && !doneKeys.has(resolverHash.provider.key) ? resolverHash.provider : null;
}

function verdictFromResolvedState(state: EmailVerificationState): VerificationEventVerdict {
  if (state === 'VALID') return 'valid';
  if (state === 'INVALID') return 'invalid';
  if (state === 'CATCH_ALL_RISKY') return 'catch_all';
  return 'unknown';
}

/**
 * 再验证主循环（定时活动与手动 CLI 共用）。
 * 对每个候选：单飞锁 → 幂等预查 → suppression → 合规门 → 供应商调用（全局限流 + 熔断 + 时间/成本/取消检查）→
 * 投票裁决 → 事件账 + 点状态回写（同一事务）。
 */
export async function runReverifySweep(input: {
  prisma: PrismaClient;
  /** 可用验证器（有序：主验在前）。调用方负责过滤未配置者并逐家过 data_provider/source_policy 门。 */
  providers: EmailVerificationProvider[];
  /** 可选 catch-all 地址级解析器（Truelist）：仅当主验/二次确认判 accept_all/catch_all 且已过门时调用。 */
  catchAllResolver?: EmailVerificationProvider | null;
  options: ReverifyOptions;
  /** 默认 ['UNKNOWN', 'CATCH_ALL_RISKY']（保持手动 CLI 语义不变）；每日定时活动显式传入含 VALID。 */
  states?: EmailVerificationState[];
  /** 默认仅内存熔断 store（避免手动 CLI 改写 data_provider.config）；定时活动显式传入 PrismaCircuitBreakerStore。 */
  circuits?: CircuitBreakerStore;
  now?: () => Date;
  /** 事件账 actor（CLI / Schedule 各用自己的标识；缺省 'reverify-sweep'）。 */
  actorId?: string;
  /** 可选外部取消信号（如 Temporal activity cancellationSignal）。 */
  signal?: AbortSignal;
  /** 可选每点进度回调（如 Temporal activity heartbeat）。 */
  onProgress?: (progress: ReverifyProgress) => void;
  /** 可选专用单飞锁连接 URL（缺省从 prisma 实例自动提取）。 */
  lockDatabaseUrl?: string | null;
}): Promise<ReverifySummary> {
  const { prisma, options } = input;
  const actorId = input.actorId ?? 'reverify-sweep';
  const now = input.now ?? (() => new Date());
  const circuits = input.circuits ?? createInMemoryCircuitBreakerStore();
  const states = input.states ?? ['UNKNOWN', 'CATCH_ALL_RISKY'];
  const summary: ReverifySummary = {
    selected: 0,
    duplicates: 0,
    skippedSuppressed: 0,
    skippedCompliance: 0,
    providerCalls: 0,
    errors: 0,
    byState: { VALID: 0, INVALID: 0, CATCH_ALL_RISKY: 0, UNKNOWN: 0 },
    costMicrousd: 0,
    stopReason: null,
  };
  if (input.providers.length === 0) return summary;

  const gatePolicy = resolveEmailVerificationPolicy();
  if (options.dryRun) {
    const candidates = await selectCandidates(prisma, options, states, now(), gatePolicy);
    summary.selected = candidates.length;
    return summary;
  }

  const lock = await acquireReverifySingleFlightLock(
    prisma,
    CONTACT_REVERIFY_SWEEP_LOCK_KEY,
    input.lockDatabaseUrl,
  );
  if (!lock.acquired) {
    summary.stopReason = 'already_running';
    return summary;
  }

  try {
    const startedAtMs = Date.now();
    const sweepNow = now();

    // 当日已花费预查（仅在 enforceDailyCostCap=true 且配置了 maxCostMicrousd 时启用）。
    let priorSpentTodayMicrousd = 0;
    if (
      options.enforceDailyCostCap &&
      options.maxCostMicrousd !== undefined &&
      typeof prisma.contactPointVerificationEvent?.aggregate === 'function'
    ) {
      const dayStart = new Date(
        Date.UTC(sweepNow.getUTCFullYear(), sweepNow.getUTCMonth(), sweepNow.getUTCDate()),
      );
      const dayEnd = new Date(dayStart.getTime() + DAY_MS);
      const agg = await prisma.contactPointVerificationEvent.aggregate({
        where: {
          actorId,
          ...(options.workspaceId ? { workspaceId: options.workspaceId } : {}),
          createdAt: { gte: dayStart, lt: dayEnd },
        },
        _sum: { costMicrousd: true },
      });
      priorSpentTodayMicrousd = Number(agg._sum.costMicrousd ?? 0n);
      if (priorSpentTodayMicrousd >= options.maxCostMicrousd) {
        summary.stopReason = 'cost_budget';
        return summary;
      }
    }

    const candidates = await selectCandidates(prisma, options, states, sweepNow, gatePolicy);
    summary.selected = candidates.length;
    if (candidates.length === 0) return summary;

    // suppression 快照（每轮一次，按候选涉及的租户过滤；批内新增由提交侧复核兜底）。
    // 🔴 按租户分组匹配：owner/worker_ops 连接跨租户读，合并成一个池会把 A 租户的抑制应用到 B 的点上。
    type SuppressionRow = { workspaceId: string; type: string; value: string };
    const suppressionRows = await prisma.suppressionRecord.findMany({
      where: {
        type: { in: ['domain', 'company_name'] },
        revokedAt: null,
        workspaceId: { in: [...new Set(candidates.map((point) => point.workspaceId))] },
      },
      select: { workspaceId: true, type: true, value: true },
    });
    const suppressionByWorkspace = new Map<string, SuppressionRow[]>();
    for (const row of suppressionRows) {
      const bucket = suppressionByWorkspace.get(row.workspaceId) ?? [];
      bucket.push(row);
      suppressionByWorkspace.set(row.workspaceId, bucket);
    }
    const suppressionSets = (
      rows: ReadonlyArray<{ type: string; value: string }>,
    ): {
      domains: Set<string>;
    } => {
      const canonicalizeAll = (type: string) =>
        new Set(
          rows
            .filter((row) => row.type === type)
            .map((row) => canonicalizeSuppressionValue(type, row.value))
            .filter((value): value is string => value !== null),
        );
      return {
        domains: canonicalizeAll('domain'),
      };
    };

    const minInterval = Math.ceil(1000 / Math.max(1, options.ratePerSecond));
    const concurrency = Math.min(
      MAX_SWEEP_CONCURRENCY,
      Math.max(1, Math.trunc(options.concurrency ?? 1)),
    );
    const minActiveProviders = Math.max(
      1,
      Math.min(
        input.providers.length,
        options.minActiveProviders ?? (input.providers.length >= 2 ? 2 : 1),
      ),
    );
    const primaryProviderKey = input.providers[0]!.key;

    // 跨并发 worker 共享的串行限速令牌队列，确保真实外呼严格不超过 ratePerSecond，并支持即时取消。
    let rateChain: Promise<void> = Promise.resolve();
    let nextAllowedAt = 0;
    const waitForRateSlot = (signal?: AbortSignal): Promise<void> => {
      const ticket = rateChain.then(async () => {
        if (signal?.aborted) throw createAbortError();
        const waitMs = nextAllowedAt - Date.now();
        if (waitMs > 0) await sleepAbortable(waitMs, signal);
        if (signal?.aborted) throw createAbortError();
        nextAllowedAt = Math.max(Date.now(), nextAllowedAt) + minInterval;
      });
      rateChain = ticket.catch(() => undefined);
      return ticket;
    };

    /** 幂等键（每 provider 一个）：sha256(pointId | providerKey | 输入版本)。 */
    const requestHashFor = (pointId: string, providerKey: string, value: string) =>
      buildVerificationRequestHash(pointId, providerKey, `${value}|${options.requestBucket}`);

    let nextIndex = 0;
    let processedCount = 0;
    let stopReason: ReverifyStopReason | null = null;

    const checkStopBeforeCandidate = (): ReverifyStopReason | null => {
      if (stopReason) return stopReason;
      if (input.signal?.aborted) {
        stopReason = 'cancelled';
        return stopReason;
      }
      if (
        options.maxDurationMs !== undefined &&
        Date.now() - startedAtMs >= options.maxDurationMs
      ) {
        stopReason = 'time_budget';
        return stopReason;
      }
      if (
        options.maxCostMicrousd !== undefined &&
        priorSpentTodayMicrousd + summary.costMicrousd >= options.maxCostMicrousd
      ) {
        stopReason = 'cost_budget';
        return stopReason;
      }
      return null;
    };

    const reportProgress = (): void => {
      processedCount += 1;
      input.onProgress?.({
        processed: processedCount,
        selected: candidates.length,
        providerCalls: summary.providerCalls,
        costMicrousd: summary.costMicrousd,
      });
    };

    const processCandidate = async (point: (typeof candidates)[number]): Promise<void> => {
      if (checkStopBeforeCandidate()) return;
      const checkNow = now();
      const activeProviders: EmailVerificationProvider[] = [];
      let primaryAllowed = false;
      for (const provider of input.providers) {
        const circuitState = await circuits.load(provider.key);
        if (circuitAllowsCall(circuitState, checkNow)) {
          activeProviders.push(provider);
          if (provider.key === primaryProviderKey) primaryAllowed = true;
        }
      }
      // S4：主验熔断或健康验证器不足以完成双正票时立即停轮，绝不让贵的二次确认商单独当主验。
      if (!primaryAllowed || activeProviders.length < minActiveProviders) {
        stopReason ??= 'circuit_open';
        return;
      }

      const candidateHashes = activeProviders.map((provider) => ({
        provider,
        requestHash: requestHashFor(point.id, provider.key, point.value),
      }));
      const activeResolver =
        input.catchAllResolver &&
        circuitAllowsCall(await circuits.load(input.catchAllResolver.key), checkNow)
          ? input.catchAllResolver
          : null;
      const resolverHash = resolveConfiguredResolverForPoint(
        activeResolver,
        point.id,
        point.value,
        requestHashFor,
      );
      // 幂等预查（逐 provider）：同桶已处理过的验证器不再调用/不再计费；
      // 崩溃恢复时只补跑缺失的那几家（部分完成后重跑不会重复买主验）。
      const existingRows = await prisma.contactPointVerificationEvent.findMany({
        where: {
          workspaceId: point.workspaceId,
          contactPointId: point.id,
          OR: buildReverifyEventOrClauses(
            candidateHashes,
            resolverHash,
            requestHashFor(point.id, 'compliance_gate', point.value),
          ),
        },
        select: { providerKey: true, requestHash: true, verdict: true, catchAllClass: true },
      });
      const doneKeys = new Set(existingRows.map((row) => row.providerKey));
      if (doneKeys.has('compliance_gate')) {
        summary.duplicates += 1;
        reportProgress();
        return;
      }
      const pendingProviders = candidateHashes.filter(({ provider }) => !doneKeys.has(provider.key));
      if (pendingProviders.length === 0) {
        summary.duplicates += 1;
        reportProgress();
        return;
      }
      // 部分恢复：把本轮之外已记录的 provider 票重建回投票矩阵（blocked 行不构成投票）。
      const priorVotes = existingRows
        .filter((row) => row.providerKey !== 'compliance_gate' && row.verdict !== 'blocked')
        .map((row) => ({
          providerKey: row.providerKey,
          state:
            row.verdict === 'valid'
              ? ('VALID' as const)
              : row.verdict === 'invalid'
                ? ('INVALID' as const)
                : row.verdict === 'catch_all'
                  ? ('CATCH_ALL_RISKY' as const)
                  : ('UNKNOWN' as const),
          catchAllClass: (row.catchAllClass ?? 'unknown') as never,
          acceptAll: null,
        }));

      let email: string;
      try {
        email = decryptPii(point.value, {
          workspaceId: point.workspaceId,
          purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
        });
      } catch {
        console.warn(`跳过无法解密的点 ${point.id}（密钥/密文不匹配）`);
        summary.errors += 1;
        reportProgress();
        return;
      }
      const canonicalEmail = canonicalizeSuppressionValue('email', email);
      const domain = canonicalEmail
        ? canonicalizeSuppressionValue('domain', emailDomainOfAddress(canonicalEmail) ?? '')
        : null;
      const company = point.contact.company;
      appendOfficialWebsitePriorVote(priorVotes, point.sourceType, domain, company.domain);
      const wsSuppressionRows = suppressionByWorkspace.get(point.workspaceId) ?? [];
      const wsSuppression = suppressionSets(wsSuppressionRows);
      const isSuppressedBy = (
        rows: ReadonlyArray<{ type: string; value: string }>,
        sets: ReturnType<typeof suppressionSets>,
      ): boolean => {
        const companySuppressed =
          company.status === 'SUPPRESSED' || companyMatchesSuppression(rows, company);
        return (
          !canonicalEmail ||
          companySuppressed ||
          (!!domain && sets.domains.has(domain))
        );
      };
      const suppressed = isSuppressedBy(wsSuppressionRows, wsSuppression);
      const classified = cleanEmail(email);
      const storedBasis: LawfulBasis | undefined = point.legalBasis
        ? ({ basis: point.legalBasis as LawfulBasisKind } satisfies LawfulBasis)
        : undefined;
      const lawfulBasis = isValidLawfulBasis(storedBasis) ? storedBasis : undefined;
      const gate = evaluateEmailGate({
        email,
        kind: classified?.kind,
        lawfulBasis,
        suppressed,
        policy: gatePolicy,
      });

      const attemptedAt = now();
      if (!gate.allowed) {
        // 合规门拦截：只记事件（verdict=blocked，provider=compliance_gate），状态不变；
        // selectCandidates 会据此事件在冷却期内跳过该点，避免每天挤占名额。
        summary.skippedSuppressed += suppressed ? 1 : 0;
        summary.skippedCompliance += suppressed ? 0 : 1;
        await prisma.$transaction(async (tx) => {
          await recordContactPointVerificationEvent(tx, {
            workspaceId: point.workspaceId,
            contactPointId: point.id,
            providerKey: 'compliance_gate',
            method: 'third_party_api',
            verdict: 'blocked',
            detail: `lawful_basis_gate:${gate.reason}`,
            lawfulBasis: (lawfulBasis ?? null) as Record<string, unknown> | null,
            actorId,
            requestHash: requestHashFor(point.id, 'compliance_gate', point.value),
            createdAt: attemptedAt,
          });
        });
        reportProgress();
        return;
      }

      // 验证瀑布：主验 → （主验 VALID 时）二次确认 → （未收敛时）仲裁。
      const pendingCatchAllResolver = selectPendingCatchAllResolver(resolverHash, doneKeys);
      let pointCallsAttempted = 0;
      let outcome: Awaited<ReturnType<typeof runVerificationWaterfall>>;
      try {
        outcome = await runVerificationWaterfall({
          email,
          providers: pendingProviders.map(({ provider }) => provider),
          catchAllResolver: pendingCatchAllResolver,
          workspaceId: point.workspaceId,
          priorVotes,
          maxCalls: 6,
          signal: input.signal,
          beforeCall: async (provider) => {
            if (input.signal?.aborted) {
              stopReason ??= 'cancelled';
              throw new SweepInterruptError('cancelled');
            }
            if (pointCallsAttempted === 0) {
              const reason = checkStopBeforeCandidate();
              if (reason) throw new SweepInterruptError(reason);
              const latestCircuit = await circuits.load(provider.key);
              if (!circuitAllowsCall(latestCircuit, now())) {
                if (provider.key === primaryProviderKey) stopReason ??= 'circuit_open';
                throw new SweepInterruptError('circuit_open');
              }
            }
            await waitForRateSlot(input.signal);
            if (input.signal?.aborted) {
              stopReason ??= 'cancelled';
              throw new SweepInterruptError('cancelled');
            }
            pointCallsAttempted += 1;
          },
        });
      } catch (error) {
        if (error instanceof SweepInterruptError) {
          stopReason ??= error.reason;
          return;
        }
        if (input.signal?.aborted || (error instanceof Error && error.name === 'AbortError')) {
          stopReason ??= 'cancelled';
          return;
        }
        throw error;
      }

      const circuitNow = now();
      for (const step of outcome.steps) {
        const prevCircuit = await circuits.load(step.providerKey);
        const nextCircuit = applyCircuitOutcome(
          prevCircuit,
          step.result.error === null ? 'success' : 'failure',
          circuitNow,
          isQuotaOrAuthError(step.result.error)
            ? { immediateOpenMs: CIRCUIT_QUOTA_OPEN_MS }
            : undefined,
        );
        await circuits.save(step.providerKey, nextCircuit);
      }
      if (outcome.steps.length === 0) {
        reportProgress();
        return;
      }
      summary.providerCalls += outcome.providerCalls;
      summary.costMicrousd += outcome.costMicrousd;

      const resolved = outcome.resolved;
      const transitionVerdict = verdictFromResolvedState(resolved.state);
      // S3：当本轮仍未收敛（unknown/error）时，查询历史连续 unknown 轮次；
      // 连续 2 次后由 72h 切为 30 天慢重试并进入「建议复核」口径，不删除数据。
      let priorConsecutiveUnknowns = 0;
      if (transitionVerdict === 'unknown' || transitionVerdict === 'error') {
        const recentEvents = await prisma.contactPointVerificationEvent.findMany({
          where: {
            workspaceId: point.workspaceId,
            contactPointId: point.id,
            verdict: { not: 'blocked' },
          },
          orderBy: [{ createdAt: 'desc' }, { attemptNo: 'desc' }],
          take: 20,
          select: { verdict: true, detail: true, createdAt: true },
        });
        priorConsecutiveUnknowns = countConsecutiveUnknownRounds(recentEvents);
      }

      const transition = transitionVerificationState(
        {
          state: point.verificationState as EmailVerificationState,
          validSince: point.validSince,
          nextReverifyAt: point.nextReverifyAt,
        },
        {
          verdict: transitionVerdict,
          catchAllClass: resolved.catchAllClass,
          priorConsecutiveUnknowns,
        },
        attemptedAt,
      );
      // 归因：最后一个有效步骤（供应商错误的那步不配署名——它没产出裁决）。
      const lastStep =
        [...outcome.steps].reverse().find((step) => step.result.error === null) ??
        outcome.steps[outcome.steps.length - 1];

      await prisma.$transaction(async (tx) => {
        let lastEventId: string | null = null;
        for (const [index, step] of outcome.steps.entries()) {
          const isLast = index === outcome.steps.length - 1;
          const rawVerdict = eventVerdictFromProviderResult(step.result);
          const event = await recordContactPointVerificationEvent(tx, {
            workspaceId: point.workspaceId,
            contactPointId: point.id,
            providerKey: step.providerKey,
            method: step.result.method ?? 'third_party_api',
            verdict: rawVerdict,
            detail:
              `${step.result.detail}${step.result.error ? `;error=${step.result.error}` : ''}` +
              (isLast ? `;resolved=${resolved.state}/${resolved.reason}` : ''),
            catchAll: step.result.catchAll,
            catchAllClass: step.result.catchAllClass,
            score: scoreEmailPoint({
              state: step.result.state,
              catchAllClass: step.result.catchAllClass,
            }),
            costMicrousd: step.result.costMicrousd,
            lawfulBasis: (lawfulBasis ?? null) as Record<string, unknown> | null,
            actorId,
            requestHash: requestHashFor(point.id, step.providerKey, point.value),
            latencyMs: step.result.latencyMs,
            createdAt: attemptedAt,
          });
          if (event.id) lastEventId = event.id;
        }
        if (!lastEventId) return;
        await lockWorkspaceSuppressionPolicy(tx, point.workspaceId);
        const freshRows = await tx.suppressionRecord.findMany({
          where: {
            workspaceId: point.workspaceId,
            type: { in: ['domain', 'company_name'] },
            revokedAt: null,
          },
          select: { type: true, value: true },
        });
        if (isSuppressedBy(freshRows, suppressionSets(freshRows))) {
          summary.skippedSuppressed += 1;
          return;
        }
        const columns = verifiedAtStateColumns(transition);
        await setEmailPointState(tx, {
          pointId: point.id,
          state: columns.verificationState,
          status: columns.status,
          validSince: columns.validSince,
          verifiedAt: columns.verifiedAt,
          nextReverifyAt: columns.nextReverifyAt,
          confidence: columns.confidence,
          verificationProvider: lastStep.providerKey,
          verificationMethod: lastStep.result.method ?? 'third_party_api',
          ...(resolved.state === 'INVALID'
            ? { catchAll: 'unknown' as const, catchAllClass: null }
            : resolved.state === 'UNKNOWN'
              ? {}
              : {
                  catchAll: legacyCatchAllFromClass(resolved.catchAllClass),
                  catchAllClass: resolved.catchAllClass,
                }),
          lastVerificationEventId: lastEventId,
        });
      });
      if (outcome.steps.some((step) => step.result.error !== null)) summary.errors += 1;
      summary.byState[transition.state] += 1;
      reportProgress();
    };

    const workerLoop = async (): Promise<void> => {
      while (true) {
        if (checkStopBeforeCandidate()) break;
        const idx = nextIndex;
        if (idx >= candidates.length) break;
        nextIndex += 1;
        await processCandidate(candidates[idx]!);
      }
    };

    const workerCount = Math.min(concurrency, candidates.length);
    await Promise.all(Array.from({ length: workerCount }, () => workerLoop()));
    summary.stopReason = stopReason;
    return summary;
  } finally {
    await lock.release();
  }
}
