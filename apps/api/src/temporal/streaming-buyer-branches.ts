import { verifiedBuyerProofFor } from '../discovery/buyer-verification';
import { normalizeCountryValue } from '../discovery/company-normalization';
import { normalizeCompanyName } from '../discovery/identity';
import type { Prisma } from '@prisma/client';
import type { ControlLink } from '../discovery/streaming/buyer-group';
import { companyLei, companyRegistration, samePurchasingCompany, type PurchasingGroupEvidence } from '../discovery/streaming/qualification-evidence';
import { boundRegistration, readBuyerOperator, registrableBuyerRelation } from '../discovery/streaming/buyer-operator';
import type { RunEventInput } from '../discovery/run2/run-events';
import { STREAMING_L1_BUYER_PSC_MAX_HOPS } from '../execution-limits/streaming-l1-limits';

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
  const controlChain: ControlLink[] = Array.isArray(s.controlChain) ? s.controlChain.slice(0, STREAMING_L1_BUYER_PSC_MAX_HOPS).flatMap(value => {
    const stored = storedGroup(value);
    const { subjectNumber } = record(value);
    return stored && typeof subjectNumber === 'string' ? [{ ...stored, subjectNumber }] : [];
  }) : [];
  return { ...company, independentPurchasing: s.independentPurchasing === true,
    purchasingGroup: storedGroup(s.purchasingGroup), controlChain, operator: readBuyerOperator(s.operator, company.domain) };
}

type Buyer = ReturnType<typeof identity> & {
  evidence: Record<string, unknown>;
  verdict: string;
  accepted: boolean;
  key: string;
};

function hasCrossBorderTargetOps(foreign: Buyer, targetCountry: string): boolean {
  const sites = Array.isArray(foreign.evidence.buyerCountries)
    ? foreign.evidence.buyerCountries.map(record)
    : [];
  const hasLocalRegistration = sites.some(site =>
    site.kind === 'registration' && normalizeCountryValue(String(site.country ?? '')) === targetCountry);
  if (hasLocalRegistration) return false;
  return sites.some(site =>
    site.kind === 'operations' && site.targetMarket === true &&
    (site.basis === 'purchasing' || site.basis === 'manufacturing') &&
    normalizeCountryValue(String(site.country ?? '')) === targetCountry);
}

/** Explicit corporate group or control-chain proof across countries; never merges from domain alone. */
function sameCrossBorderGroupProof(a: Buyer, b: Buyer): boolean {
  const regA = companyRegistration(a.attributes);
  const regB = companyRegistration(b.attributes);
  if (a.controlChain.length || b.controlChain.length) {
    const numbers = (buyer: Buyer, own: string | null) => [
      own, ...buyer.controlChain.flatMap(link => [link.subjectNumber, link.registrationNumber]),
    ].filter((n): n is string => Boolean(n));
    const registered = new Set(numbers(a, regA));
    if (numbers(b, regB).some(number => registered.has(number))) return true;
  }
  const nameA = normalizeCompanyName(a.name);
  const nameB = normalizeCompanyName(b.name);
  const matches = (group: PurchasingGroupEvidence | undefined, otherName: string, otherNumber: string | null) => {
    if (!group) return false;
    if (group.registrationNumber && otherNumber) return group.registrationNumber === otherNumber;
    const groupName = normalizeCompanyName(group.name);
    return Boolean(groupName.length >= 3 && groupName === otherName);
  };
  return matches(a.purchasingGroup, nameB, regB) ||
    matches(b.purchasingGroup, nameA, regA) ||
    Boolean(a.purchasingGroup && b.purchasingGroup &&
      matches(a.purchasingGroup, normalizeCompanyName(b.purchasingGroup.name), b.purchasingGroup.registrationNumber ?? null));
}

