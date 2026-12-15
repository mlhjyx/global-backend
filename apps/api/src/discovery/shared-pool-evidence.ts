import type { EntityGraphFact } from '../shared-facts/entity-graph-types';
import type { GreenCompanyFact } from '../shared-facts/green-company-fact';
import { directProductTerms, hasProductTerm, productFamilyVerificationTerms, readProductIntent, type ProductIntent } from './product-intent';
import { websiteLocationEvidence } from './streaming/buyer-qualification';
import { inferredBuyerCountry, marketCountry, targetCountryCodes } from './streaming/qualification-evidence';

export function sharedFactCurrent(fact: EntityGraphFact | GreenCompanyFact, nowMs: number): boolean {
  return Date.parse(fact.observedAt) <= nowMs && Date.parse(fact.expiresAt) > nowMs &&
    (!('lastVerifiedAt' in fact) || Date.parse(fact.lastVerifiedAt) <= nowMs);
}

export interface SharedPoolEvidenceScope {
  readonly nowMs?: number;
  readonly countries?: readonly string[];
  readonly productIntent?: ProductIntent;
}

export function sharedPoolEvidenceScopeForIcp(icp: { targetMarkets: unknown; companyAttributes: unknown }): SharedPoolEvidenceScope {
  return { countries: targetCountryCodes(icp.targetMarkets), productIntent: readProductIntent(icp.companyAttributes) };
}

export function assessSharedPoolEvidence(fact: EntityGraphFact | GreenCompanyFact, scope: SharedPoolEvidenceScope): {
  readonly productMatch: 'direct' | 'family' | 'none';
  readonly marketNeedsVerification: boolean;
  readonly marketConflict: boolean;
  readonly current: boolean;
} {
  const current = sharedFactCurrent(fact, scope.nowMs ?? Date.now());
  const graph = 'lastVerifiedAt' in fact ? fact : undefined;
  const tags = [...fact.productCategories, ...graph?.techSpecTags ?? [], fact.websiteSummary ?? ''];
  const direct = scope.productIntent ? directProductTerms(scope.productIntent) : [];
  const family = productFamilyVerificationTerms(scope.productIntent);
  const productMatch = direct.length === 0 || tags.some((text) => hasProductTerm(text, direct))
    ? 'direct' : tags.some((text) => hasProductTerm(text, family)) ? 'family' : 'none';
  const countries = (scope.countries ?? []).map((c) => c.trim().toUpperCase()).filter(Boolean);
  const domicile = marketCountry(fact.country) ??
    inferredBuyerCountry({ domain: fact.domain, legalName: fact.legalName });
  const foreign = countries.length > 0 && Boolean(domicile && !countries.includes(domicile));
  const missingCountry = countries.length > 0 && !domicile;
  // A cached summary can point to a location conflict. Re-read the site before using it as proof.
  const locations = current && countries.length && fact.websiteSummary && graph?.fieldProvenance.country?.tier !== 1
    ? websiteLocationEvidence({ url: fact.homepageUrl, fetchedAt: graph?.lastVerifiedAt ?? fact.observedAt, text: fact.websiteSummary }, fact.domain, fact.legalName)
    : [];
  const summaryConflict = locations.length > 0 && locations.every(({ country }) => !countries.includes(country));
  const marketConflict = foreign || summaryConflict;
  return {
    current, productMatch,
    marketConflict,
    marketNeedsVerification: !current || missingCountry || marketConflict,
  };
}
