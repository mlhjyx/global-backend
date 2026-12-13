import { patched, proxyActivities } from '@temporalio/workflow';
import type { SanctionsRefreshActivities } from './sanctions-refresh.activities';

const AUTO_RESCREEN_DELIVERED_PATCH = 'sanctions-auto-rescreen-delivered-v1';

const { refreshSanctionsLists } = proxyActivities<SanctionsRefreshActivities>({
  startToCloseTimeout: '45 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 2 },
});

const { rescreenDeliveredBuyers } = proxyActivities<SanctionsRefreshActivities>({
  startToCloseTimeout: '45 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});

export async function sanctionsRefreshWorkflow(): Promise<{ sources: number }> {
  const result = await refreshSanctionsLists();
  if (result.sources > 0 && patched(AUTO_RESCREEN_DELIVERED_PATCH)) {
    await rescreenDeliveredBuyers();
  }
  return result;
}
