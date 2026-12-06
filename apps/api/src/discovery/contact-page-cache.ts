import type { Prisma } from '@prisma/client';
import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import { isDirectoryFallbackBlockedHost } from './source-policy-scope';
import {
  companyHasMaterializedDirectoryCardDetail,
  directoryLegacyMailboxEnabled,
} from './directory-mailbox-evidence';

export async function listContactEvidencePages(tx: Prisma.TransactionClient, workspaceId: string, companyId: string, domain: string) {
  const host = domain.toLowerCase().replace(/^www\./u, '');
  if (!/^[a-z0-9.-]+$/u.test(host)) return { companyPages: [], directoryPages: [] };
  // Read URL metadata only. Page contents are reopened via the broker under the current source policy.
  const cached = await tx.$queryRaw<{url: string}[]>`
    SELECT url FROM url_content_cache
    WHERE workspace_id = ${workspaceId}::uuid AND expires_at > statement_timestamp()
      AND (starts_with(url, ${'https://' + host + '/'}) OR starts_with(url, ${'https://www.' + host + '/'}))
    GROUP BY url ORDER BY max(fetched_at) DESC, url LIMIT 16`;
  const companyPages = cached.map(row => row.url).filter(url => isCompanyWebsitePageUrl(url, host));
  if (!directoryLegacyMailboxEnabled()) return { companyPages, directoryPages: [] };
  const directoryProvider = await tx.dataProvider.findUnique({ where: { key: 'directory' }, select: { status: true } });
  if (directoryProvider?.status !== 'ENABLED') return { companyPages, directoryPages: [] };
  if (await companyHasMaterializedDirectoryCardDetail(tx, workspaceId, companyId)) {
    return { companyPages, directoryPages: [] };
  }
  const linked = await tx.$queryRaw<{url: string}[]>`
    SELECT DISTINCT cache.url FROM identity_link i
    JOIN raw_source_record r ON r.workspace_id = i.workspace_id AND r.id = i.raw_record_id
    JOIN url_content_cache cache ON cache.workspace_id = i.workspace_id AND cache.url = r.source_url
    WHERE i.workspace_id = ${workspaceId}::uuid AND i.canonical_type = 'company' AND i.canonical_id = ${companyId}::uuid
      AND r.provider_key = 'directory' AND r.ingest_status = 'ACCEPTED'
      AND r.expired_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > statement_timestamp())
      AND cache.expires_at > statement_timestamp()
    ORDER BY cache.url LIMIT 8`;
  const directoryPages: string[] = [];
  for (const { url } of linked) {
    let page: URL;
    try { page = new URL(url); } catch { continue; }
    if (page.protocol !== 'https:' || page.username || page.password || page.port || page.search || page.hash ||
        isDirectoryFallbackBlockedHost(page.hostname)) continue;
    const hosts = [...new Set([page.hostname, page.hostname.replace(/^www\./u, '')])];
    const policies = await tx.sourcePolicy.findMany({ where: { domain: { in: hosts } } });
    const policy = policies.find(row => row.domain === page.hostname) ?? policies[0];
    if (!policy || !['association', 'trade_fair', 'manufacturer_directory', 'directory_listing'].includes(policy.sourceType) ||
        !policy.personalData || policy.reviewStatus !== 'APPROVED' || policy.termsStatus !== 'REVIEWED_OK' ||
        policy.robotsStatus !== 'ALLOWS' || !Array.isArray(policy.allowedPurpose) || !policy.allowedPurpose.includes('enrichment')) continue;
    const matchesPath = (prefix: unknown) => typeof prefix === 'string' && prefix.startsWith('/') &&
      (page.pathname === prefix || page.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
    if ((policy.allowedPaths !== null && (!Array.isArray(policy.allowedPaths) || !policy.allowedPaths.some(matchesPath))) ||
        (policy.disallowedPaths !== null && (!Array.isArray(policy.disallowedPaths) || policy.disallowedPaths.some(matchesPath)))) continue;
    directoryPages.push(url);
  }
  return { companyPages, directoryPages };
}
