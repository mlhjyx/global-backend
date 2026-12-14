import { publicSourceActive } from './public-source-policy';
import { normalizeDomain } from './identity';
import { governingPolicy, type RawSourcePolicySnapshot, type RawSourceDispositionCode } from './raw-source-ingestion';
import { sourceDomainBlocklist } from './source-policy-domain';
import { sourcePolicyAllowsDiscovery } from './source-policy-scope';

// Owner decision 2026-12-04/12-07: keep propakasia.com suspended for quality reasons;
// terms-only blocks on public associations and trade fairs are lifted (technical blocks
// such as 401/403/429/captcha/WAF stop per attempt and are recorded in page health).
const listingHostIsProhibited = sourceDomainBlocklist([
  normalizeDomain('propakasia.com')!,
]);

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
  if (!publicSourceActive(policy.reviewStatus, policy.accessMode)) return { allowed: false, reasonCode: 'SOURCE_POLICY_SUSPENDED' };
  if (policy.accessMode !== 'crawl' && !sourcePolicyAllowsDiscovery(policy.allowedPurpose)) {
    return { allowed: false, reasonCode: 'SOURCE_POLICY_PURPOSE_NOT_ALLOWED' };
  }
  return { allowed: true };
}

export function directorySourcePolicyCheck(policies: readonly RawSourcePolicySnapshot[]) {
  return (sourceUrl: string) => directorySourcePolicyDecision(sourceUrl, policies);
}
