import { STREAMING_L1_REGISTRY_PROFILE_MS } from '../../execution-limits/streaming-l1-limits';
import type { Prisma } from '@prisma/client';
import { COMPANIES_HOUSE_ATTRIBUTION, type ChCompanyProfile } from '../../adapters/companies-house';
import type { PrismaService } from '../../prisma/prisma.service';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import { companyIdentity, normalizeCompanyName } from '../identity';
import { companyMayUseExternalProcessing, loadMaterializableCompanyState } from '../company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt, touchCanonicalCompanyLastSeenAt } from '../company-freshness';
import { canonicalCompanyAttributesEqual, sanitizeCanonicalCompanyAttributes } from '../canonical-company-attributes';
import { normalizeCountryValue } from '../company-normalization';
import { companyRegistration, inactiveRegisteredCompany, inactiveRegistryStatus, websiteIdentityConflicts } from './qualification-evidence';
import type { WebsiteIdentity } from './website-registration';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';

type Company = { name: string; country: string | null; domain: string | null; attributes: unknown };
export type BoundCompany = Company & { id: string; industry: string | null };
const REBOUND = 'L1_REGISTRY_REBOUND:';
export const isReboundCode = (value: string | null) => value?.startsWith(REBOUND) === true;

/** After an activity retry, only the input that originally acquired the new job follows the redirect. */
export async function registryJobTargets(tx: Prisma.TransactionClient, runId: string, ids: readonly string[]) {
  const rows = await tx.discoveryCompanyJob.findMany({ where: { runId, canonicalCompanyId: { in: [...ids] },
    OR: [{ lastErrorCode: { startsWith: REBOUND } }, { lastErrorCode: 'L1_DUPLICATE_BUYER' }] },
    select: { canonicalCompanyId: true, lastErrorCode: true } });
  const redirects = new Map(rows.map(r => [r.canonicalCompanyId, r.lastErrorCode]));
  return [...new Set(ids.flatMap(id => {
    const code = redirects.get(id);
    return code === 'L1_DUPLICATE_BUYER' ? [] : [code?.startsWith(REBOUND) ? code.slice(REBOUND.length) : id];
  }))];
}

export function profileRegistryAttributes(p: ChCompanyProfile, now = Date.now()) {
  // Overdue for a full year beyond the registry's own filing deadline. New companies
  // with no accounts yet and firms with an approved extension remain eligible.
  const overdue = p.accountsOverdue && !!p.accountsNextDue && now - Date.parse(p.accountsNextDue) >= 365 * 86_400_000;
  return {
    company_number: p.companyNumber,
    company_status: p.companyStatus,
    sic_codes: p.sicCodes,
    ...(p.previousNames.length ? { previous_names: p.previousNames } : {}),
    incorporation_date: p.incorporationDate,
    last_accounts_type: p.lastAccountsType,
    accounts_next_due: p.accountsNextDue,
    long_overdue_accounts: overdue,
    attribution: COMPANIES_HOUSE_ATTRIBUTION,
  };
}

function mergeAliases(prior: Record<string, unknown> | undefined, previousNames: readonly string[]): string[] | undefined {
  const existing = Array.isArray(prior?.aliases)
    ? prior.aliases.filter((item): item is string => typeof item === 'string')
    : [];
  const merged = [...existing, ...previousNames];
  return merged.length ? merged : undefined;
}

export function inactiveDomainLookupCompany(attributes: unknown): boolean {
  if (inactiveRegisteredCompany(attributes)) return true;
  const oc = (attributes as { opencorporates?: { status?: string; dissolution_date?: string } } | null)?.opencorporates;
  return Boolean(oc?.dissolution_date || inactiveRegistryStatus(oc?.status) ||
    (typeof oc?.status === 'string' && /^(?:inactive|dormant)$/iu.test(oc.status.trim())));
}

export function ukLegalNameKey(name: string): string {
  return name.normalize('NFKC').toLowerCase().replace(/&/gu, ' and ')
    .replace(/[^\p{L}\p{N}]+/gu, ' ').trim().replace(/\s+(?:ltd|limited)$/u, '');
}

export function verifyProposedUkDomain(company: Pick<Company, 'country' | 'attributes'>, facts?: WebsiteIdentity, domain?: string | null): string | null {
  if (!facts || facts.linkedBrandDomain || facts.registrationNumbers.length !== 1 ||
      inactiveDomainLookupCompany(company.attributes) || websiteIdentityConflicts(company, facts)) return null;
  const original = companyRegistration(company.attributes);
  const country = normalizeCountryValue(company.country);
  if (country && country !== 'GB') return null;
  if (!original && country !== 'GB' && !facts.registeredCountries.includes('GB') && !domain?.endsWith('.uk')) return null;
  return facts.registrationNumbers[0]!;
}

