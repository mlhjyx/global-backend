import type { EntityGraphFact } from '../shared-facts/entity-graph-types';
import { directProductTerms, hasProductTerm, productFamilyVerificationTerms, type ProductIntent } from './product-intent';
import { websiteLocationEvidence } from './streaming/buyer-qualification';

export interface SharedPoolEvidenceScope {
  readonly countries?: readonly string[];
  readonly productIntent?: ProductIntent;
}

export function assessSharedPoolEvidence(fact: EntityGraphFact, scope: SharedPoolEvidenceScope): {
  readonly productMatch: 'direct' | 'family' | 'none';
  readonly marketNeedsVerification: boolean;
} {
  const tags = [...fact.productCategories, ...fact.techSpecTags, fact.websiteSummary ?? ''];
  const direct = scope.productIntent ? directProductTerms(scope.productIntent) : [];
  const family = productFamilyVerificationTerms(scope.productIntent);
  const productMatch = direct.length === 0 || tags.some((text) => hasProductTerm(text, direct))
    ? 'direct' : tags.some((text) => hasProductTerm(text, family)) ? 'family' : 'none';
  const countries = scope.countries ?? [];
  // A cached summary can point to a location conflict. Re-read the site before using it as proof.
  const locations = countries.length && fact.websiteSummary && fact.fieldProvenance.country?.tier !== 1
    ? websiteLocationEvidence({ url: fact.homepageUrl, fetchedAt: fact.lastVerifiedAt, text: fact.websiteSummary }, fact.domain, fact.legalName)
    : [];
  return {
    productMatch,
    marketNeedsVerification: locations.length > 0 && locations.every(({ country }) => !countries.includes(country)),
  };
}
