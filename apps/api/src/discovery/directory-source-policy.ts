import { REJECTED_ASSOCIATION_DIRECTORY_CANDIDATES } from './association-directory-catalog';
import { TRADE_FAIRS } from './trade-fairs';
import { normalizeDomain } from './identity';
import { governingPolicy, type RawSourcePolicySnapshot, type RawSourceDispositionCode } from './raw-source-ingestion';
import { sourceDomainBlocklist } from './source-policy-domain';
import { sourcePolicyAllowsDiscovery } from './source-policy-scope';

// Search results and pagination can rediscover a listing excluded from the seed catalog.
const listingHostIsProhibited = sourceDomainBlocklist([
  'propakasia.com',
  ...REJECTED_ASSOCIATION_DIRECTORY_CANDIDATES.filter(entry => entry.reasonCode === 'TOS_NON_COMMERCIAL_ONLY' || entry.reasonCode === 'TOS_PROHIBITS_SCRAPING').map(entry => entry.url),
  ...TRADE_FAIRS.filter(fair => fair.discoveryReview.status === 'rejected').map(fair => fair.exhibitorUrl),
].map(url => normalizeDomain(url)!));

/** Read-only raw admission before directory crawling; never grants a source exception. */
export function directorySourcePolicyDecision(
  sourceUrl: string,
  policies: readonly RawSourcePolicySnapshot[],
): Readonly<{ allowed: boolean; reasonCode?: RawSourceDispositionCode }> {
  let url: URL;
  try {
    url = new URL(sourceUrl);
  } catch {
    return { allowed: false, reasonCode: 'INVALID_PROVENANCE' };
  }
  if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password || url.port) {
    return { allowed: false, reasonCode: 'INVALID_PROVENANCE' };
  }
  const host = url.hostname.replace(/^www\./u, '');
  if (listingHostIsProhibited(host)) {
    return { allowed: false, reasonCode: 'SOURCE_POLICY_PURPOSE_NOT_ALLOWED' };
  }
  const policy = governingPolicy({ host, hostname: host }, 'directory', undefined, policies);
  if (!policy) return { allowed: false, reasonCode: 'SOURCE_POLICY_MISSING' };
  if (policy.reviewStatus !== 'APPROVED') return { allowed: false, reasonCode: 'SOURCE_POLICY_SUSPENDED' };
  if (!sourcePolicyAllowsDiscovery(policy.allowedPurpose)) {
    return { allowed: false, reasonCode: 'SOURCE_POLICY_PURPOSE_NOT_ALLOWED' };
  }
  return { allowed: true };
}

export function directorySourcePolicyCheck(policies: readonly RawSourcePolicySnapshot[]) {
  return (sourceUrl: string) => directorySourcePolicyDecision(sourceUrl, policies);
}
