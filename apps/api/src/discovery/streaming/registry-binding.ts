import { runAllowsExternal } from '../run-icp-snapshot';
import { createHash } from 'node:crypto';
import { STREAMING_L1_REGISTRY_PROFILE_MS } from '../../execution-limits/streaming-l1-limits';
import type { Prisma } from '@prisma/client';
import {
  CH_COMPANY_SEARCH_URL,
  COMPANIES_HOUSE_ATTRIBUTION,
  COMPANIES_HOUSE_LICENSE,
  type ChCompanyProfile,
} from '../../adapters/companies-house';
import {
  INPI_RNE_LICENSE,
  type FrCompanyHit,
} from '../../adapters/inpi-rne';
import type { PrismaService } from '../../prisma/prisma.service';
import { ToolPolicyDenied } from '../../tools/tool-policy-denied';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import type { CompanyAttributesPatch, ProviderCompanyRecord } from '../provider-contract';
import { companyIdentity, normalizeCompanyName } from '../identity';
import {
  companyMayUseExternalProcessing,
  loadCompanyForSuppressionSafeWrite,
  loadMaterializableCompanyState,
} from '../company-suppression-gate';
import { touchCanonicalCompanyLastCheckedAt, touchCanonicalCompanyLastSeenAt } from '../company-freshness';
import {
  canonicalCompanyAttributesEqual,
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
} from '../canonical-company-attributes';
import {
  normalizeCountryValue,
  planCompanyNormalization,
} from '../company-normalization';
import {
  isSafeBusinessText,
  isSafeEmployeeBand,
  isSafeFoundedYear,
  isSafeIsoDate,
  isSafePostalCode,
  isSafeRegistrationNumber,
  normalizeSingleLineText,
} from '../raw-source-field-contract';
import {
  collectAttributeMergeConflicts,
  persistCompanyFieldEvidenceDrafts,
} from './promote-objective-profile';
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
    ...(p.incorporationDate ? { incorporation_date: p.incorporationDate } : {}),
    ...(p.lastAccountsType ? { last_accounts_type: p.lastAccountsType } : {}),
    ...(p.accountsNextDue ? { accounts_next_due: p.accountsNextDue } : {}),
    long_overdue_accounts: overdue,
    ...(p.registeredAddress ? { registered_address: p.registeredAddress } : {}),
    attribution: COMPANIES_HOUSE_ATTRIBUTION,
  };
}

const CH_FIND_COMPANY_BASE = 'https://find-and-update.company-information.service.gov.uk/company/';
const INPI_SEARCH_PROVENANCE_URL = 'https://recherche-entreprises.api.gouv.fr/search';
const INPI_ANNUAIRE_BASE = 'https://annuaire-entreprises.data.gouv.fr/entreprise/';

function parseFoundedYearFromIsoDate(isoDate?: string): number | undefined {
  if (!isoDate || !isSafeIsoDate(isoDate)) return undefined;
  const year = Number(isoDate.slice(0, 4));
  return isSafeFoundedYear(year) ? year : undefined;
}

/**
 * Maps a Companies House profile into a tier-4 canonical attribute patch (ch_registry + top-level
 * registration_number / founded_year / registered address parts / aliases).
 */
