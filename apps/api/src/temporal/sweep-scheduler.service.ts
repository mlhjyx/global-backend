/**
 * R7-A（2026-11-04，设计 §6.4）：客户侧周期 sweep 的 API 内调度器。
 *
 * 平台迁移（2026-10-31）后，客户侧周期任务全部停摆：`ensurePlatformSchedules` 在 src 里没有
 * 调用方，且 `temporal-customer-client` 机器身份在平台集群上没有 ScheduleService 权限。
 * 这个调度器只用**被允许的 StartWorkflowExecution**：
 *   - 每个 sweep 按周期分桶，workflowId = `<scheduleId>-<period>`，REJECT_DUPLICATE 天然去重/防叠跑；
 *   - 启动时先补跑一次（catch-up），之后每 `SWEEP_SCHEDULER_TICK`（默认 1m）检查一次；
 *   - `SWEEP_SCHEDULER_ENABLED=off` 可整体关闭。
 */
import { Injectable, OnModuleDestroy, OnModuleInit } from '@nestjs/common';
import { WorkflowIdReusePolicy } from '@temporalio/client';
import { TemporalClient } from './temporal.client';
import {
  BACKLOG_SWEEP_SCHEDULE_ID,
  CONTACT_REVERIFY_SWEEP_SCHEDULE_ID,
  CONTACT_REVERIFY_SWEEP_WORKFLOW,
  CONTACT_WEEKLY_REPORT_SCHEDULE_ID,
  CONTACT_WEEKLY_REPORT_WORKFLOW,
  EXTERNAL_INTENT_SWEEP_SCHEDULE_ID,
  EXTERNAL_INTENT_SWEEP_WORKFLOW,
  RAW_RETENTION_SWEEP_SCHEDULE_ID,
  RAW_RETENTION_SWEEP_WORKFLOW,
  SELLER_DOCUMENT_PENDING_CLEANUP_SCHEDULE_ID,
  SELLER_DOCUMENT_PENDING_CLEANUP_WORKFLOW,
  UNDERSTANDING_TASK_QUEUE,
  SANCTIONS_REFRESH_SCHEDULE_ID,
  SANCTIONS_REFRESH_WORKFLOW,
  DISCOVERY_STALE_RUN_SWEEP_SCHEDULE_ID,
  DISCOVERY_STALE_RUN_SWEEP_WORKFLOW,
} from './understanding.constants';

interface SweepDefinition {
  scheduleId: string;
  workflowType: string;
  everyEnv?: string;
  everyDefault: string;
  args: unknown[];
  workflowExecutionTimeout?: string;
}

export const CUSTOMER_SWEEPS: readonly SweepDefinition[] = Object.freeze([
  // Backlog execution requires a platform authority binding that is not available yet.
  { scheduleId: 'measurement-rollup', workflowType: 'measurementRollupWorkflow', everyDefault: '24h', args: [{}], workflowExecutionTimeout: '30 minutes' },
  { scheduleId: EXTERNAL_INTENT_SWEEP_SCHEDULE_ID, workflowType: EXTERNAL_INTENT_SWEEP_WORKFLOW, everyEnv: 'EXTERNAL_INTENT_SWEEP_EVERY', everyDefault: '6h', args: [{}] },
  { scheduleId: RAW_RETENTION_SWEEP_SCHEDULE_ID, workflowType: RAW_RETENTION_SWEEP_WORKFLOW, everyEnv: 'RAW_RETENTION_SWEEP_EVERY', everyDefault: '24h', args: [{}] },
  { scheduleId: SANCTIONS_REFRESH_SCHEDULE_ID, workflowType: SANCTIONS_REFRESH_WORKFLOW, everyEnv: 'SANCTIONS_REFRESH_EVERY', everyDefault: '24h', args: [], workflowExecutionTimeout: '2 hours' },
  // B3（审计 F2）：stale-run 看门狗——租约+余量（215m）仍 RUNNING 的 run 自动收尾 FAILED。
  { scheduleId: DISCOVERY_STALE_RUN_SWEEP_SCHEDULE_ID, workflowType: DISCOVERY_STALE_RUN_SWEEP_WORKFLOW, everyEnv: 'DISCOVERY_STALE_RUN_SWEEP_EVERY', everyDefault: '10m', args: [{}], workflowExecutionTimeout: '30 minutes' },
  { scheduleId: SELLER_DOCUMENT_PENDING_CLEANUP_SCHEDULE_ID, workflowType: SELLER_DOCUMENT_PENDING_CLEANUP_WORKFLOW, everyEnv: 'SELLER_DOCUMENT_PENDING_CLEANUP_EVERY', everyDefault: '1h', args: [{}], workflowExecutionTimeout: '15 minutes' },
  // P1-19 / DC5a：存量邮箱复核（VALID 满 90 天 + next_reverify_at 到期），遵守既有 provider 门/熔断/配额/限速/成本护栏。
  { scheduleId: CONTACT_REVERIFY_SWEEP_SCHEDULE_ID, workflowType: CONTACT_REVERIFY_SWEEP_WORKFLOW, everyEnv: 'CONTACT_REVERIFY_SWEEP_EVERY', everyDefault: '24h', args: [{}], workflowExecutionTimeout: '45 minutes' },
  // P1-17 / DC5a：联系人工程周报（只读聚合 + 写入 contact_metrics_snapshot，无外部调用）。
  { scheduleId: CONTACT_WEEKLY_REPORT_SCHEDULE_ID, workflowType: CONTACT_WEEKLY_REPORT_WORKFLOW, everyEnv: 'CONTACT_WEEKLY_REPORT_EVERY', everyDefault: '168h', args: [{}], workflowExecutionTimeout: '20 minutes' },
]);

