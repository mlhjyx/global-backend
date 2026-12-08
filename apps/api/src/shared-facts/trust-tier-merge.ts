import { WEBSITE_LIST_FIELDS, websiteItemProofKey } from './entity-graph-types';
import {
  bucketAndPrioritizeRoleEmails,
  computeFactVersionHash,
  isWafOrStubWebsiteSummary,
  type EntityGraphFact,
  type EntitySignalsSummary,
  type FieldProvenanceEntry,
  type FieldProvenanceMap,
  type MailSecurityMetadata,
  type RegistryIds,
  type SourceTrustTier,
  type SupplyChainSignals,
  type TradeFairAppearance,
} from './entity-graph-model';

export const DEFAULT_DEAD_DOMAIN_SUPPRESS_THRESHOLD = 2;
export const DEFAULT_HARD_BOUNCE_SUPPRESS_THRESHOLD = 3;

export interface TrustTierMergeResult {
  readonly merged: EntityGraphFact;
  readonly changedFields: readonly string[];
  readonly preservedStrongerFields: readonly string[];
}

function existingTierFor(existing: EntityGraphFact, field: string): { tier: SourceTrustTier; observedAt: string } {
  const entry = existing.fieldProvenance[field];
  if (entry) return { tier: entry.tier, observedAt: entry.observedAt };
  return { tier: existing.sourceTrustTier, observedAt: existing.observedAt };
}

function isNewerOrEqual(incomingIso: string, existingIso: string): boolean {
  const inc = Date.parse(incomingIso);
  const ext = Date.parse(existingIso);
  if (!Number.isFinite(inc)) return false;
  if (!Number.isFinite(ext)) return true;
  return inc >= ext;
}

function mergeScalarField<T>(
  field: string,
  existing: EntityGraphFact,
  incoming: EntityGraphFact,
  existingVal: T,
  incomingVal: T,
  isEmpty: (val: T) => boolean,
  provenance: Record<string, FieldProvenanceEntry>,
  changedFields: string[],
  preservedStrongerFields: string[],
): T {
  const incEmpty = isEmpty(incomingVal);
  const extEmpty = isEmpty(existingVal);
  if (incEmpty) return existingVal;

  const incEntry: FieldProvenanceEntry = {
    tier: incoming.sourceTrustTier,
    sourceKind: incoming.sourceKind,
    observedAt: incoming.observedAt,
  };
  if (extEmpty) {
    provenance[field] = incEntry;
    changedFields.push(field);
    return incomingVal;
  }

  const prev = existingTierFor(existing, field);
  if (incoming.sourceTrustTier < prev.tier) {
    provenance[field] = incEntry;
    if (incomingVal !== existingVal) changedFields.push(field);
    return incomingVal;
  }
  if (incoming.sourceTrustTier > prev.tier) {
    preservedStrongerFields.push(field);
    return existingVal;
  }
  if (isNewerOrEqual(incoming.observedAt, prev.observedAt)) {
    provenance[field] = incEntry;
    if (incomingVal !== existingVal) changedFields.push(field);
    return incomingVal;
  }
  return existingVal;
}

function unionStringLists(
  primary: readonly string[],
  secondary: readonly string[],
  maxItems: number,
): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const item of [...primary, ...secondary]) {
    const key = item.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= maxItems) break;
  }
  return out;
}

