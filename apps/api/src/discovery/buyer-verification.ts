import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { extractQuantities } from '../company/claim-evidence-grounding';
import { readProductRequirements } from '../icp/product-requirements';
import { readFrozenProductScope } from '../icp/product-selection-scope';
import { currentSalesObservation } from '../shared-facts/website-sales-evidence';
import { isCommandUuid } from '../temporal/customer-command';
import { isStableSafeHttpsUrl } from './raw-source-provider-normalizer';
import type { SpecificationGap } from './streaming/fit-product-requirements';

// A buyer role describes the relationship to the selected products, not the company's trade label.
export const BUYER_ROLES = [
  'distributor', 'retail_private_label', 'brand_sourcing', 'ecommerce_seller',
  'oem_integrator', 'end_user_factory', 'converter_processor', 'project_contractor',
  'aftermarket_service', 'institution_public', 'commercial_bulk', 'trading_agent',
] as const;
export const RELATIONSHIP_ROLES = [
  ...BUYER_ROLES, 'competitor_manufacturer', 'platform_only', 'media_association', 'unrelated', 'unknown',
] as const;
// The verified activity describes the website evidence. It never
// asserts a past order, a relationship with this seller or present intent.
export const BUYER_ACTIVITIES = ['sale', 'sourcing', 'integration', 'use', 'contract'] as const;
export type VerifiedBuyerActivity = typeof BUYER_ACTIVITIES[number];

const rolesByActivity: Record<VerifiedBuyerActivity, readonly (typeof BUYER_ROLES)[number][]> = {
  sale: ['distributor', 'retail_private_label', 'ecommerce_seller', 'aftermarket_service'],
  sourcing: BUYER_ROLES,
  integration: ['oem_integrator', 'converter_processor', 'project_contractor'],
  use: ['end_user_factory', 'commercial_bulk', 'institution_public', 'aftermarket_service', 'converter_processor'],
  contract: ['project_contractor', 'institution_public'],
};
export function roleAllowsActivity(role: typeof BUYER_ROLES[number], activity: VerifiedBuyerActivity): boolean {
  return BUYER_ACTIVITIES.includes(activity) && rolesByActivity[activity].includes(role);
}

export const SALE_RELATIONSHIP_VERSION = 'buyer-relationship/v2' as const;

export type BuyerProof = {
  relationshipVersion?: typeof SALE_RELATIONSHIP_VERSION;
  activity?: VerifiedBuyerActivity;
  version: 'buyer-verification/v1';
  status: 'verified';
  primaryRole: (typeof BUYER_ROLES)[number];
  url: string;
  observedAt: string;
  pageHash: string;
  quoteHash: string;
  specification?: { offeringId: string; requirementsHash: string; attributeHashes: string[] };
  support?: { url: string; observedAt: string; pageHash: string; quoteHash: string };
};

function validHash(hash: unknown): hash is string {
  return typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash);
}

function validProofShape(value: unknown): value is BuyerProof {
  if (!value || typeof value !== 'object' || Array.isArray(value) ||
      Object.hasOwn(value, 'gap') || Object.hasOwn(value, 'specificationGap')) return false;
  const proof = value as Partial<BuyerProof>;
  const spec = proof.specification;
  if (spec !== undefined && (!spec || !isCommandUuid(spec.offeringId) || !validHash(spec.requirementsHash) ||
      !Array.isArray(spec.attributeHashes) || !spec.attributeHashes.every(validHash))) return false;
  if (proof.activity !== undefined && (!proof.primaryRole || !roleAllowsActivity(proof.primaryRole, proof.activity))) return false;
  const support = proof.support;
  if (support !== undefined && (!support || !isStableSafeHttpsUrl(support.url) ||
      !currentSalesObservation(support.observedAt) || proof.quoteHash === support.quoteHash ||
      ![support.pageHash, support.quoteHash].every(validHash))) return false;
  return proof.version === 'buyer-verification/v1' && proof.status === 'verified' &&
    !!proof.primaryRole && BUYER_ROLES.includes(proof.primaryRole) && isStableSafeHttpsUrl(proof.url) &&
    currentSalesObservation(proof.observedAt) &&
    [proof.pageHash, proof.quoteHash].every(validHash);
}

// A versionless sale (or an old record with no activity) cannot prove
// independent supply. Do not invalidate a different, explicit activity.
function currentRelationship(proof: BuyerProof): boolean {
  if (!proof.activity) return false;
  if (proof.relationshipVersion === undefined) return proof.activity !== 'sale';
  return proof.relationshipVersion === SALE_RELATIONSHIP_VERSION;
}

export function verifiedBuyerProof(value: unknown): value is BuyerProof {
  return validProofShape(value) && currentRelationship(value);
}

export function needsRelationshipReview(value: unknown): boolean {
  return validProofShape(value) && !currentRelationship(value);
}

// Only use aliases for comparison. Keep citation coordinates and hashes
// on the independently normalized source, never on the rewritten units.
export function measurementText(text: string): string {
  return text.normalize('NFKC').replace(/(\d\s*)(?:微米|microns?\b)/giu, '$1μm');
}