export type RegistryUnverifiedReason =
  | 'website_identity_missing' | 'profile_deadline' | 'profile_absent_or_wrong_number'
  | 'profile_rate_limited' | 'profile_access_denied' | 'profile_request_failed'
  | 'company_changed';

export async function reconcileWebsiteRegistry(input: {
  company: Company; companyId: string; domain: string | null; facts?: WebsiteIdentity;
  workspaceId: string; runId: string; prisma: PrismaService; broker: ExecutionBroker;
  authorizeExternalAction: () => Promise<boolean>; signal?: AbortSignal; deadlineMs: number; verifyProposedDomain?: boolean;
}): Promise<{ outcome: 'allow' | 'conflict' | 'unverified' | 'duplicate' | 'inactive'; company?: BoundCompany; reason?: RegistryUnverifiedReason }> {
  const original = companyRegistration(input.company.attributes);
  const numbers = input.facts?.registrationNumbers ?? [];
  const otherConflict = input.facts && websiteIdentityConflicts(input.company, { ...input.facts, registrationNumbers: [] });
  if (otherConflict || numbers.length > 1) return { outcome: 'conflict' };
  const proposedNumber = input.verifyProposedDomain ? verifyProposedUkDomain(input.company, input.facts, input.domain) : null;
  if (input.verifyProposedDomain && !proposedNumber) return { outcome: 'unverified', reason: 'website_identity_missing' };
  const country = normalizeCountryValue(input.company.country);
  if (!original && country !== 'GB' && !(input.facts?.registeredCountries.includes('GB') || (!country && input.domain?.endsWith('.uk')))) {
    return { outcome: 'allow' };
  }
  const number = proposedNumber ?? numbers[0] ?? original;
  if (!number) return { outcome: 'allow' };
  const ctx: ToolContext = { workspaceId: input.workspaceId, runId: input.runId, purpose: 'discovery',
    correlationId: input.runId + ':' + input.companyId + ':uk-profile',
    artifactSubject: { subjectType: 'company', subjectId: input.companyId }, authorizeExternalAction: input.authorizeExternalAction };
  let lookupFailure: RegistryUnverifiedReason = 'profile_absent_or_wrong_number';
  const lookup = async (companyNumber: string) => {
    const allowance = Math.min(STREAMING_L1_REGISTRY_PROFILE_MS, input.deadlineMs - performance.now());
    if (allowance < 100) { lookupFailure = 'profile_deadline'; return undefined; }
    try {
      const result = await withFetchDeadline(input.signal, allowance, signal =>
        input.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>('companies_house.search',
          { op: 'profile', companyNumber }, { ...ctx, signal }));
      const p = result.data.profile;
      return p?.companyNumber === companyNumber ? p : undefined;
    } catch (error) {
      input.signal?.throwIfAborted();
      if (isExecutionControlError(error) || error instanceof BudgetExceededError || error instanceof BudgetOperationReplayError) throw error;
      const message = error instanceof Error ? error.message : '';
      const status = /^companies-house (\d{3}):/u.exec(message)?.[1];
      lookupFailure = error instanceof WebsiteDeadline || (error instanceof Error && error.name === 'TimeoutError')
        ? 'profile_deadline' : status === '429' ? 'profile_rate_limited'
          : status === '401' || status === '403' ? 'profile_access_denied' : 'profile_request_failed';
      return undefined;
    }
  };
  const profile = await lookup(number);
  if (!profile) return { outcome: 'unverified', reason: lookupFailure };
  const ch = profileRegistryAttributes(profile);
  const inactive = profile.companyStatus !== 'active' || inactiveRegisteredCompany({ ch_registry: ch });
  const rebinding = Boolean(original && original !== number);
  if (input.verifyProposedDomain && inactive) return { outcome: 'inactive' };
  if (input.verifyProposedDomain && ukLegalNameKey(profile.title) !== ukLegalNameKey(input.company.name)) {
    return { outcome: 'conflict' };
  }
  if (input.facts?.linkedBrandDomain && ![profile.title, ...profile.previousNames].some(n =>
    normalizeCompanyName(n) === normalizeCompanyName(input.company.name))) return { outcome: 'conflict' };

  const oldProfile = !inactive && rebinding && original ? await lookup(original) : undefined;
  return input.prisma.withWorkspace(input.workspaceId, async tx => {
    if (!await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId)) return { outcome: 'conflict' };
    const previous = await tx.canonicalCompany.findUniqueOrThrow({ where: { id: input.companyId } });
    if ((previous.domain !== input.company.domain && previous.domain !== input.domain) ||
      companyRegistration(previous.attributes) !== original) return { outcome: 'unverified', reason: 'company_changed' };
    if (input.verifyProposedDomain && inactiveDomainLookupCompany(previous.attributes)) return { outcome: 'inactive' };
    if (input.verifyProposedDomain && (previous.name !== input.company.name ||
      previous.country !== input.company.country)) return { outcome: 'conflict' };
    if (inactive && number !== original) return { outcome: 'conflict' };
    const dedupeKey = rebinding ? companyIdentity({ name: profile.title, identifier: { scheme: 'ch-company-number', value: number } }).dedupeKey : previous.dedupeKey;
    const state = await loadMaterializableCompanyState(tx, input.workspaceId, dedupeKey, { name: profile.title, domain: input.domain });
    if (!state.allowed) return { outcome: 'conflict' };
    const mergedAliases = mergeAliases(state.prior?.attributes, profile.previousNames);
    const attributes = sanitizeCanonicalCompanyAttributes({
      ...state.prior?.attributes,
      ...(mergedAliases ? { aliases: mergedAliases } : {}),
      ch_registry: ch,
    }) as Prisma.InputJsonObject;
    const checkedAt = new Date();
    if (inactive) {
      await tx.canonicalCompany.update({ where: { id: previous.id }, data: { attributes, domain: null, version: { increment: 1 } } });
      await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: previous.id, checkedAt });
      return { outcome: 'conflict' };
    }
    if (input.verifyProposedDomain) {
      if (!input.domain) return { outcome: 'unverified', reason: 'company_changed' };
      const owner = await tx.canonicalCompany.findFirst({ where: { workspaceId: input.workspaceId,
        domain: input.domain, id: { not: previous.id } }, select: { id: true } });
      if (owner) return { outcome: 'conflict' };
      const { count } = await tx.canonicalCompany.updateMany({
        where: { id: previous.id, version: previous.version },
        data: { attributes, domain: input.domain, version: { increment: 1 } },
      });
      if (!count) return { outcome: 'unverified', reason: 'company_changed' };
      await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: previous.id, checkedAt });
      const company = await tx.canonicalCompany.findUniqueOrThrow({ where: { id: previous.id } });
      return { outcome: 'allow', company };
    }
    if (!rebinding) {
      if (canonicalCompanyAttributesEqual(previous.attributes, attributes)) {
        await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: previous.id, checkedAt });
        return { outcome: 'allow', company: previous };
      }
      const company = await tx.canonicalCompany.update({ where: { id: previous.id }, data: { attributes, version: { increment: 1 } } });
      await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: previous.id, checkedAt });
      return { outcome: 'allow', company };
    }
    if (!input.domain || !numbers.length) return { outcome: 'conflict' };
    // The old register-keyed company owns its historical contacts, raw records and evidence.
    // Attach the website and new job to the exact register-keyed company in the same transaction.
    const target = await tx.canonicalCompany.upsert({ where: { workspaceId_dedupeKey: { workspaceId: input.workspaceId, dedupeKey } },
      create: { workspaceId: input.workspaceId, dedupeKey, name: profile.title, country: 'GB', domain: input.domain, attributes, lastSeenAt: checkedAt, lastCheckedAt: checkedAt },
      update: { name: profile.title, domain: input.domain, attributes, version: { increment: 1 } } });
    await touchCanonicalCompanyLastSeenAt(tx, { workspaceId: input.workspaceId, companyId: target.id, seenAt: checkedAt });
    await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: target.id, checkedAt });
    const oldPrior = sanitizeCanonicalCompanyAttributes(previous.attributes);
    const oldAliases = oldProfile ? mergeAliases(oldPrior, oldProfile.previousNames) : undefined;
    const oldAttributes = oldProfile ? sanitizeCanonicalCompanyAttributes({
      ...oldPrior,
      ...(oldAliases ? { aliases: oldAliases } : {}),
      ch_registry: profileRegistryAttributes(oldProfile),
    }) as Prisma.InputJsonObject : undefined;
    await tx.canonicalCompany.update({ where: { id: previous.id },
      data: { domain: null, ...(oldAttributes ? { attributes: oldAttributes } : {}), version: { increment: 1 } } });
    await touchCanonicalCompanyLastCheckedAt(tx, { workspaceId: input.workspaceId, companyId: previous.id, checkedAt });
    const claimed = await tx.discoveryCompanyJob.createMany({ data: [{ workspaceId: input.workspaceId, runId: input.runId,
      canonicalCompanyId: target.id, stage: 'profiling', startedAt: new Date() }], skipDuplicates: true });
    await tx.discoveryCompanyJob.updateMany({ where: { runId: input.runId, canonicalCompanyId: previous.id, verdictDeep: null },
      data: { stage: 'skipped', lastErrorCode: claimed.count ? REBOUND + target.id : 'L1_DUPLICATE_BUYER', finishedAt: new Date() } });
    return claimed.count ? { outcome: 'allow', company: target } : { outcome: 'duplicate' };
  });
}
