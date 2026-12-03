import type { Prisma } from '@prisma/client';
import type { BuyerSourceEvidence } from '../discovery/streaming/buyer-qualification';
import type { ControlLink } from '../discovery/streaming/buyer-group';
import { samePurchasingCompany, type PurchasingGroupEvidence } from '../discovery/streaming/qualification-evidence';
import { readBuyerOperator, sameRegistrableBuyer, type RegistrableBuyerMatch } from '../discovery/streaming/buyer-operator';
import { appendRunEvent } from '../discovery/run2/run-events';

interface Company { id: string; name: string; country: string | null; domain: string | null; attributes: unknown }

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function storedGroup(value: unknown): PurchasingGroupEvidence | undefined {
  const g = record(value);
  if (typeof g.name !== 'string' || typeof g.country !== 'string' || typeof g.url !== 'string' ||
      typeof g.quote !== 'string' || typeof g.observedAt !== 'string') return undefined;
  return { name: g.name, country: g.country, url: g.url, quote: g.quote, observedAt: g.observedAt,
    ...(typeof g.registrationNumber === 'string' ? { registrationNumber: g.registrationNumber } : {}) };
}

function identity(company: Company, source: unknown) {
  const s = record(source);
  const controlChain: ControlLink[] = Array.isArray(s.controlChain) ? s.controlChain.slice(0, 2).flatMap(value => {
    const stored = storedGroup(value);
    const { subjectNumber } = record(value);
    return stored && typeof subjectNumber === 'string' ? [{ ...stored, subjectNumber }] : [];
  }) : [];
  return { ...company, independentPurchasing: s.independentPurchasing === true,
    purchasingGroup: storedGroup(s.purchasingGroup), controlChain, operator: readBuyerOperator(s.operator, company.domain) };
}

/** Called with the workspace/run row locked. The first match keeps its seat. A weak branch may arrive on either side. */
export async function recordBuyerBranches(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  company: Company, source: BuyerSourceEvidence | undefined, verdict: 'match' | 'weak',
  includeWeakBranches: boolean): Promise<string | undefined> {
  const jobs = await tx.discoveryCompanyJob.findMany({
    where: { workspaceId, runId, canonicalCompanyId: { not: company.id }, lastErrorCode: null,
      verdictDeep: { in: includeWeakBranches && verdict === 'match' ? ['match', 'weak'] : ['match'] } },
    select: { canonicalCompanyId: true, verdictDeep: true },
  });
  if (!jobs.length) return undefined;
  const verdicts = new Map(jobs.map(j => [j.canonicalCompanyId, j.verdictDeep]));
  const siblings = await tx.canonicalCompany.findMany({ where: { workspaceId, id: { in: [...verdicts.keys()] } },
    select: { id: true, name: true, domain: true, country: true, attributes: true } });
  const events = await tx.runEvent.findMany({ where: { workspaceId, runId, type: 'company_done',
    payload: { path: ['stage'], equals: 'l1_extract_fit' } }, select: { payload: true } });
  const sources = new Map(events.map(e => record(e.payload)).filter(p => typeof p.companyId === 'string')
    .map(p => [String(p.companyId), p.buyerSource]));
  const candidate = identity(company, source);
  const related = siblings.map(other => {
    const subject = identity(other, sources.get(other.id));
    const registration = sameRegistrableBuyer(candidate, subject);
    return { other, registration, same: Boolean(registration) || samePurchasingCompany(candidate, subject) };
  }).filter(relation => relation.same);
  const winner = related.find(({ other }) => verdicts.get(other.id) === 'match');
  const link = (branch: Company, matchedCompanyId: string, evidence: unknown, registration?: RegistrableBuyerMatch) =>
    appendRunEvent(tx as never, {
      workspaceId, runId, type: 'company_entered_stage', payload: { stage: 'l1_duplicate_buyer', companyId: branch.id,
        matchedCompanyId, branchDomain: branch.domain,
        ...(registration ? { sameRegistrableBuyer: registration } : {}),
        ...(evidence ? { buyerSource: evidence } : {}),
      },
    });
  if (winner) await link(company, winner.other.id, source, winner.registration);
  if (verdict === 'match') {
    for (const { other: branch, registration } of related.filter(({ other }) => verdicts.get(other.id) === 'weak')) {
      const result = await tx.discoveryCompanyJob.updateMany({ where: { workspaceId, runId,
        canonicalCompanyId: branch.id, verdictDeep: 'weak', lastErrorCode: null }, data: { lastErrorCode: 'L1_DUPLICATE_BUYER' } });
      if (result.count) await link(branch, winner?.other.id ?? company.id, sources.get(branch.id), winner ? undefined : registration);
    }
  }
  return winner?.other.id;
}
