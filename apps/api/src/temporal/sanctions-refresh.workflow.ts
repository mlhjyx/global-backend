import { proxyActivities } from '@temporalio/workflow';
import type { SanctionsRefreshActivities } from './sanctions-refresh.activities';

const { refreshSanctionsLists } = proxyActivities<SanctionsRefreshActivities>({
  startToCloseTimeout: '45 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 2 },
});

export async function sanctionsRefreshWorkflow(): Promise<{ sources: number }> {
  return refreshSanctionsLists();
}
