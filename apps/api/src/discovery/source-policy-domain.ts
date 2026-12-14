import { enforceSourceSuspensions } from './public-source-policy';
import type { Prisma } from '@prisma/client';
import { canonicalDomain } from './canonical-domain';

/** Match only at DNS label boundaries, from the host through its parent domains. */
export function sourcePolicyDomainSuffixes(domain?: string | null): string[] {
  const host = canonicalDomain(domain);
  if (!host) return [];
  const labels = host.split('.');
  return labels.slice(0, -1).map((_, i) => labels.slice(i).join('.'));
}

export function sourceDomainBlocklist(domains: readonly string[] = []) {
  const blocked = new Set(domains.map(canonicalDomain));
  return (domain?: string | null): boolean =>
    enforceSourceSuspensions() && sourcePolicyDomainSuffixes(domain).some((suffix) => blocked.has(suffix));
}

/** Match legacy policy spellings without changing the stored policy identities. */
export function matchSourcePolicyDomains<T extends { domain: string }>(
  policies: readonly T[],
  hosts: readonly string[],
): Array<{ domain: string; policy: T }> {
  const domains = new Set(hosts.map((host) => canonicalDomain(host)));
  return policies.flatMap((policy) => {
    const domain = canonicalDomain(policy.domain);
    return domain && domains.has(domain) ? [{ domain, policy }] : [];
  });
}

export async function loadSuspendedSourceDomains(
  db: Pick<Prisma.TransactionClient, 'sourcePolicy'>,
  hosts: readonly string[],
): Promise<Set<string>> {
  if (!enforceSourceSuspensions() || hosts.length === 0) return new Set();
  const policies = await db.sourcePolicy.findMany({
    where: { reviewStatus: 'SUSPENDED' },
    select: { domain: true },
  });
  return new Set(matchSourcePolicyDomains(policies, hosts).map(({ domain }) => domain));
}
