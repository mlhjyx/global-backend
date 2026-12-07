import type { PrismaClient } from '@prisma/client';
import {
  checkProviderGates,
  runReverifySweep,
  type ReverifySummary,
} from '../enrichment/verification/reverify-sweep';
import type { EmailVerificationProvider } from '../enrichment/verification/email-verification-provider';
import {
  gateConfiguredCatchAllResolver,
  resolveConfiguredVerificationProviders,
  withSmtpProbeFallback,
} from '../enrichment/verification/provider-pool';
import {
  circuitAllowsCall,
  PrismaCircuitBreakerStore,
  type CircuitBreakerStore,
} from '../enrichment/waterfall/circuit-breaker';
import type { ExecutionBroker } from '../tools/tool-contract';
import {
  throwIfActivityCancelled,
  withActivityHeartbeat,
} from './activity-heartbeat';

/**
 * P1-19 / DC5a：CONTACT_REVERIFY_SWEEP 的活动（由 SweepSchedulerService 每日调度，
 * 可通过 `CONTACT_REVERIFY_SWEEP_ENABLED=off` 单独关闭）。
 *
 * worker_ops 连接（跨租户批处理是预期——与 CLI 同语义，取数/落库全部复用
 * `runReverifySweep`，并共用同一个 PG 单飞锁防叠跑）。前置门（env 开关、凭据、
 * data_provider/source_policy、熔断后主验健康且可用验证器 ≥ 2）任一不满足 →
 * `status='skipped'`，零供应商调用、零成本。
 */
export type ContactReverifySweepResult =
  | { status: 'skipped'; reason: string; summary: null }
  | { status: 'ran'; reason: null; summary: ReverifySummary };

function envPositiveInt(name: string, fallback: number, min: number, max: number): number {
  const parsed = Number.parseInt(process.env[name] ?? '', 10);
  return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
}

function reverifySweepEnabled(): boolean {
  return !/^(0|false|off|no)$/i.test((process.env.CONTACT_REVERIFY_SWEEP_ENABLED ?? 'true').trim());
}

