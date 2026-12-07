import { proxyActivities } from '@temporalio/workflow';
import type { ContactReverifyActivities } from './contact-reverify.activities';

const { contactReverifySweepOnce } = proxyActivities<ContactReverifyActivities>({
  // 活动内自带 15 分钟墙钟预算（CONTACT_REVERIFY_MAX_DURATION_MS）与单飞锁，
  // 留 5 分钟收尾余量；heartbeatTimeout 2 分钟保活并及时感知取消；
  // maximumAttempts=1 防止付费外呼活动在超时后由 Temporal 自动重叠重试。
  startToCloseTimeout: '20 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});

export interface ContactReverifySweepInput {
  /** 每轮候选上限（缺省 500，activity 内再钳制到 1..1000）。 */
  limit?: number;
}

/**
 * P1-19 / DC5a：每日存量邮箱再验证（由 API 内 SweepSchedulerService 按 24h 分桶调度）。
 *
 * 护栏：可通过 `CONTACT_REVERIFY_SWEEP_ENABLED=off` 独立暂停；活动内执行供应商凭据 +
 * `data_provider=ENABLED` + `source_policy` + 熔断（主验健康且可用验证器 ≥ 2）四重门，
 * 并由单飞锁、15 分钟墙钟预算、限速与单日/单轮成本上限（`CONTACT_REVERIFY_MAX_COST_MICROUSD`，
 * 默认 $10）约束付费外呼。
 */
export async function contactReverifySweepWorkflow(
  input: ContactReverifySweepInput = {},
): Promise<Awaited<ReturnType<ContactReverifyActivities['contactReverifySweepOnce']>>> {
  return contactReverifySweepOnce(input);
}