const DURATION = /^(\d+)\s*(ms|s|m|h|d)$/i;

export function parseSweepDuration(text: string | undefined): number | null {
  if (!text) return null;
  const match = DURATION.exec(text.trim());
  if (!match) return null;
  const value = Number(match[1]);
  const unit = match[2]!.toLowerCase();
  const factor =
    unit === 'ms' ? 1 : unit === 's' ? 1_000 : unit === 'm' ? 60_000 : unit === 'h' ? 3_600_000 : 86_400_000;
  const ms = value * factor;
  return ms > 0 && Number.isSafeInteger(ms) ? ms : null;
}

function schedulerEnabled(): boolean {
  return !/^(0|false|off|no)$/i.test((process.env.SWEEP_SCHEDULER_ENABLED ?? 'true').trim());
}

@Injectable()
export class SweepSchedulerService implements OnModuleInit, OnModuleDestroy {
  private timer?: NodeJS.Timeout;
  private ticking = false;

  constructor(private readonly temporal: TemporalClient) {}

  async onModuleInit(): Promise<void> {
    if (!schedulerEnabled()) {
      console.log('[sweep-scheduler] disabled by SWEEP_SCHEDULER_ENABLED');
      return;
    }
    console.warn(`[sweep-scheduler] ${BACKLOG_SWEEP_SCHEDULE_ID} blocked: EXECUTION_BUDGET_PLATFORM_AUTHORITY_REQUIRED`);
    // 启动补跑：错过周期桶的 sweep 立刻补一次（workflowId 去重保证不会与在跑实例叠跑）。
    await this.tick();
    const tickMs = Math.max(parseSweepDuration(process.env.SWEEP_SCHEDULER_TICK) ?? 60_000, 5_000);
    this.timer = setInterval(() => {
      void this.tick();
    }, tickMs);
    this.timer.unref?.();
    console.log(`[sweep-scheduler] started (tick ${tickMs}ms)`);
  }

  onModuleDestroy(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** 检查并补起所有到期的 sweep；测试直接调用并注入时间。 */
  async tick(now: Date = new Date()): Promise<void> {
    if (this.ticking) return;
    this.ticking = true;
    try {
      for (const sweep of CUSTOMER_SWEEPS) {
        await this.startPeriodBucket(sweep, now);
      }
    } finally {
      this.ticking = false;
    }
  }

  private async startPeriodBucket(sweep: SweepDefinition, now: Date): Promise<void> {
    const daily = sweep.scheduleId === 'measurement-rollup';
    if (daily && /^(0|false|off|no)$/i.test(process.env.MEASUREMENT_ROLLUP_ENABLED?.trim() ?? '')) return;
    const everyMs = parseSweepDuration(sweep.everyEnv ? process.env[sweep.everyEnv] : undefined)
      ?? parseSweepDuration(sweep.everyDefault);
    if (!everyMs) return;
    const period = Math.floor(now.getTime() / everyMs);
    // The reporting window and the idempotency key must refer to the same complete UTC day.
    const day = daily ? new Date((period - 1) * everyMs).toISOString().slice(0, 10) : undefined;
    const workflowId = `${sweep.scheduleId}-${day ?? period}`;
    try {
      // 以工作流类型名字符串启动（与 relay 的 startWorkflowIdempotent 同一 API）；sweep 的
      // 输入/超时是按调度定义的动态值，SDK 的静态泛型在这里收窄不了，故按契约形状传入。
      await this.temporal.client.workflow.start(sweep.workflowType, {
        taskQueue: UNDERSTANDING_TASK_QUEUE,
        workflowId,
        workflowIdReusePolicy: WorkflowIdReusePolicy.REJECT_DUPLICATE,
        args: day ? [{ day }] : sweep.args,
        ...(sweep.workflowExecutionTimeout
          ? { workflowExecutionTimeout: sweep.workflowExecutionTimeout }
          : {}),
      } as never);
    } catch (error) {
      // 同一周期的实例已在跑/已结束（REJECT_DUPLICATE）：下一轮自然跳过，不告警。
      if (/already|AlreadyStarted|WorkflowExecutionAlreadyStarted/i.test(String(error))) return;
      console.warn(
        `[sweep-scheduler] ${sweep.scheduleId} could not start (${workflowId}): ${
          error instanceof Error ? error.message.slice(0, 160) : String(error).slice(0, 160)
        }`,
      );
    }
  }
}
