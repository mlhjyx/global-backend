import { REGISTRY_FRAME_CONTRACTS } from "../registry/raw-contract";

/**
 * Reserved `source_policy.domain` key of the generic policy for a company's own website.
 *
 * Only public_web uses it, and only in Raw ingestion: a public_web record whose source host is
 * the record's own domain falls back to this row when no per-domain policy covers that host.
 * `raw-source-ingestion.ts` and the database writer (`raw_source_policy_binding_v3`, migration
 * 20261009180000_public_web_company_site_source_policy) apply the same rule.
 *
 * ":" and "_" never occur in a host name, so no host equals this key or ends with it. The
 * per-domain lookups (ToolBroker, SUSPENDED block lists) therefore never select the row.
 */
export const PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN = "public_web:company_site";

/**
 * Reserved `source_policy.domain` key for public B2B trade-association / exhibitor directories.
 *
 * Only `directory` uses it as a Tier-3 fallback (explicit site policy > closed deny-list >
 * `directory:public_b2b_listing`). `raw-source-ingestion.ts`, `directory-source-policy.ts`,
 * and PostgreSQL `raw_source_policy_binding_v3` enforce the exact same rule and deny-list.
 */
export const DIRECTORY_PUBLIC_B2B_LISTING_POLICY_DOMAIN =
  "directory:public_b2b_listing";

/**
 * Closed deny-list of domains that must never fall back to `directory:public_b2b_listing`.
 * Must stay 1:1 with `raw_source_policy_binding_v3` in PostgreSQL (98 domains).
 *
 * Owner decision 2026-12-07 & coordinator review ruling (M3/S5):
 * - Released (17): `kompass.com`, `europages.*`, `wlw.*`, `thomasnet.com`,
 *   `yellowpages.com`, `paginegialle.it`, `gelbeseiten.de`, `dunsguide.com`,
 *   `crunchbase.com`, `dnb.com`, `owler.com`.
 * - Retained + expanded (98): social networks, search engines, encyclopedias,
 *   data-broker competitors / paid finders, consumer review / job boards
 *   (including country ccTLDs), and retail / seller-side marketplaces.
 */
export const DIRECTORY_FALLBACK_BLOCKED_DOMAINS: readonly string[] = Object.freeze([
  "linkedin.com",
  "facebook.com",
  "instagram.com",
  "x.com",
  "twitter.com",
  "xing.com",
  "youtube.com",
  "tiktok.com",
  "reddit.com",
  "pinterest.com",
  "wikipedia.org",
  "google.com",
  "bing.com",
  "duckduckgo.com",
  "zoominfo.com",
  "apollo.io",
  "lusha.com",
  "rocketreach.co",
  "hunter.io",
  "prospeo.io",
  "clearbit.com",
  "pitchbook.com",
  "bloomberg.com",
  "statista.com",
  "signalhire.com",
  "contactout.com",
  "kaspr.io",
  "cognism.com",
  "seamless.ai",
  "uplead.com",
  "snov.io",
  "leadiq.com",
  "yelp.com",
  "yelp.co.uk",
  "yelp.de",
  "yelp.fr",
  "yelp.it",
  "yelp.es",
  "yelp.ca",
  "yelp.nl",
  "yelp.com.au",
  "yelp.co.jp",
  "trustpilot.com",
  "glassdoor.com",
  "glassdoor.co.uk",
  "glassdoor.de",
  "glassdoor.fr",
  "glassdoor.it",
  "glassdoor.es",
  "glassdoor.ca",
  "glassdoor.co.in",
  "glassdoor.com.au",
  "glassdoor.nl",
  "indeed.com",
  "indeed.co.uk",
  "indeed.de",
  "indeed.fr",
  "indeed.it",
  "indeed.es",
  "indeed.ca",
  "indeed.nl",
  "indeed.co.jp",
  "indeed.com.au",
  "indeed.co.in",
  "amazon.com",
  "amazon.it",
  "amazon.de",
  "amazon.co.uk",
  "amazon.fr",
  "amazon.es",
  "amazon.ca",
  "amazon.co.jp",
  "amazon.nl",
  "amazon.com.au",
  "amazon.in",
  "amazon.com.br",
  "amazon.pl",
  "amazon.se",
  "ebay.com",
  "ebay.co.uk",
  "ebay.de",
  "ebay.fr",
  "ebay.it",
  "ebay.es",
  "ebay.ca",
  "ebay.com.au",
  "ebay.nl",
  "alibaba.com",
  "1688.com",
  "made-in-china.com",
  "globalsources.com",
  "indiamart.com",
  "aliexpress.com",
  "dhgate.com",
  "tradekey.com",
  "ec21.com",
  "tradeindia.com",
  "exportersindia.com",
]);

export function isReservedSourcePolicyDomain(domain: string): boolean {
  return (
    domain === PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN ||
    domain === DIRECTORY_PUBLIC_B2B_LISTING_POLICY_DOMAIN ||
    REGISTRY_FRAME_CONTRACTS.some(contract => contract.policyDomain === domain)
  );
}

export function isDirectoryFallbackBlockedHost(host: string): boolean {
  const normalized = host
    .replace(/[A-Z]+/gu, (letters) => letters.toLowerCase())
    .replace(/^www\./u, "");
  return DIRECTORY_FALLBACK_BLOCKED_DOMAINS.some(
    (blocked) => normalized === blocked || normalized.endsWith(`.${blocked}`),
  );
}

/** Reserved fallback domain eligible when no site-specific policy covers the host. */
export function fallbackSourcePolicyDomain(
  providerKey: string,
  host: string | null,
  hostname: string,
  recordDomain: unknown,
  sourceUrl?: string | null,
): string | null {
  if (providerKey === "registry_frame") {
    const contract = REGISTRY_FRAME_CONTRACTS.find(entry => entry.sourceUrl === sourceUrl);
    return contract && host === new URL(contract.sourceUrl).hostname && hostname === host
      ? contract.policyDomain : null;
  }
  const ownDomain = typeof recordDomain === "string" ? recordDomain : null;
  // Must stay 1:1 with PostgreSQL `raw_source_policy_binding_v3`:
  // `regexp_replace(p_source_host, '^www\.', '')` (= `hostname`) must equal `p_payload->>'domain'`.
  // Arbitrary subdomains (e.g. `de.example.com` for `example.com`) must NOT bind
  // `public_web:company_site`, otherwise DB writer rejects the row with `23514 RAW_SOURCE_WRITER_POLICY_BINDING_INVALID`.
  if (
    (providerKey === "public_web" || providerKey === "model_web_search") &&
    host !== null &&
    ownDomain !== null &&
    hostname === ownDomain
  ) {
    return PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN;
  }
  if (providerKey === "directory" && !isDirectoryFallbackBlockedHost(hostname)) {
    return DIRECTORY_PUBLIC_B2B_LISTING_POLICY_DOMAIN;
  }
  return null;
}

/** Raw admission and directory preflight share the same closed discovery-purpose predicate. */
export function sourcePolicyAllowsDiscovery(value: unknown): boolean {
  return Array.isArray(value) && value.length > 0 &&
    value.every((purpose) => typeof purpose === 'string') && value.includes('discovery');
}
