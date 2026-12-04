import { appendRunEvent } from '../discovery/run2/run-events';
import type { PrismaService } from '../prisma/prisma.service';
import { collectAcquisitionCalls } from '../runtime/acquisition-call-observation';

export function observeDiscoveryActivity<T>(
  prisma: PrismaService,
  scope: {
    workspaceId: string;
    runId: string;
    phase: 'l0' | 'l1' | 'contacts';
    attempt?: number;
    activityId?: string;
    queryOrdinal?: number;
    companyId?: string;
  },
  work: () => Promise<T>,
): Promise<T> {
  const { workspaceId, runId, phase, ...keys } = scope;
  return collectAcquisitionCalls({ phase, companyId: scope.companyId }, work, batch =>
    prisma.withWorkspace(workspaceId, tx => appendRunEvent(tx as never, {
      workspaceId,
      runId,
      type: 'company_enrichment_observed',
      payload: { stage: 'acquisition_calls', version: 1, phase, ...keys, ...batch },
    }), { maxWait: 500, timeout: 1500 }),
  );
}
