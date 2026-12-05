/** Internal same-response text recipe; no Tool input/context can install its producer. */
export const COMPANY_NAVIGATION_RECIPE = 'company-navigation/v4' as const;
export const SELLER_WEBSITE_NAVIGATION_RECIPE = 'seller-website-navigation/v4' as const;
export const PAGE_EVIDENCE_CACHE_RECIPE = 'page-evidence/v6' as const;
export const SELLER_WEBSITE_EVIDENCE_RECIPE = 'seller-website-evidence/v6' as const;
export type CompanyNavigationRecipe = typeof COMPANY_NAVIGATION_RECIPE | typeof SELLER_WEBSITE_NAVIGATION_RECIPE | typeof SELLER_WEBSITE_EVIDENCE_RECIPE | typeof PAGE_EVIDENCE_CACHE_RECIPE;
export type CompanyNavigationCapture = (document: Document, requestedUrl: string, responseUrl: string) => string;

export function isPageEvidenceRecipe(recipe?: CompanyNavigationRecipe): boolean {
  return recipe === PAGE_EVIDENCE_CACHE_RECIPE || recipe === SELLER_WEBSITE_EVIDENCE_RECIPE;
}
