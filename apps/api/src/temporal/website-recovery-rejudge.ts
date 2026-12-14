import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { scopeIndependentEnrichment } from '../discovery/enrichment-identity';
import { loadIcpBrief, type FitJudgeCompany } from '../discovery/fit-judge';
import { judgeContractMode } from '../discovery/fit-judge-v2';
import { prepareJudgeCall } from '../discovery/judgment/judge-run';
import { CUSTOMER_COMMAND_VERSION } from './customer-command';

type Scope = { workspaceId: string; companyId: string; icpId: string };
type Tx = Prisma.TransactionClient;

export async function recoveryLead(tx: Tx, scope: Scope) {
  const lead = await tx.lead.findFirst({
    where: { AND: representativeLeadWhere(), workspaceId: scope.workspaceId, canonicalCompanyId: scope.companyId, icpId: scope.icpId },
    select: {
      id: true, status: true, queue: true, fitVerdict: true,
      decisions: { where: { action: 'reject' }, select: { action: true }, take: 1 },
    },
  });
  if (!lead) return { reason: 'no_lead' } as const;
  if (lead.status === 'SUPPRESSED' || lead.queue === 'suppressed') return { reason: 'suppressed' } as const;
  if (lead.status === 'REJECTED' && lead.decisions.length) return { reason: 'human_rejected' } as const;
  if (['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status)) return { reason: 'accepted' } as const;
  return { reason: 'eligible', lead } as const;
}

export function recoverySnapshot(company: FitJudgeCompany, brief: Awaited<ReturnType<typeof loadIcpBrief>>) {
  const { inputDigest, prompt } = prepareJudgeCall(brief, {
    ...company, attributes: scopeIndependentEnrichment(company),
  });
  return { inputDigest, promptHash: prompt.promptHash, rubricVersion: prompt.rubricVersion };
}

// The outbox unique event_id is the concurrency fence. Never key on a probe time or retry id.
export function recoveryEventId(scope: Scope, snapshot: ReturnType<typeof recoverySnapshot>) {
  const hex = createHash('sha256').update(JSON.stringify([
    'website-recovery', scope.workspaceId, scope.icpId, scope.companyId,
    snapshot.inputDigest, snapshot.promptHash, snapshot.rubricVersion,
  ])).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}

export async function enqueueRecoveryRejudge(
  tx: Tx, scope: Scope, before: FitJudgeCompany, after: FitJudgeCompany, commandId: string,
) {
  const { workspaceId, companyId, icpId } = scope;
  const brief = await loadIcpBrief(tx, icpId);
  const current = recoverySnapshot(after, brief);
  const evidenceChanged = recoverySnapshot(before, brief).inputDigest !== current.inputDigest;
  const skipped = (rejudgeReason: string) => ({ evidenceChanged, rejudgeQueued: false, rejudgeReason });
  const target = await recoveryLead(tx, scope);
  if (target.reason !== 'eligible') return skipped(target.reason);
  if (judgeContractMode() !== 'enforce') return skipped('judge_disabled');
  if (!await tx.icpDefinition.findFirst({ where: { id: icpId, workspaceId, status: 'ACTIVE' }, select: { id: true } })) {
    return skipped('inactive_icp');
  }
  const latest = await tx.judgmentRecord.findFirst({
    where: { workspaceId, icpId, canonicalCompanyId: companyId, judgeLevel: 2 },
    orderBy: { createdAt: 'desc' }, select: { inputDigest: true, promptHash: true, rubricVersion: true },
  });
  const versionChanged = latest && (latest.promptHash !== current.promptHash || latest.rubricVersion !== current.rubricVersion);
  if (!versionChanged && latest?.inputDigest === current.inputDigest) return skipped('already_judged');
  if (!versionChanged && !evidenceChanged) return skipped('unchanged');
  const eventId = recoveryEventId(scope, current);
  const result = await tx.outboxEvent.createMany({
    skipDuplicates: true,
    data: [{
      eventId, workspaceId, aggregateId: icpId, aggregateType: 'ICP', causationId: commandId,
      eventType: 'LeadRejudgeRequested', schemaVersion: CUSTOMER_COMMAND_VERSION,
      payload: {
        workspaceId, icpId, rejudgeId: eventId, websiteRecovery: true,
        batches: [{ index: 0, companyIds: [companyId] }],
        refreshWebsiteProfile: false, refreshCorroboration: false,
      },
    }],
  });
  return { evidenceChanged, rejudgeQueued: result.count === 1, rejudgeId: eventId,
    rejudgeReason: result.count ? 'queued' : 'duplicate' };
}
