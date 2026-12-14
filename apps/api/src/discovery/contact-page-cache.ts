import { publicSourceActive } from './public-source-policy';
import type { Prisma } from '@prisma/client';
import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import {
  collectVerifiedWebOrigins,
  type CompanyWebOriginsAttribute,
} from './web-origin';
import { isDirectoryFallbackBlockedHost } from './source-policy-scope';
import { governingPolicy } from './raw-source-ingestion';
import { directorySourcePolicyDecision } from './directory-source-policy';
import {
  companyHasMaterializedDirectoryCardDetail,
  directoryLegacyMailboxEnabled,
} from './directory-mailbox-evidence';

const DIRECTORY_CONTACT_CACHE_SOURCE_TYPES = new Set([
  'association',
  'trade_fair',
  'manufacturer_directory',
  'directory_listing',
  'directory',
  'company_registry',
]);

export async function listContactEvidencePages(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  domain: string,
  webOrigins?: CompanyWebOriginsAttribute | null,
) {
  const host = domain.toLowerCase().replace(/^www\./u, '');
  if (!/^[a-z0-9.-]+$/u.test(host)) return { companyPages: [], directoryPages: [] };
  const verifiedOrigins = collectVerifiedWebOrigins(webOrigins);
  const urlPrefixes = [
    ...new Set([
      `https://${host}/`,
      `https://www.${host}/`,
      ...verifiedOrigins.map((origin) => `${origin}/`),
    ]),
  ];
  // Read URL metadata only. Page contents are reopened via the broker under the current source policy.
  const cached = await tx.$queryRaw<{url: string}[]>`
    SELECT url FROM url_content_cache
    WHERE workspace_id = ${workspaceId}::uuid AND expires_at > statement_timestamp()
      AND EXISTS (
        SELECT 1 FROM unnest(${urlPrefixes}::text[]) AS p(prefix)
        WHERE starts_with(url, p.prefix)
      )
    GROUP BY url ORDER BY max(fetched_at) DESC, url LIMIT 16`;
  const companyPages = cached
    .map(row => row.url)
    .filter(url => isCompanyWebsitePageUrl(url, host, verifiedOrigins.length ? verifiedOrigins : undefined));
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
  if (!linked.length) return { companyPages, directoryPages: [] };
  const policies = await tx.sourcePolicy.findMany({
    select: {
      id: true,
      domain: true,
      sourceType: true,
      accessMode: true,
      retentionDays: true,
      reviewStatus: true,
      allowedPurpose: true,
      allowedPaths: true,
      disallowedPaths: true,
      updatedAt: true,
    },
  });
  const directoryPages: string[] = [];
  for (const { url } of linked) {
    let page: URL;
    try { page = new URL(url); } catch { continue; }
    const pageHost = page.hostname.toLowerCase();
    const pageHostname = pageHost.replace(/^www\./u, '');
    if (page.protocol !== 'https:' || page.username || page.password || page.port || page.search || page.hash ||
        isDirectoryFallbackBlockedHost(pageHostname)) continue;
    if (!directorySourcePolicyDecision(url, policies).allowed) continue;
    const policy = governingPolicy({ host: pageHost, hostname: pageHostname }, 'directory', undefined, policies) as
      (typeof policies)[number] | undefined;
    if (!policy || !DIRECTORY_CONTACT_CACHE_SOURCE_TYPES.has(policy.sourceType) ||
        !publicSourceActive(policy.reviewStatus, policy.accessMode) ||
        (policy.accessMode !== 'crawl' && (!Array.isArray(policy.allowedPurpose) || !policy.allowedPurpose.includes('enrichment')))) continue;
    const matchesPath = (prefix: unknown) => typeof prefix === 'string' && prefix.startsWith('/') &&
      (page.pathname === prefix || page.pathname.startsWith(prefix.endsWith('/') ? prefix : `${prefix}/`));
    if ((policy.allowedPaths !== null && (!Array.isArray(policy.allowedPaths) || !policy.allowedPaths.some(matchesPath))) ||
        (policy.disallowedPaths !== null && (!Array.isArray(policy.disallowedPaths) || policy.disallowedPaths.some(matchesPath)))) continue;
    directoryPages.push(url);
  }
  return { companyPages, directoryPages };
}
