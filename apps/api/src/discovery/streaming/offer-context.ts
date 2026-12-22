import { currentSalesObservation } from '../../shared-facts/website-sales-evidence';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import { readOfferEvidence, type OfferEvidence } from './offer-evidence';

// Only the original, admitted in-process capture carries this context. In
// particular a JSON copy from a shared profile or a previous run cannot supply it.
const captures = new WeakMap<CompanyOverviewPage, {
  text: string; url: string; observedAt: string; offers: readonly OfferEvidence[]; budgetLimited: boolean;
}>();

export function captureOfferContext<T extends CompanyOverviewPage>(page: T, html: string): T {
  const { offers, budgetLimited } = readOfferEvidence(html, page.url);
  captures.delete(page);
  if (offers.length || budgetLimited) captures.set(page, { text: page.text, url: page.url, observedAt: page.fetchedAt, offers, budgetLimited });
  return page;
}

export function hasOfferContext(page: CompanyOverviewPage | undefined): boolean {
  return !!page && !!captures.get(page)?.offers.length;
}

// Pass whole declarations only. Never concatenate these fields to the
// quotable sales text, and do not treat a missing field as negative evidence.
export function offerHints(domain: string | null, pages: readonly CompanyOverviewPage[] = []) {
  const hints: OfferEvidence[] = [];
  let remaining = 4_000;
  let budgetLimited = pages.length > 3;
  for (const page of pages.slice(0, 3)) {
    const capture = captures.get(page);
    if (!capture || capture.url !== page.url || capture.text !== page.text || capture.observedAt !== page.fetchedAt ||
        !companyWebsiteSource(page.url, domain) || !currentSalesObservation(page.fetchedAt)) continue;
    budgetLimited ||= capture.budgetLimited;
    for (const offer of capture.offers) {
      const size = JSON.stringify(offer).length;
      if (size > remaining || hints.length >= 6) {
        budgetLimited = true;
        continue;
      }
      hints.push(offer);
      remaining -= size;
    }
  }
  return hints.length ? { offers: hints, budgetLimited } : undefined;
}

export const offerGuidance = 'offer_hints is a partial set of unverified page declarations for follow-up only. Missing entries prove nothing. Keep each offer, seller, action, product, model and property together. offeredBy is the party making the offer, not necessarily the seller. A same-site reference does not verify identity. Sell describes direction only. Check offerTerms and product.terms separately for availability, validity, condition and accessory status. A price deadline only concerns price. isConsumableFor identifies a consumable, not the equipment. hasAddOn flags an additional offer. requiresBaseOffer means this item is only offered with a base offer. otherRestrictions means details were withheld and must be checked. Missing, unknown or conflicting terms cannot prove current availability or new condition. Never infer a sale, sourcing, eligibility or contact permission from markup. Do not copy markup into citations, company facts or reasons. Check the same party, product and conditions in the supplied website text. For contradictions on the same item keep the conflict unresolved, and do not mark disputed conditions as met.';