// Do not let an unrecognized unit opt out of range checks or versioning.
// Standalone identifiers such as VX80 retain their non-quantity treatment.
export function isMeasurement(text: string, quantities = extractQuantities(text)): boolean {
  return quantities.length > 0 || /(?:^|[^\p{L}\d])\d+(?:[.,]\d+)?\s*[\p{L}%°]/u.test(text);
}

// Even when a sibling product has no custom requirements, it needs its own
// confirmed identity. Only a profile without any requirements uses a legacy proof.
function specificationBinding(attributes: unknown, offeringId?: string) {
  let requirements;
  try {
    requirements = readProductRequirements(attributes);
  } catch (error) {
    if (error instanceof BadRequestException) return undefined;
    throw error;
  }
  if (!requirements.length) return null;
  if (!isCommandUuid(offeringId)) return undefined;
  const id = offeringId.toLowerCase();
  const scope = readFrozenProductScope(attributes);
  const items = scope.confirmedItems.filter(item => item.offeringId?.toLowerCase() === id);
  const item = items[0];
  if (items.length !== 1 || !item || !validHash(item.coreDigest)) return undefined;
  const row = requirements.find(entry => entry.offeringId.toLowerCase() === id);
  // Proofs made with the document extractor's approximate equality
  // cannot stand in for the stricter numeric requirement check.
  const numeric = row?.mustHave.some(text => isMeasurement(measurementText(text)));
  const requirementsHash = createHash('sha256').update(JSON.stringify([
    numeric ? 'buyer-specification/v7' : 'buyer-specification/v1', scope.sellerCompanyId, id, item.coreDigest, item.name,
    row ? [row.targetCategory, row.representativeModel, row.acceptableAlternatives, row.mustHave, row.verifyLater] : null,
  ])).digest('hex');
  return { requirementsHash, count: row?.mustHave.length ?? 0 };
}

export function specificationHash(companyAttributes: unknown, offeringId: string): string | undefined {
  return specificationBinding(companyAttributes, offeringId)?.requirementsHash;
}

// Invalid stored requirements are not an unscoped legacy profile.
export function allowsUnboundBuyer(companyAttributes: unknown): boolean {
  return specificationBinding(companyAttributes) === null;
}

export function verifiedBuyerProofFor(value: unknown, companyAttributes: unknown): value is BuyerProof {
  if (!verifiedBuyerProof(value)) return false;
  const spec = value.specification;
  const binding = specificationBinding(companyAttributes, spec?.offeringId);
  if (binding === null) return spec === undefined;
  return !!binding && !!spec && spec.requirementsHash === binding.requirementsHash &&
    spec.attributeHashes.length === binding.count;
}

// Only the engine can describe the missing evidence. A reason is not a
// permission and can never change the persisted decision or grant access.
export const BUYER_GAPS = ['source', 'product', 'relationship', 'role', 'support', 'market', 'specification'] as const;
export type BuyerGap = typeof BUYER_GAPS[number];

export function pendingBuyerGap(value: unknown): BuyerGap | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.version !== 'buyer-verification/v1' || row.status !== 'pending') return undefined;
  return BUYER_GAPS.find(gap => gap === row.gap);
}

// Return only a product reference and one-based positions. The requirement
// text, model commentary and quotes must never be copied to this projection.
function specificationGapFields(gap: BuyerGap | undefined, detail: unknown): { specificationGap?: SpecificationGap } {
  if (gap !== 'specification' || !detail || typeof detail !== 'object' || Array.isArray(detail)) return {};
  const { offeringId, missing } = detail as Record<string, unknown>;
  if (!isCommandUuid(offeringId) || !Array.isArray(missing) || !missing.length || missing.length > 6 ||
      ![...missing].every(index => Number.isInteger(index) && index >= 1 && index <= 6) ||
      new Set(missing).size !== missing.length) return {};
  const positions: number[] = [...missing];
  Object.freeze(positions);
  return { specificationGap: Object.freeze({ offeringId, missing: positions }) };
}

export function pendingBuyerGapFields(value: unknown): { gap?: BuyerGap; specificationGap?: SpecificationGap } {
  const gap = pendingBuyerGap(value);
  return gap ? { gap, ...specificationGapFields(gap, (value as Record<string, unknown>).specificationGap) } : {};
}

export function buyerVerificationFor(fit: {
  verdict: string; buyerProof?: BuyerProof; buyerGap?: BuyerGap; specificationGap?: unknown;
}) {
  if (fit.verdict === 'match' && !fit.buyerGap && !fit.specificationGap && verifiedBuyerProof(fit.buyerProof)) return fit.buyerProof;
  const gap = fit.verdict === 'match' && needsRelationshipReview(fit.buyerProof) ? 'relationship' :
    fit.verdict === 'weak' && fit.buyerGap && BUYER_GAPS.includes(fit.buyerGap) ? fit.buyerGap : undefined;
  return {
    version: 'buyer-verification/v1' as const,
    ...(gap ? { gap, ...specificationGapFields(gap, fit.specificationGap) } : {}),
    status: fit.verdict === 'mismatch' ? 'excluded' as const : 'pending' as const,
  };
}