function related(a: Buyer, b: Buyer): boolean {
  const left = boundRegistration(a.attributes) ?? a.operator;
  const right = boundRegistration(b.attributes) ?? b.operator;
  if (left && right && left.scheme === right.scheme && left.number === right.number) return true;
  const leiA = companyLei(a.attributes);
  const leiB = companyLei(b.attributes);
  if (leiA && leiA === leiB && (!left || !right || left.scheme !== right.scheme)) return true;
  if (a.independentPurchasing || b.independentPurchasing) return false;
  const countryA = normalizeCountryValue(a.country);
  const countryB = normalizeCountryValue(b.country);
  if (countryA && countryB && countryA !== countryB) {
    if (left && right && left.scheme === right.scheme) return false;
    const crossBorderTargetMatch =
      hasCrossBorderTargetOps(a, countryB) || hasCrossBorderTargetOps(b, countryA);
    return crossBorderTargetMatch && sameCrossBorderGroupProof(a, b);
  }
  if (leiA && leiB && leiA !== leiB) return samePurchasingCompany(a, b);
  const domain = registrableBuyerRelation(a, b);
  if (domain) return 'match' in domain;
  if (left && right && left.scheme === right.scheme && a.domain && a.domain === b.domain) return false;
  return samePurchasingCompany(a, b);
}

// Compare in priority order. Never infer purchasing responsibility from parenthood alone.
function strength(buyer: Buyer): number[] {
  const e = buyer.evidence;
  const citations = Array.isArray(e.fitEvidence) ? e.fitEvidence.map(record) : [];
  const sites = Array.isArray(e.buyerCountries) ? e.buyerCountries.map(record) : [];
  const targetPurchasing = sites.some(site => site.targetMarket === true && site.basis === 'purchasing');
  const buyerCountry = normalizeCountryValue(buyer.country);
  const foreignOnlyTargetOps = Boolean(buyerCountry) &&
    sites.some(site => site.targetMarket === true && site.kind === 'operations' &&
      normalizeCountryValue(String(site.country ?? '')) !== buyerCountry) &&
    !sites.some(site => site.kind === 'registration' &&
      normalizeCountryValue(String(site.country ?? '')) !== buyerCountry);
  const direct = citations.some(c => c.source === 'current_page' || c.source === 'verified_shop');
  const channel = ['distributor', 'wholesaler', 'retailer'].includes(String(e.tradeRole));
  return [
    Number(buyer.verdict === 'match'),
    Number(buyer.independentPurchasing),
    Number(typeof record(record(e.buyerSource).procurementResponsibility).quote === 'string'),
    Number(targetPurchasing),
    Number(!foreignOnlyTargetOps),
    Number(e.independentSupplyCheck === 'proved'),
    Number(e.distributorIcp === true && channel && direct),
    Number(direct),
    Number(citations.length > 0),
    Number(Boolean(boundRegistration(buyer.attributes) || buyer.operator)),
    typeof e.score === 'number' ? e.score : 0,
  ];
}

function compareEvidence(a: Buyer, b: Buyer): number {
  const left = strength(a), right = strength(b);
  for (let i = 0; i < left.length; i++) {
    if (left[i] !== right[i]) return right[i]! - left[i]!;
  }
  return a.key < b.key ? -1 : a.key > b.key ? 1 : 0;
}

interface BuyerSelection {
  events: RunEventInput[];
  duplicates: Set<string>;
  reviews: Map<string, string>;
  matches: number;
  weak: number | undefined;
}

type CurrentEvidence = Record<string, unknown> & { companyId: string; verdict: string };