export function createContactReverifyActivities(deps: {
  /** app_user 连接，用于只读平台门控（data_provider / source_policy）；缺省回退 ownerDb 供单测/脚本兼容。 */
  prisma?: PrismaClient;
  ownerDb: PrismaClient;
  /** 可选专用单飞锁连接 URL（生产传 CUSTOMER_WORKER_OPS_DATABASE_URL；缺省从 ownerDb 自动提取）。 */
  lockDatabaseUrl?: string | null;
  /** 工具型验证器（SMTP 兜底票）的出网闸门；worker 组合根注入，缺省时兜底票不参与。 */
  broker?: ExecutionBroker;
  /** 测试注入点；生产从 env 构造验证器池（主验在前）。 */
  providers?: EmailVerificationProvider[];
  /** 可选测试注入点；生产按 TRUELIST_API_KEY + data_provider.truelist=ENABLED + source_policy 门控解析。 */
  catchAllResolver?: EmailVerificationProvider | null;
  /** 可选熔断存储注入点；生产基于 catalogDb 持久化并带内存镜像。 */
  circuits?: CircuitBreakerStore;
  now?: () => Date;
}) {
  const catalogDb = deps.prisma ?? deps.ownerDb;
  const circuits = deps.circuits ?? new PrismaCircuitBreakerStore(catalogDb);
  return {
    async contactReverifySweepOnce(args: { limit?: number } = {}): Promise<ContactReverifySweepResult> {
      if (!reverifySweepEnabled()) {
        console.log('[contact-reverify] skipped: disabled_by_env');
        return { status: 'skipped', reason: 'disabled_by_env', summary: null };
      }
      const now = deps.now ?? (() => new Date());
      const currentNow = now();
      const requestBucket = currentNow.toISOString().slice(0, 10);

      return withActivityHeartbeat(
        { activity: 'contactReverifySweepOnce', requestBucket },
        async (activityCtx) => {
          const configured = (deps.providers ?? resolveConfiguredVerificationProviders()).filter(
            (provider) => provider.isConfigured(),
          );
          // 1) 逐家过 data_provider（kill switch）+ source_policy 门；全被关掉则零调用。
          const gated: EmailVerificationProvider[] = [];
          const closed: string[] = [];
          for (const candidate of configured) {
            const gates = await checkProviderGates(catalogDb, candidate);
            if (gates.ok) gated.push(candidate);
            else closed.push(`${candidate.key}: ${gates.reason}`);
          }
          // 2) S4：先过熔断再决定是否追加 SMTP 兜底票，绝不让贵的二次确认商（如 Emailable）
          // 在主验熔断时单独顶替主验席位。
          const healthyGated: EmailVerificationProvider[] = [];
          const circuitOpen: string[] = [];
          for (const provider of gated) {
            const circuitState = await circuits.load(provider.key);
            if (circuitAllowsCall(circuitState, currentNow)) healthyGated.push(provider);
            else circuitOpen.push(provider.key);
          }
          const primaryGated = gated[0];
          if (primaryGated && circuitOpen.includes(primaryGated.key)) {
            const reason = `primary_provider_circuit_open(${circuitOpen.join(',')})`;
            console.log(`[contact-reverify] skipped: ${reason}`);
            return { status: 'skipped', reason, summary: null };
          }
          // 3) 门后且未熔断的外部验证器不足 2 家时追加零成本 SMTP 探测兜底票（开关/杀切/broker 缺省则不追加）。
          const fallback = await withSmtpProbeFallback(healthyGated, {
            prisma: catalogDb,
            ...(deps.broker ? { broker: deps.broker } : {}),
          });
          const usable: EmailVerificationProvider[] = [];
          for (const provider of fallback.providers) {
            if (healthyGated.includes(provider)) {
              usable.push(provider);
              continue;
            }
            const circuitState = await circuits.load(provider.key);
            if (circuitAllowsCall(circuitState, currentNow)) usable.push(provider);
            else circuitOpen.push(provider.key);
          }
          if (fallback.note) console.log(`[contact-reverify] smtp fallback skipped: ${fallback.note}`);
          if (usable.length === 0) {
            const reason =
              gated.length > 0 && circuitOpen.length > 0
                ? `provider_circuit_open(${circuitOpen.join(',')})`
                : configured.length === 0
                  ? 'provider_unconfigured'
                  : `provider_gate_closed(${closed.join(';')})`;
            console.log(`[contact-reverify] skipped: ${reason}`);
            return { status: 'skipped', reason, summary: null };
          }
          // 双正票规则（与 contact-discovery-core.ts 一致）：少于 2 家可用验证器时不白花钱调付费验证。
          if (usable.length < 2) {
            const reason =
              circuitOpen.length > 0
                ? `insufficient_providers_circuit_open(usable=${usable.map((p) => p.key).join(',')};open=${circuitOpen.join(',')})`
                : `insufficient_providers_for_dual_vote(${usable.map((p) => p.key).join(',')})`;
            console.log(`[contact-reverify] skipped: ${reason}`);
            return { status: 'skipped', reason, summary: null };
          }

          const limit = Math.min(
            Math.max(args.limit ?? envPositiveInt('CONTACT_REVERIFY_MAX_PER_ROUND', 500, 1, 1000), 1),
            1000,
          );
          const maxCostMicrousd = envPositiveInt(
            'CONTACT_REVERIFY_MAX_COST_MICROUSD',
            10_000_000,
            100_000,
            50_000_000,
          );
          // 墙钟预算默认 15 分钟（留足 5 分钟给 startToCloseTimeout='20 minutes' 收尾）。
          const maxDurationMs = envPositiveInt(
            'CONTACT_REVERIFY_MAX_DURATION_MS',
            15 * 60_000,
            60_000,
            18 * 60_000,
          );
          // 点级小并发（默认 3，钳制 1..4）：掩盖 1.5s–8s 供应商 HTTP RTT，同时严格受全局限速约束。
          const concurrency = envPositiveInt('CONTACT_REVERIFY_CONCURRENCY', 3, 1, 4);

          const rawCatchAllResolver =
            deps.catchAllResolver !== undefined
              ? deps.catchAllResolver
              : await gateConfiguredCatchAllResolver(catalogDb);
          const catchAllResolver =
            rawCatchAllResolver &&
            circuitAllowsCall(await circuits.load(rawCatchAllResolver.key), currentNow)
              ? rawCatchAllResolver
              : null;

          const summary = await runReverifySweep({
            prisma: deps.ownerDb,
            providers: usable,
            catchAllResolver,
            circuits,
            states: ['UNKNOWN', 'CATCH_ALL_RISKY', 'VALID'],
            actorId: 'contact-reverify-sweep',
            lockDatabaseUrl: deps.lockDatabaseUrl,
            signal: activityCtx?.cancellationSignal,
            onProgress: (progress) => {
              if (activityCtx && !activityCtx.cancellationSignal.aborted) {
                activityCtx.heartbeat({
                  activity: 'contactReverifySweepOnce',
                  requestBucket,
                  processed: progress.processed,
                  selected: progress.selected,
                  providerCalls: progress.providerCalls,
                  costMicrousd: progress.costMicrousd,
                });
              }
            },
            options: {
              dryRun: false,
              limit,
              ratePerSecond: envPositiveInt('CONTACT_REVERIFY_RATE', 2, 1, 50),
              workspaceId: null,
              ignoreSchedule: false,
              requestBucket,
              maxCostMicrousd,
              enforceDailyCostCap: true,
              maxDurationMs,
              concurrency,
              minActiveProviders: 2,
            },
            now,
          });

          if (summary.stopReason === 'already_running') {
            console.log('[contact-reverify] skipped: already_running');
            return { status: 'skipped', reason: 'already_running', summary: null };
          }

          const blocked = summary.skippedSuppressed + summary.skippedCompliance;
          const blockedRatio =
            summary.selected > 0
              ? `${((blocked / summary.selected) * 100).toFixed(1)}%`
              : '0.0%';
          // 结构化统计日志（无 PII；含 blocked 占比与提前停止原因，方便上线后观测）。
          console.log(
            `[contact-reverify] selected=${summary.selected} calls=${summary.providerCalls} ` +
              `dup=${summary.duplicates} blocked=${blocked}/${summary.selected} (${blockedRatio}) ` +
              `errors=${summary.errors} costMicrousd=${summary.costMicrousd} ` +
              `stopReason=${summary.stopReason ?? 'completed'} states=${JSON.stringify(summary.byState)}`,
          );
          if (summary.providerCalls === 0 && blocked > 0) {
            console.warn(
              `[contact-reverify] zero effective verifications with compliance/suppression blocks ` +
                `(selected=${summary.selected}, suppressed=${summary.skippedSuppressed}, ` +
                `compliance=${summary.skippedCompliance}, blockedRatio=${blockedRatio})`,
            );
          }

          // 若活动在运行中被 Temporal 取消，待锁释放与日志落盘后再上抛 CancelledFailure。
          throwIfActivityCancelled(activityCtx, 'CONTACT_REVERIFY_CANCELLED');

          return { status: 'ran', reason: null, summary };
        },
        30_000,
      );
    },
  };
}

export type ContactReverifyActivities = ReturnType<typeof createContactReverifyActivities>;