function mergeListField(
  field: string,
  existing: EntityGraphFact,
  incoming: EntityGraphFact,
  existingVal: readonly string[],
  incomingVal: readonly string[],
  maxItems: number,
  provenance: Record<string, FieldProvenanceEntry>,
  changedFields: string[],
  preservedStrongerFields: string[],
): readonly string[] {
  if (incomingVal.length === 0) return existingVal;
  const incEntry: FieldProvenanceEntry = {
    tier: incoming.sourceTrustTier,
    sourceKind: incoming.sourceKind,
    observedAt: incoming.observedAt,
  };
  if (existingVal.length === 0) {
    provenance[field] = incEntry;
    changedFields.push(field);
    return incomingVal;
  }
  const prev = existingTierFor(existing, field);
  if (incoming.sourceTrustTier < prev.tier) {
    provenance[field] = incEntry;
    const merged = unionStringLists(incomingVal, existingVal, maxItems);
    changedFields.push(field);
    return merged;
  }
  if (incoming.sourceTrustTier > prev.tier) {
    // Weaker source can add strictly missing tags only without replacing or downgrading provenance.
    preservedStrongerFields.push(field);
    return unionStringLists(existingVal, incomingVal, maxItems);
  }
  const merged = unionStringLists(
    isNewerOrEqual(incoming.observedAt, prev.observedAt) ? incomingVal : existingVal,
    isNewerOrEqual(incoming.observedAt, prev.observedAt) ? existingVal : incomingVal,
    maxItems,
  );
  if (isNewerOrEqual(incoming.observedAt, prev.observedAt)) provenance[field] = incEntry;
  if (merged.length !== existingVal.length) changedFields.push(field);
  return merged;
}

function mergeRegistryIds(
  existing: EntityGraphFact,
  incoming: EntityGraphFact,
  provenance: Record<string, FieldProvenanceEntry>,
  changedFields: string[],
  preservedStrongerFields: string[],
): RegistryIds {
  const extKeys = Object.keys(existing.registryIds);
  const incKeys = Object.keys(incoming.registryIds);
  if (incKeys.length === 0) return existing.registryIds;

  const prev = existingTierFor(existing, 'registryIds');
  const out: Record<string, string> = { ...existing.registryIds };
  const incEntry: FieldProvenanceEntry = {
    tier: incoming.sourceTrustTier,
    sourceKind: incoming.sourceKind,
    observedAt: incoming.observedAt,
  };
  let updated = false;
  for (const [k, v] of Object.entries(incoming.registryIds)) {
    if (!v) continue;
    const hasExisting = Boolean(out[k]);
    if (!hasExisting) {
      out[k] = v;
      updated = true;
    } else if (incoming.sourceTrustTier < prev.tier || (incoming.sourceTrustTier === prev.tier && isNewerOrEqual(incoming.observedAt, prev.observedAt))) {
      if (out[k] !== v) updated = true;
      out[k] = v;
    } else {
      preservedStrongerFields.push(`registryIds.${k}`);
    }
  }
  if (updated && (extKeys.length === 0 || incoming.sourceTrustTier <= prev.tier)) {
    provenance.registryIds = incEntry;
    changedFields.push('registryIds');
  }
  return out as RegistryIds;
}

