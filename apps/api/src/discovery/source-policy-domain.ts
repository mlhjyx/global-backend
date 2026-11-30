import type { Prisma } from '@prisma/client';
import { canonicalDomain } from './canonical-domain';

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
  if (hosts.length === 0) return new Set();
  const policies = await db.sourcePolicy.findMany({
    where: { reviewStatus: 'SUSPENDED' },
    select: { domain: true },
  });
  return new Set(matchSourcePolicyDomains(policies, hosts).map(({ domain }) => domain));
}