async function loadBuyerGroup(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  pending: CurrentEvidence, includeWeak: boolean, recheck: boolean, companyAttributes: unknown) {
  if (pending.verdict !== 'match' && !(includeWeak && pending.verdict === 'weak')) return;
  const jobs = await tx.discoveryCompanyJob.findMany({
    where: { workspaceId, runId, verdictDeep: { in: includeWeak ? ['match', 'weak'] : ['match'] },
      OR: [{ lastErrorCode: null }, { lastErrorCode: 'L1_DUPLICATE_BUYER' }] },
    select: { canonicalCompanyId: true, verdictDeep: true, lastErrorCode: true },
  });
  if (jobs.length < 2) return;
  const byId = new Map(jobs.map(j => [j.canonicalCompanyId, j]));
  const companies = await tx.canonicalCompany.findMany({ where: { workspaceId, id: { in: [...byId.keys()] } },
    select: { id: true, name: true, domain: true, country: true, attributes: true, dedupeKey: true } });
  const events = await tx.runEvent.findMany({ where: { workspaceId, runId, type: 'company_done',
    payload: { path: ['stage'], equals: 'l1_extract_fit' } }, orderBy: { seq: 'asc' }, select: { payload: true } });
  const evidence = new Map(events.map(({ payload }) => [record(payload).companyId, record(payload)]));
  if (!recheck) evidence.set(pending.companyId, pending);
  // A historical job can outlive the evidence that justified its verdict.
  // Adjust only this selection view, never the original event or a frozen seat.
  for (const job of jobs) {
    const prior = evidence.get(job.canonicalCompanyId);
    if (job.verdictDeep === 'match' && (prior?.verdict !== 'match' ||
        !verifiedBuyerProofFor(prior.buyerVerification, companyAttributes))) job.verdictDeep = 'weak';
  }
  const buyers: Buyer[] = companies.flatMap(company => {
    const e = evidence.get(company.id);
    if (!e) return [];
    const domain = typeof e.buyerDomain === 'string' ? e.buyerDomain : company.domain;
    return [{ ...identity({ ...company, domain }, e.buyerSource), evidence: e, accepted: false,
      verdict: byId.get(company.id)!.verdictDeep!, key: company.dedupeKey + ':' + company.id }];
  });
  const current = buyers.find(b => b.id === pending.companyId);
  if (!current) return;
  // Reconsider only the connected component. A missing registration must never
  // bridge two conflicting registrations, even if that company arrived first.
  const component = new Set([current]);
  if (recheck) {
    // Also reconsider former peers now separated by verified registry numbers.
    // The grouping step below still uses related() and cannot merge the two.
    for (const buyer of buyers) {
      const relation = registrableBuyerRelation(current, buyer);
      if (relation && 'distinct' in relation) component.add(buyer);
    }
  }
  for (const member of component) {
    for (const other of buyers) if (!component.has(other) && related(member, other)) component.add(other);
  }
  if (component.size < 2) return;
  return { jobs, byId, members: [...component] };
}