function mergeTradeFairYears(
  existing: readonly TradeFairAppearance[],
  incoming: readonly TradeFairAppearance[],
): readonly TradeFairAppearance[] {
  const out: TradeFairAppearance[] = [];
  const seen = new Set<string>();
  for (const item of [...existing, ...incoming]) {
    const key = `${item.fair.toLowerCase()}:${item.year}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
    if (out.length >= 30) break;
  }
  return out.sort((a, b) => b.year - a.year || a.fair.localeCompare(b.fair));
}

function mergeSupplyChainSignals(a: SupplyChainSignals, b: SupplyChainSignals): SupplyChainSignals {
  const hsCodes = unionStringLists(a.hsCodes ?? [], b.hsCodes ?? [], 16);
  const tenderCount = Math.max(a.tenderCount ?? 0, b.tenderCount ?? 0);
  const customsActive = a.customsActive === true || b.customsActive === true ? true : (b.customsActive ?? a.customsActive);
  const latestTenderAt =
    a.latestTenderAt && b.latestTenderAt
      ? (isNewerOrEqual(b.latestTenderAt, a.latestTenderAt) ? b.latestTenderAt : a.latestTenderAt)
      : (b.latestTenderAt ?? a.latestTenderAt);
  return {
    ...(tenderCount > 0 ? { tenderCount } : {}),
    ...(customsActive !== undefined ? { customsActive } : {}),
    ...(hsCodes.length > 0 ? { hsCodes } : {}),
    ...(latestTenderAt ? { latestTenderAt } : {}),
  };
}

function mergeSignalsSummary(a: EntitySignalsSummary, b: EntitySignalsSummary): EntitySignalsSummary {
  const maxOpt = (x?: number, y?: number) =>
    x === undefined && y === undefined ? undefined : Math.max(x ?? 0, y ?? 0);
  const lastSignalAt =
    a.lastSignalAt && b.lastSignalAt
      ? (isNewerOrEqual(b.lastSignalAt, a.lastSignalAt) ? b.lastSignalAt : a.lastSignalAt)
      : (b.lastSignalAt ?? a.lastSignalAt ?? null);
  const totalCount = maxOpt(a.totalCount, b.totalCount);
  const pageChangeCount90d = maxOpt(a.pageChangeCount90d, b.pageChangeCount90d);
  const rssItemCount90d = maxOpt(a.rssItemCount90d, b.rssItemCount90d);
  const hiringSignalCount90d = maxOpt(a.hiringSignalCount90d, b.hiringSignalCount90d);
  return {
    ...(totalCount !== undefined ? { totalCount } : {}),
    ...(pageChangeCount90d !== undefined ? { pageChangeCount90d } : {}),
    ...(rssItemCount90d !== undefined ? { rssItemCount90d } : {}),
    ...(hiringSignalCount90d !== undefined ? { hiringSignalCount90d } : {}),
    ...(lastSignalAt ? { lastSignalAt } : {}),
  };
}

function mergeMailSecurity(a: MailSecurityMetadata, b: MailSecurityMetadata): MailSecurityMetadata {
  const bNewer = !a.checkedAt || (Boolean(b.checkedAt) && isNewerOrEqual(b.checkedAt!, a.checkedAt));
  const primary = bNewer ? b : a;
  const secondary = bNewer ? a : b;
  const mxHosts = unionStringLists(primary.mxHosts ?? [], secondary.mxHosts ?? [], 8);
  return {
    ...(primary.spf !== undefined || secondary.spf !== undefined ? { spf: primary.spf ?? secondary.spf } : {}),
    ...(primary.dmarc !== undefined || secondary.dmarc !== undefined ? { dmarc: primary.dmarc ?? secondary.dmarc } : {}),
    ...(primary.catchAll !== undefined || secondary.catchAll !== undefined ? { catchAll: primary.catchAll ?? secondary.catchAll } : {}),
    ...(mxHosts.length > 0 ? { mxHosts } : {}),
    ...(primary.checkedAt ?? secondary.checkedAt ? { checkedAt: primary.checkedAt ?? secondary.checkedAt } : {}),
  };
}

const SANCTIONS_SEVERITY: Record<EntityGraphFact['sanctionsStatus'], number> = {
  unscreened: 0,
  clear: 1,
  potential_match: 2,
  confirmed_hit: 3,
};

/**
 * Field-level trust-tier merger enforcing `T1 Registry > T2 Official Website > T3 Trade Fair > T4 Search`.
 * Guarantees weaker or older observations NEVER overwrite stronger verified fields while allowing
 * complementary layers (e.g. T1 registry IDs + T2 official website metadata) to enrich the same entity.
 */
export function mergeEntityGraphFacts(
  existing: EntityGraphFact,
  incoming: EntityGraphFact,
): TrustTierMergeResult {
  const provenance: Record<string, FieldProvenanceEntry> = { ...existing.fieldProvenance };
  const changedFields: string[] = [];
  const preservedStrongerFields: string[] = [];
  const isNullish = (v: unknown) => v === null || v === undefined || v === '';

  const aliasDomains = mergeListField(
    'aliasDomains', existing, incoming, existing.aliasDomains, incoming.aliasDomains, 20,
    provenance, changedFields, preservedStrongerFields,
  );
  const legalName = mergeScalarField(
    'legalName', existing, incoming, existing.legalName, incoming.legalName, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const legalAliases = mergeListField(
    'legalAliases', existing, incoming, existing.legalAliases, incoming.legalAliases, 12,
    provenance, changedFields, preservedStrongerFields,
  );
  const parentEntityDomain = mergeScalarField(
    'parentEntityDomain', existing, incoming, existing.parentEntityDomain, incoming.parentEntityDomain, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const country = mergeScalarField(
    'country', existing, incoming, existing.country, incoming.country, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const registryIds = mergeRegistryIds(existing, incoming, provenance, changedFields, preservedStrongerFields);
  const operatingStatus = mergeScalarField(
    'operatingStatus', existing, incoming, existing.operatingStatus, incoming.operatingStatus,
    (v) => v === 'unknown', provenance, changedFields, preservedStrongerFields,
  );
  const employeeBand = mergeScalarField(
    'employeeBand', existing, incoming, existing.employeeBand, incoming.employeeBand,
    (v) => !v || v === 'unknown', provenance, changedFields, preservedStrongerFields,
  );
  const revenueBand = mergeScalarField(
    'revenueBand', existing, incoming, existing.revenueBand, incoming.revenueBand,
    (v) => !v || v === 'unknown', provenance, changedFields, preservedStrongerFields,
  );
  const capitalBand = mergeScalarField(
    'capitalBand', existing, incoming, existing.capitalBand, incoming.capitalBand, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const locations = mergeListField(
    'locations', existing, incoming, existing.locations, incoming.locations, 20,
    provenance, changedFields, preservedStrongerFields,
  );
  const domainAgeYears = mergeScalarField(
    'domainAgeYears', existing, incoming, existing.domainAgeYears, incoming.domainAgeYears,
    (v) => v === null, provenance, changedFields, preservedStrongerFields,
  );
  const tradeRole = mergeScalarField(
    'tradeRole', existing, incoming, existing.tradeRole, incoming.tradeRole,
    (v) => v === 'unknown', provenance, changedFields, preservedStrongerFields,
  );
  const partnerBrands = mergeListField(
    'partnerBrands', existing, incoming, existing.partnerBrands, incoming.partnerBrands, 40,
    provenance, changedFields, preservedStrongerFields,
  );
  const rawMergedSummary = mergeScalarField(
    'websiteSummary',
    existing,
    incoming,
    existing.websiteSummary,
    incoming.websiteSummary,
    (v) => isNullish(v) || isWafOrStubWebsiteSummary(v),
    provenance,
    changedFields,
    preservedStrongerFields,
  );
  const websiteSummary = isWafOrStubWebsiteSummary(rawMergedSummary) ? null : rawMergedSummary;
  const productCategories = mergeListField(
    'productCategories', existing, incoming, existing.productCategories, incoming.productCategories, 12,
    provenance, changedFields, preservedStrongerFields,
  );
  const applicationSegments = mergeListField(
    'applicationSegments', existing, incoming, existing.applicationSegments, incoming.applicationSegments, 16,
    provenance, changedFields, preservedStrongerFields,
  );
  const techSpecTags = mergeListField(
    'techSpecTags', existing, incoming, existing.techSpecTags, incoming.techSpecTags, 24,
    provenance, changedFields, preservedStrongerFields,
  );
  const certifications = mergeListField(
    'certifications', existing, incoming, existing.certifications, incoming.certifications, 24,
    provenance, changedFields, preservedStrongerFields,
  );
  const endMarkets = mergeListField(
    'endMarkets', existing, incoming, existing.endMarkets, incoming.endMarkets, 30,
    provenance, changedFields, preservedStrongerFields,
  );

  const combinedRoleEmailRaw = mergeListField(
    'roleEmails', existing, incoming, existing.roleEmails, incoming.roleEmails, 10,
    provenance, changedFields, preservedStrongerFields,
  );
  const rebuckets = bucketAndPrioritizeRoleEmails(combinedRoleEmailRaw, existing.domain, aliasDomains);
  const switchboardPhones = unionStringLists(existing.switchboardPhones, incoming.switchboardPhones, 3);
  const supplierPortalUrl = mergeScalarField(
    'supplierPortalUrl', existing, incoming, existing.supplierPortalUrl, incoming.supplierPortalUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const inquiryFormUrl = mergeScalarField(
    'inquiryFormUrl', existing, incoming, existing.inquiryFormUrl, incoming.inquiryFormUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const contactPageUrl = mergeScalarField(
    'contactPageUrl', existing, incoming, existing.contactPageUrl, incoming.contactPageUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const impressumUrl = mergeScalarField(
    'impressumUrl', existing, incoming, existing.impressumUrl, incoming.impressumUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const managementPageUrl = mergeScalarField(
    'managementPageUrl', existing, incoming, existing.managementPageUrl, incoming.managementPageUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const linkedinCompanyUrl = mergeScalarField(
    'linkedinCompanyUrl', existing, incoming, existing.linkedinCompanyUrl, incoming.linkedinCompanyUrl, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const publicWhatsapp = mergeScalarField(
    'publicWhatsapp', existing, incoming, existing.publicWhatsapp, incoming.publicWhatsapp, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const mxProvider = mergeScalarField(
    'mxProvider', existing, incoming, existing.mxProvider, incoming.mxProvider, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const emailPattern = mergeScalarField(
    'emailPattern', existing, incoming, existing.emailPattern, incoming.emailPattern, isNullish,
    provenance, changedFields, preservedStrongerFields,
  );
  const preferredFetchStrategy = mergeScalarField(
    'preferredFetchStrategy', existing, incoming, existing.preferredFetchStrategy, incoming.preferredFetchStrategy,
    (v) => !v || v === 'skipped', provenance, changedFields, preservedStrongerFields,
  );

  // Sanctions status: keep more severe or more recently screened decision (fail-closed on hits).
  const keepIncomingSanctions =
    SANCTIONS_SEVERITY[incoming.sanctionsStatus] > SANCTIONS_SEVERITY[existing.sanctionsStatus] ||
    (SANCTIONS_SEVERITY[incoming.sanctionsStatus] === SANCTIONS_SEVERITY[existing.sanctionsStatus] &&
      Boolean(incoming.sanctionsScreenedAt) &&
      isNewerOrEqual(incoming.sanctionsScreenedAt!, existing.sanctionsScreenedAt ?? ''));

  const pickStrongerSource =
    incoming.sourceTrustTier < existing.sourceTrustTier ||
    (incoming.sourceTrustTier === existing.sourceTrustTier && isNewerOrEqual(incoming.observedAt, existing.observedAt));

  const latestObservedAt = isNewerOrEqual(incoming.observedAt, existing.observedAt)
    ? incoming.observedAt
    : existing.observedAt;
  const latestVerifiedAt = isNewerOrEqual(incoming.lastVerifiedAt, existing.lastVerifiedAt)
    ? incoming.lastVerifiedAt
    : existing.lastVerifiedAt;
  const latestExpiresAt = isNewerOrEqual(incoming.expiresAt, existing.expiresAt)
    ? incoming.expiresAt
    : existing.expiresAt;

  const mergedBase: Omit<EntityGraphFact, 'factVersionHash'> = {
    entityId: existing.entityId,
    schemaVersion: existing.schemaVersion,
    domain: existing.domain,
    homepageUrl: incoming.sourceTrustTier <= existing.sourceTrustTier ? incoming.homepageUrl : existing.homepageUrl,
    aliasDomains,
    legalName,
    legalAliases,
    parentEntityDomain,
    country,
    registryIds,
    operatingStatus,
    employeeBand,
    revenueBand,
    capitalBand,
    locations,
    domainAgeYears,
    tradeRole,
    partnerBrands,
    supplyChainSignals: mergeSupplyChainSignals(existing.supplyChainSignals, incoming.supplyChainSignals),
    websiteSummary,
    productCategories,
    applicationSegments,
    techSpecTags,
    certifications,
    endMarkets,
    tradeFairYears: mergeTradeFairYears(existing.tradeFairYears, incoming.tradeFairYears),
    signalsSummary: mergeSignalsSummary(existing.signalsSummary, incoming.signalsSummary),
    roleEmails: rebuckets.roleEmails,
    roleEmailBuckets: rebuckets.roleEmailBuckets,
    switchboardPhones,
    supplierPortalUrl,
    inquiryFormUrl,
    contactPageUrl,
    impressumUrl,
    managementPageUrl,
    linkedinCompanyUrl,
    publicWhatsapp,
    mxProvider,
    mailSecurity: mergeMailSecurity(existing.mailSecurity, incoming.mailSecurity),
    emailPattern,
    preferredFetchStrategy,
    sanctionsStatus: keepIncomingSanctions ? incoming.sanctionsStatus : existing.sanctionsStatus,
    sanctionsScreenedAt: keepIncomingSanctions ? incoming.sanctionsScreenedAt : existing.sanctionsScreenedAt,
    sourceKind: pickStrongerSource ? incoming.sourceKind : existing.sourceKind,
    sourceTrustTier: Math.min(existing.sourceTrustTier, incoming.sourceTrustTier) as SourceTrustTier,
    fieldProvenance: provenance as FieldProvenanceMap,
    observedAt: latestObservedAt,
    lastVerifiedAt: latestVerifiedAt,
    expiresAt: latestExpiresAt,
    ttlDays: Math.max(existing.ttlDays, incoming.ttlDays),
    healthStatus: existing.healthStatus,
    deadSignalCount: existing.deadSignalCount,
    hardBounceCount: existing.hardBounceCount,
    suppressedAt: existing.suppressedAt,
    suppressedReason: existing.suppressedReason,
    embedding: incoming.embedding ?? existing.embedding,
    embedModel: incoming.embedding ? incoming.embedModel : existing.embedModel,
    embedVersion: incoming.embedding ? incoming.embedVersion : existing.embedVersion,
  };

  for (const key of Object.keys(provenance)) {
    if (key.startsWith('websiteItem.')) delete provenance[key];
  }
  for (const field of WEBSITE_LIST_FIELDS) {
    for (const value of mergedBase[field]) {
      const key = websiteItemProofKey(field, value);
      const a = existing.fieldProvenance[key];
      const b = incoming.fieldProvenance[key];
      const primary = a && b ? (isNewerOrEqual(b.observedAt, a.observedAt) ? b : a) : a ?? b;
      const secondary = a && b ? (primary === b ? a : b) : undefined;
      if (primary) {
        const phoneSourceContext = primary.phoneSourceContext ?? secondary?.phoneSourceContext;
        provenance[key] =
          phoneSourceContext && !primary.phoneSourceContext
            ? { ...primary, phoneSourceContext }
            : primary;
      }
    }
  }

  return {
    merged: {
      ...mergedBase,
      factVersionHash: computeFactVersionHash(mergedBase),
    },
    changedFields: [...new Set(changedFields)],
    preservedStrongerFields: [...new Set(preservedStrongerFields)],
  };
}

export function applyHealthSuppressionSignal(
  fact: EntityGraphFact,
  kind: 'dead_domain' | 'hard_bounce',
  reason: string,
  opts: {
    now?: Date;
    deadThreshold?: number;
    hardBounceThreshold?: number;
    immediate?: boolean;
  } = {},
): EntityGraphFact {
  const nowIso = (opts.now ?? new Date()).toISOString();
  const safeReason = reason.trim().slice(0, 160) || kind;
  const deadCount = kind === 'dead_domain' ? fact.deadSignalCount + 1 : fact.deadSignalCount;
  const bounceCount = kind === 'hard_bounce' ? fact.hardBounceCount + 1 : fact.hardBounceCount;
  const deadLimit = opts.deadThreshold ?? DEFAULT_DEAD_DOMAIN_SUPPRESS_THRESHOLD;
  const bounceLimit = opts.hardBounceThreshold ?? DEFAULT_HARD_BOUNCE_SUPPRESS_THRESHOLD;

  let nextHealth = fact.healthStatus;
  let suppressedAt = fact.suppressedAt;
  let suppressedReason = fact.suppressedReason;

  if (kind === 'dead_domain' && (opts.immediate || deadCount >= deadLimit)) {
    nextHealth = 'dead_domain';
    suppressedAt ??= nowIso;
    suppressedReason = safeReason;
  } else if (kind === 'hard_bounce' && (opts.immediate || bounceCount >= bounceLimit)) {
    nextHealth = 'hard_bounce_suppressed';
    suppressedAt ??= nowIso;
    suppressedReason = safeReason;
  }

  return {
    ...fact,
    healthStatus: nextHealth,
    deadSignalCount: deadCount,
    hardBounceCount: bounceCount,
    suppressedAt,
    suppressedReason,
  };
}
