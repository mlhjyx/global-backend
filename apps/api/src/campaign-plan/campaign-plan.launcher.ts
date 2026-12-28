import { Injectable, Logger, ServiceUnavailableException } from '@nestjs/common';
import { TemporalClient } from '../temporal/temporal.client';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import { resolveCustomerTaskQueue } from '../temporal/tenant-task-queues';
import type { CampaignPlanningWorkflowInput } from '../temporal/campaign-planning.workflow';

export interface CampaignPlanDraftLaunchInput {
  readonly workspaceId: string;
  readonly campaignId: string;
  readonly jobId: string;
  readonly objective: string;
  readonly icpId?: string;
  readonly audienceSizeCap?: number;
  readonly budgetCapMicros?: number;
  /** M2.2：允许的自动重规划轮数（0–2）。 */
  readonly maxReplans?: number;
  readonly previousPlan?: unknown;
  readonly replanReason?: { readonly code: 'HUMAN_DECLINE'; readonly detail?: string };
  readonly operationAccountKey: string;
}

/**
 * 启动 `campaignPlanningWorkflow`：workflowId 绑定 jobId，同一 job 重复触发由
 * Temporal 按 WorkflowId 去重（gain-saas 侧另有「同一 campaign 仅一个活跃 job」索引）。
 */
@Injectable()
export class CampaignPlanLauncher {
  private readonly log = new Logger(CampaignPlanLauncher.name);

  constructor(private readonly temporal: TemporalClient) {}

  async launch(input: CampaignPlanDraftLaunchInput): Promise<void> {
    try {
      await this.temporal.client.workflow.start('campaignPlanningWorkflow', {
        taskQueue: resolveCustomerTaskQueue('interactive'),
        workflowId: formatTenantWorkflowId(input.workspaceId, 'campaign-plan', input.jobId),
        // ch08 §3.1.4：规划是「单次推理 + 至多两轮重规划」，60 分钟是宽上限。没有总时限时，
        // worker 丢失 / workflow task 卡住会让 job 永久 PENDING/RUNNING，同 campaign 再也无法发起。
        // 超时由 Temporal 终止执行；SaaS 侧 stale reaper（75 分钟 = 60 + 15 分钟余量）是第二道兜底。
        workflowExecutionTimeout: '60 minutes',
        workflowRunTimeout: '50 minutes',
        workflowTaskTimeout: '30 seconds',
        args: [
          {
            ...input,
            maxReplans: input.maxReplans ?? 0,
            executionContractVersion: 3,
          } satisfies CampaignPlanningWorkflowInput,
        ],
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message.includes('already started')) {
        this.log.log(`campaign plan already running (${input.jobId})`);
        return;
      }
      throw new ServiceUnavailableException({
        error: {
          code: 'CAMPAIGN_PLAN_LAUNCH_FAILED',
          message: 'CAMPAIGN_PLAN_LAUNCH_FAILED',
        },
      });
    }
  }
}
