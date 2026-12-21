import { currentSalesObservation } from '../shared-facts/website-sales-evidence';
import { isStableSafeHttpsUrl } from './raw-source-provider-normalizer';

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

export type BuyerProof = {
  activity?: VerifiedBuyerActivity;
  version: 'buyer-verification/v1';
  status: 'verified';
  primaryRole: (typeof BUYER_ROLES)[number];
  url: string;
  observedAt: string;
  pageHash: string;
  quoteHash: string;
  support?: { url: string; observedAt: string; pageHash: string; quoteHash: string };
};

export function verifiedBuyerProof(value: unknown): value is BuyerProof {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proof = value as Partial<BuyerProof>;
  if (proof.activity !== undefined && (!proof.primaryRole || !roleAllowsActivity(proof.primaryRole, proof.activity))) return false;
  const support = proof.support;
  if (support !== undefined && (!support || !isStableSafeHttpsUrl(support.url) ||
      !currentSalesObservation(support.observedAt) || proof.quoteHash === support.quoteHash ||
      ![support.pageHash, support.quoteHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash)))) return false;
  return proof.version === 'buyer-verification/v1' && proof.status === 'verified' &&
    !!proof.primaryRole && BUYER_ROLES.includes(proof.primaryRole) && isStableSafeHttpsUrl(proof.url) &&
    currentSalesObservation(proof.observedAt) &&
    [proof.pageHash, proof.quoteHash].every(hash => typeof hash === 'string' && /^[a-f0-9]{64}$/u.test(hash));
}

// Only the engine can describe the missing evidence. A reason is not a
// permission and can never change the persisted decision or grant access.
export const BUYER_GAPS = ['source', 'product', 'relationship', 'role', 'support', 'market'] as const;
export type BuyerGap = typeof BUYER_GAPS[number];

export function pendingBuyerGap(value: unknown): BuyerGap | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const row = value as Record<string, unknown>;
  if (row.version !== 'buyer-verification/v1' || row.status !== 'pending') return undefined;
  return BUYER_GAPS.find(gap => gap === row.gap);
}

export function buyerVerificationFor(fit: { verdict: string; buyerProof?: BuyerProof; buyerGap?: BuyerGap }) {
  if (fit.verdict === 'match' && verifiedBuyerProof(fit.buyerProof)) return fit.buyerProof;
  return {
    version: 'buyer-verification/v1' as const,
    ...(fit.verdict === 'weak' && fit.buyerGap && BUYER_GAPS.includes(fit.buyerGap) ? { gap: fit.buyerGap } : {}),
    status: fit.verdict === 'mismatch' ? 'excluded' as const : 'pending' as const,
  };
}