export function chProfileToCanonicalPatch(p: ChCompanyProfile, now = Date.now()): CompanyAttributesPatch {
  const ch = profileRegistryAttributes(p, now);
  const foundedYear = parseFoundedYearFromIsoDate(p.incorporationDate);
  const attributes: Record<string, unknown> = {
    ch_registry: ch,
    ...(isSafeRegistrationNumber(p.companyNumber) ? { registration_number: p.companyNumber } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(p.registeredAddressLine1 && isSafeBusinessText(p.registeredAddressLine1, 200, 600)
      ? { address_line_1: p.registeredAddressLine1 }
      : {}),
    ...(p.registeredAddressLine2 && isSafeBusinessText(p.registeredAddressLine2, 200, 600)
      ? { address_line_2: p.registeredAddressLine2 }
      : {}),
    ...(p.registeredPostalCode && isSafePostalCode(p.registeredPostalCode)
      ? { postal_code: p.registeredPostalCode }
      : {}),
    ...(p.registeredCity && isSafeBusinessText(p.registeredCity, 120, 360)
      ? { city: p.registeredCity }
      : {}),
    ...(p.previousNames.length > 0 ? { aliases: p.previousNames } : {}),
  };
  return {
    sourceKey: 'companies_house_registry',
    attributes,
    country: 'GB',
    sourceUrl: `${CH_FIND_COMPANY_BASE}${encodeURIComponent(p.companyNumber)}`,
    license: COMPANIES_HOUSE_LICENSE,
  };
}

/**
 * Maps a Companies House profile into a governed F1 `companies_house_registry` raw record
 * aligned 1:1 with `raw-source-provider-schema.ts` and SQL `raw_source_provider_payload_valid_v2`.
 */
export function chProfileToRawRecord(
  p: ChCompanyProfile,
  nowIso = new Date().toISOString(),
): ProviderCompanyRecord | null {
  const name = normalizeSingleLineText(p.title);
  const companyNumber = p.companyNumber.trim().toUpperCase();
  if (!name || !/^[A-Z0-9]{1,12}$/u.test(companyNumber)) return null;
  const ch = profileRegistryAttributes(p, Date.parse(nowIso) || Date.now());
  const chForRaw: Record<string, unknown> = {
    company_number: companyNumber,
    ...(ch.company_status ? { company_status: ch.company_status } : {}),
    ...(ch.sic_codes.length > 0 ? { sic_codes: ch.sic_codes } : {}),
    ...(ch.previous_names && ch.previous_names.length > 0 ? { previous_names: ch.previous_names } : {}),
    ...(ch.incorporation_date ? { incorporation_date: ch.incorporation_date } : {}),
    ...(ch.last_accounts_type ? { last_accounts_type: ch.last_accounts_type } : {}),
    ...(ch.accounts_next_due ? { accounts_next_due: ch.accounts_next_due } : {}),
    long_overdue_accounts: ch.long_overdue_accounts,
    ...(ch.registered_address ? { registered_address: ch.registered_address } : {}),
    attribution: COMPANIES_HOUSE_ATTRIBUTION,
  };
  return {
    externalId: `companies_house_registry:${companyNumber}`,
    name,
    country: 'GB',
    identifier: { scheme: 'ch-company-number', value: companyNumber },
    license: COMPANIES_HOUSE_LICENSE,
    attributes: { ch_registry: chForRaw },
    provenance: {
      sourceUrl: CH_COMPANY_SEARCH_URL,
      fetchedAt: nowIso,
      contentHash: createHash('sha256')
        .update(JSON.stringify(['companies_house_registry', companyNumber, name, chForRaw]))
        .digest('hex'),
      parserVersion: 'companies_house_registry/v2',
    },
  };
}

/**
 * Maps an INPI RNE / API Recherche d'entreprises company hit into a tier-4 canonical attribute patch.
 * French NAF codes are persisted in `attributes.registry.sic_codes` to match F1's closed SQL/TS schema.
 */
export function inpiHitToCanonicalPatch(hit: FrCompanyHit): CompanyAttributesPatch {
  const siren = hit.siren.trim();
  const foundedYear = parseFoundedYearFromIsoDate(hit.dateCreation);
  const status =
    hit.etatAdministratif === 'A'
      ? 'active'
      : hit.etatAdministratif === 'C'
        ? 'ceased'
        : normalizeSingleLineText(hit.etatAdministratif);
  const registryMeta: Record<string, unknown> = {
    jurisdiction: 'FR',
    ...(isSafeRegistrationNumber(siren) ? { reg_number: siren } : {}),
    ...(status && isSafeBusinessText(status, 80, 240) ? { status } : {}),
    ...(hit.dateCreation && isSafeIsoDate(hit.dateCreation)
      ? { incorporation_date: hit.dateCreation }
      : {}),
    ...(hit.nafCode && /^[A-Za-z0-9.-]{2,16}$/u.test(hit.nafCode)
      ? { sic_codes: [hit.nafCode] }
      : {}),
    ...(hit.natureJuridique && isSafeBusinessText(hit.natureJuridique, 120, 360)
      ? { legal_form: hit.natureJuridique }
      : {}),
    ...(hit.registeredAddress && isSafeBusinessText(hit.registeredAddress, 300, 900)
      ? { registered_address: hit.registeredAddress }
      : {}),
  };
  const attributes: Record<string, unknown> = {
    ...(Object.keys(registryMeta).length > 0 ? { registry: registryMeta } : {}),
    ...(isSafeRegistrationNumber(siren) ? { registration_number: siren } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(hit.trancheEffectif && isSafeEmployeeBand(hit.trancheEffectif)
      ? { employee_band: hit.trancheEffectif }
      : {}),
    ...(hit.categorieEntreprise && isSafeBusinessText(hit.categorieEntreprise, 40, 120)
      ? { size_tier: hit.categorieEntreprise }
      : {}),
    ...(hit.addressLine1 && isSafeBusinessText(hit.addressLine1, 200, 600)
      ? { address_line_1: hit.addressLine1 }
      : {}),
    ...(hit.postalCode && isSafePostalCode(hit.postalCode) ? { postal_code: hit.postalCode } : {}),
    ...(hit.city && isSafeBusinessText(hit.city, 120, 360) ? { city: hit.city } : {}),
  };
  return {
    sourceKey: 'registry',
    attributes,
    country: 'FR',
    sourceUrl: `${INPI_ANNUAIRE_BASE}${encodeURIComponent(siren)}`,
    license: INPI_RNE_LICENSE,
  };
}

/**
 * Maps an INPI RNE company hit into a governed F1 `registry` raw record aligned 1:1 with
 * `raw-source-provider-schema.ts` and SQL `raw_source_provider_payload_valid_v2`.
 */
export function inpiHitToRawRecord(
  hit: FrCompanyHit,
  nowIso = new Date().toISOString(),
): ProviderCompanyRecord | null {
  const name = normalizeSingleLineText(hit.name);
  const siren = hit.siren.trim();
  const sirenToken = siren.replace(/[^A-Za-z0-9]/gu, '');
  if (!name || !sirenToken) return null;
  const patch = inpiHitToCanonicalPatch(hit);
  return {
    // Prefix digits with `fr` so generic `registry` externalId validation never flags 9-digit SIREN as a phone run.
    externalId: `inpi_rne:fr${sirenToken}`,
    name,
    country: 'FR',
    ...(isSafeRegistrationNumber(siren)
      ? { identifier: { scheme: 'registry-id:fr', value: siren } }
      : {}),
    // `raw_source_record` closed license whitelist for providerKey='registry' is public|licensed|byo;
    // Licence-Ouverte-2.0 attribution is persisted on `field_evidence.license`.
    license: 'public',
    attributes: patch.attributes,
    provenance: {
      sourceUrl: INPI_SEARCH_PROVENANCE_URL,
      fetchedAt: nowIso,
      contentHash: createHash('sha256')
        .update(JSON.stringify(['registry', 'inpi_rne', siren, name, patch.attributes]))
        .digest('hex'),
      parserVersion: 'inpi_rne/v2',
    },
  };
}

/**
 * Merges a registry/official `CompanyAttributesPatch` onto `canonical_company` inside an
 * existing `withWorkspace` transaction, enforcing suppression gates, F1 4-tier authority merge,
 * deterministic ISIC/NACE industry normalization from SIC/NAF codes, and conflict `field_evidence`.
 */
export async function applyCompanyAttributesPatchInTx(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly companyId: string;
    readonly patch: CompanyAttributesPatch;
    readonly now?: Date;
  },
): Promise<{ readonly updated: boolean; readonly promotedFields: readonly string[] }> {
  const current = await loadCompanyForSuppressionSafeWrite(tx, args.workspaceId, args.companyId);
  if (!current) return { updated: false, promotedFields: [] };

  const priorAttrs = sanitizeCanonicalCompanyAttributes(current.attributes);
  let mergedAttrs = mergeCanonicalCompanyAttributes(priorAttrs, args.patch.attributes, {
    sourceKey: args.patch.sourceKey,
  });

  const conflictEvidence = collectAttributeMergeConflicts(
    priorAttrs,
    args.patch.attributes,
    mergedAttrs,
    { sourceKey: args.patch.sourceKey },
  );

  const normPlan = planCompanyNormalization({
    country: current.country ?? args.patch.country ?? null,
    industry: current.industry,
    attributes: mergedAttrs,
  });

  const nextIndustry = !current.industry?.trim() ? normPlan.industry?.to : undefined;
  let industryNorm:
    | {
        isic_code: string;
        isic_name: string;
        nace_prefixes: string[];
        matched_terms: string[];
        sources: string[];
      }
    | undefined;
  if (normPlan.industry?.inference) {
    industryNorm = {
      isic_code: normPlan.industry.inference.isicCode,
      isic_name: normPlan.industry.inference.isicName,
      nace_prefixes: [...normPlan.industry.inference.nacePrefixes],
      matched_terms: [...normPlan.industry.inference.matchedTerms],
      sources: [...normPlan.industry.inference.sources],
    };
  } else if (!mergedAttrs.industry_normalization) {
    const inferenceOnly = planCompanyNormalization({
      country: current.country ?? args.patch.country ?? null,
      industry: null,
      attributes: mergedAttrs,
    });
    if (inferenceOnly.industry?.inference) {
      industryNorm = {
        isic_code: inferenceOnly.industry.inference.isicCode,
        isic_name: inferenceOnly.industry.inference.isicName,
        nace_prefixes: [...inferenceOnly.industry.inference.nacePrefixes],
        matched_terms: [...inferenceOnly.industry.inference.matchedTerms],
        sources: [...inferenceOnly.industry.inference.sources],
      };
    }
  }
  if (industryNorm) {
    mergedAttrs = mergeCanonicalCompanyAttributes(
      mergedAttrs,
      { industry_normalization: industryNorm },
      { sourceKey: args.patch.sourceKey },
    );
  }

  const normalizedPatchCountry = args.patch.country ? normalizeCountryValue(args.patch.country) : undefined;
  const nextCountry = !current.country?.trim()
    ? (normalizedPatchCountry ?? normPlan.country?.to)
    : undefined;

  const attrsChanged = !canonicalCompanyAttributesEqual(current.attributes, mergedAttrs);
  const now = args.now ?? new Date();
  const promotedFields: string[] = [];
  if (nextIndustry) promotedFields.push('industry');
  if (nextCountry) promotedFields.push('country');
  for (const key of Object.keys(mergedAttrs)) {
    if (!canonicalCompanyAttributesEqual(priorAttrs[key], mergedAttrs[key])) {
      promotedFields.push(`attributes.${key}`);
    }
  }

  if (attrsChanged || nextIndustry || nextCountry) {
    const updated = await tx.canonicalCompany.updateMany({
      where: { id: current.id, status: { not: 'SUPPRESSED' } },
      data: {
        ...(attrsChanged ? { attributes: mergedAttrs as Prisma.InputJsonObject } : {}),
        ...(nextIndustry ? { industry: nextIndustry } : {}),
        ...(nextCountry ? { country: nextCountry } : {}),
        version: { increment: 1 },
      },
    });
    if (updated.count !== 1) return { updated: false, promotedFields: [] };
    await touchCanonicalCompanyLastCheckedAt(tx, {
      workspaceId: args.workspaceId,
      companyId: current.id,
      checkedAt: now,
    });
  }

  if (conflictEvidence.length > 0) {
    await persistCompanyFieldEvidenceDrafts(tx, {
      workspaceId: args.workspaceId,
      companyId: current.id,
      providerKey: args.patch.sourceKey,
      sourceUrl: args.patch.sourceUrl,
      fetchedAt: now,
      license: args.patch.license,
      drafts: conflictEvidence,
    });
  }

  return {
    updated: attrsChanged || Boolean(nextIndustry) || Boolean(nextCountry),
    promotedFields,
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
  | 'profile_circuit_open' | 'profile_rate_limited' | 'profile_access_denied' | 'profile_request_failed'
  | 'company_changed';

type RegistryBindingResult = { outcome: 'allow' | 'conflict' | 'unverified' | 'duplicate' | 'inactive'; company?: BoundCompany; reason?: RegistryUnverifiedReason };

export async function reconcileWebsiteRegistry(input: {
  company: Company; companyId: string; domain: string | null; facts?: WebsiteIdentity;
  workspaceId: string; runId: string; prisma: PrismaService; broker: ExecutionBroker;
  authorizeExternalAction: () => Promise<boolean>; signal?: AbortSignal; deadlineMs: number; verifyProposedDomain?: boolean;
}): Promise<RegistryBindingResult> {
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
      if (error instanceof ToolPolicyDenied && error.reason.startsWith('recrawl_domain_circuit_open:')) {
        lookupFailure = 'profile_circuit_open';
        return undefined;
      }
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
  const applyBinding = async (tx: Prisma.TransactionClient): Promise<RegistryBindingResult> => {
    if (!await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId)) return { outcome: 'conflict' };
    if (!await runAllowsExternal(tx, input.workspaceId, input.runId)) return { outcome: 'unverified', reason: 'company_changed' };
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
    const chPatch = chProfileToCanonicalPatch(profile);
    const mergedAliases = mergeAliases(state.prior?.attributes, profile.previousNames);
    const attributes = mergeCanonicalCompanyAttributes(
      state.prior?.attributes,
      {
        ...chPatch.attributes,
        ...(mergedAliases ? { aliases: mergedAliases } : {}),
      },
      { sourceKey: chPatch.sourceKey },
    ) as Prisma.InputJsonObject;
    input.signal?.throwIfAborted();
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
  };
  return input.prisma.withWorkspace(input.workspaceId, async tx => {
    input.signal?.throwIfAborted();
    const result = await applyBinding(tx);
    // An abort during any awaited write must roll back the entire rebind, including both jobs.
    input.signal?.throwIfAborted();
    return result;
  });
}