/** Caller owns the run and current job. No event may be appended until all group writes finish. */
export async function recordBuyerBranches(tx: Prisma.TransactionClient, workspaceId: string, runId: string,
  icpId: string, pending: CurrentEvidence, includeWeak: boolean, writeFit: (() => Promise<void>) | undefined,
  companyAttributes: unknown,
): Promise<BuyerSelection | undefined> {
  const group = await loadBuyerGroup(tx, workspaceId, runId, pending, includeWeak, !writeFit, companyAttributes);
  if (!group) {
    await writeFit?.();
    return;
  }
  const { jobs, byId, members } = group;
  const { companyId } = pending;
  const ids = members.map(b => b.id);
  const events: RunEventInput[] = [];
  // Match scoreCandidates' canonical company order, including the current upsert.
  // Locking only existing leads in one pass misses a new row in the middle.
  const lockLeads = async (companies: string[]) => {
    if (!companies.length) return;
    await tx.$queryRaw`SELECT id FROM public.lead WHERE workspace_id = ${workspaceId}::uuid AND icp_id = ${icpId}::uuid
      AND canonical_company_id = ANY(${companies}::uuid[]) ORDER BY canonical_company_id FOR UPDATE`;
  };
  await lockLeads(ids.filter(id => id < companyId));
  if (writeFit) await writeFit();
  else await lockLeads([companyId]);
  await lockLeads(ids.filter(id => id > companyId));
  // Re-read human acceptance only after locking the whole component.
  const leads = await tx.lead.findMany({
    where: { workspaceId, icpId, canonicalCompanyId: { in: ids } },
    select: { id: true, canonicalCompanyId: true, status: true, fitReasons: true,
      decisions: { where: { workspaceId, action: 'accept' }, take: 1, select: { id: true } } },
  });
  // A delayed retry may propose a better representative, but cannot displace a frozen delivery.
  const run = await tx.discoveryRun.findFirst({ where: { workspaceId, id: runId, icpId }, select: { stats: true } });
  const frozen = record(record(run?.stats).streamingDelivery).companyIds;
  const locked = new Set(Array.isArray(frozen) ? frozen : []);
  const byCompany = new Map(leads.map(l => [l.canonicalCompanyId, l]));
  for (const buyer of members) {
    const lead = byCompany.get(buyer.id);
    buyer.accepted = locked.has(buyer.id) || Boolean(lead?.decisions.length && ['QUALIFIED', 'CONTACTED', 'CONVERTED'].includes(lead.status));
  }
  members.sort((a, b) => Number(b.accepted) - Number(a.accepted) || compareEvidence(a, b));
  const groups: Buyer[][] = [];
  for (const buyer of members) {
    const group = !buyer.accepted && groups.find(g => (g[0]!.accepted || g[0]!.verdict === 'match') && g.every(b => related(b, buyer)));
    if (group) group.push(buyer);
    else groups.push([buyer]);
  }
  const duplicates = new Set(jobs.filter(job => job.lastErrorCode).map(job => job.canonicalCompanyId));
  const reviews = new Map<string, string>();
  for (const group of groups) {
    const winner = group[0]!;
    const best = [...group].sort(compareEvidence)[0]!;
    const review = winner.accepted && winner.id !== best.id;
    for (const buyer of group) {
      const job = byId.get(buyer.id)!;
      const duplicate = winner.id !== buyer.id;
      const code = duplicate ? 'L1_DUPLICATE_BUYER' : null;
      const lead = byCompany.get(buyer.id);
      const reasons = record(lead?.fitReasons);
      const prior = record(reasons.buyerRepresentative);
      const decision = { runId, companyId: winner.id, duplicate,
        ...(review && !duplicate ? { suggestedCompanyId: best.id, message: '有更合适的代表，建议复核' } : {}) };
      if (duplicate) duplicates.add(buyer.id);
      else duplicates.delete(buyer.id);
      if (decision.message) reviews.set(buyer.id, decision.message);
      if (job.lastErrorCode !== code) {
        await tx.discoveryCompanyJob.updateMany({ where: { workspaceId, runId, canonicalCompanyId: buyer.id },
          data: { lastErrorCode: code } });
      }
      if (prior.runId === runId && prior.companyId === winner.id && prior.suggestedCompanyId === decision.suggestedCompanyId) continue;
      // An in-flight retry can cross a rollout. Legacy fits had no buyerRunId.
      // Do not attach an old group's decision to a newer fit for this ICP.
      const legacy = lead && reasons.buyerRunId === undefined && prior.runId === undefined
        ? await tx.discoveryCompanyJob.findFirst({
            where: { workspaceId, canonicalCompanyId: buyer.id, verdictDeep: { not: null }, run: { icpId } },
            orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { runId: true },
          })
        : null;
      if (lead && (reasons.buyerRunId === runId || legacy?.runId === runId)) {
        await tx.lead.update({ where: { id: lead.id }, data: { version: { increment: 1 },
          fitReasons: { ...reasons, buyerRunId: runId, buyerRepresentative: decision } as Prisma.InputJsonObject } });
      }
      if (duplicate || review || job.lastErrorCode !== code) {
        const registration = registrableBuyerRelation(buyer, winner);
        events.push({ workspaceId, runId, type: 'company_entered_stage', payload: {
          stage: duplicate ? 'l1_duplicate_buyer' : review ? 'buyer_representative_review' : 'buyer_representative_changed',
          companyId: buyer.id, matchedCompanyId: winner.id, branchDomain: buyer.domain,
          ...(duplicate && buyer.evidence.buyerSource ? { buyerSource: buyer.evidence.buyerSource } : {}),
          ...(registration && 'match' in registration ? { sameRegistrableBuyer: registration.match } : {}),
          ...(review && !duplicate ? { suggestedCompanyId: best.id, message: decision.message } : {}),
        } });
      }
      if (duplicate && buyer.id !== companyId && job.lastErrorCode === null) {
        events.push({ workspaceId, runId, type: 'company_entered_stage',
          payload: { stage: 'buyer_representative_changed', companyId: buyer.id, matchedCompanyId: winner.id } });
      }
    }
  }
  return { events, duplicates, reviews,
    weak: includeWeak ? jobs.filter(job => job.verdictDeep === 'weak' && !duplicates.has(job.canonicalCompanyId)).length : undefined,
    matches: jobs.filter(job => job.verdictDeep === 'match' && !duplicates.has(job.canonicalCompanyId)).length };
}
