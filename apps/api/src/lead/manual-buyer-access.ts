import { ConflictException, UnprocessableEntityException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { buyerRunId, lockedBuyerRevision } from '../discovery/delivery-binding';
import { allowsUnboundBuyer } from '../discovery/buyer-verification';
import { loadSanctionsReview } from '../sanctions/sanctions-review-store';
import { storedScreeningBlocks } from '../sanctions/sanctions-screening.service';
import { isLeadAcceptBlockedByFit } from './lead-fit-score';
import { isDuplicateBuyer } from './lead-query-hygiene';

type BuyerLead = {
  icpId: string;
  canonicalCompanyId: string;
  status: string;
  queue: string;
  fitVerdict: string | null;
  fitReasons: unknown;
};

function unavailable(): never {
  // A definite pre-execution refusal. The approval relay treats 409 as an uncertain paid outcome.
  throw new UnprocessableEntityException({
    error: { code: 'BUYER_NOT_ELIGIBLE', message: '请刷新线索，确认买家核实依据及交付名单仍然有效。' },
  });
}

export async function assertManualBuyer(
  tx: Prisma.TransactionClient, workspaceId: string, lead: BuyerLead, domain: string | null,
) {
  if (isLeadAcceptBlockedByFit(lead) || isDuplicateBuyer(lead.fitReasons, lead.status) ||
      ['SUPPRESSED', 'REJECTED'].includes(lead.status) ||
      ['suppressed', 'sanctions_hold', 'rejected'].includes(lead.queue)) unavailable();
  const runId = buyerRunId(lead.fitReasons);
  if (!runId) {
    // A legacy rejudge has no frozen proof. It cannot satisfy newly scoped requirements.
    const icp = await tx.icpDefinition.findUnique({ where: { workspaceId, id: lead.icpId },
      select: { companyAttributes: true } });
    if (!icp || !allowsUnboundBuyer(icp.companyAttributes)) unavailable();
    return;
  }
  if (!await lockedBuyerRevision(tx, { workspaceId, icpId: lead.icpId, runId },
    lead.canonicalCompanyId, domain, lead.fitReasons)) unavailable();
}

export async function assertManualContactScope(
  tx: Prisma.TransactionClient, workspaceId: string, companyId: string, leadId?: string,
) {
  // Never pick an arbitrary ICP on the caller's behalf. Independent CRM companies have no lead.
  const leads = await tx.lead.findMany({
    where: { workspaceId, canonicalCompanyId: companyId, ...(leadId ? { id: leadId } : {}) },
    select: { icpId: true, canonicalCompanyId: true, status: true, queue: true, fitVerdict: true,
      fitReasons: true, canonicalCompany: { select: { domain: true } } },
  });
  if (leadId && !leads.length) {
    throw new ConflictException({ error: {
      code: 'CONTACT_DISCOVERY_SCOPE_MISMATCH', message: 'Contact discovery context is no longer available',
    } });
  }
  if (leads.length && storedScreeningBlocks(await loadSanctionsReview(tx, workspaceId, companyId))) unavailable();
  for (const lead of leads) {
    if (!leadId && buyerRunId(lead.fitReasons)) unavailable();
    await assertManualBuyer(tx, workspaceId, lead, lead.canonicalCompany.domain);
  }
}
