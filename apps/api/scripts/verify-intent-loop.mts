/**
 * Read back the website-monitoring flow for a company already registered and observed
 * by the platform worker. Use the configured app_user connection and an authorized workspace.
 *
 * node --import tsx scripts/verify-intent-loop.mts <workspace-uuid> <company-domain>
 */
import { companyIdentity } from '../src/discovery/identity';
import { canonicalizeSuppressionValue } from '../src/discovery/suppression-value';
import { INTENT_CHANGE_TYPES } from '../src/intent/intent-projection.service';
import { PrismaService } from '../src/prisma/prisma.service';

const [workspaceId, inputDomain] = process.argv.slice(2);
const domain = inputDomain && canonicalizeSuppressionValue('domain', inputDomain);
if (!workspaceId || !/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/iu.test(workspaceId) || !domain) {
  throw new Error('Usage: verify-intent-loop.mts <workspace-uuid> <company-domain>');
}

const prisma = new PrismaService();
try {
  const source = await prisma.monitoredSource.findUnique({
    where: { sourceKey: `web_watch:${domain}` },
    select: { id: true },
  });
  if (!source) throw new Error('WEB_WATCH_SOURCE_MISSING');

  const [snapshots, events] = await Promise.all([
    prisma.sourceEntity.count({ where: { sourceId: source.id, entityKind: 'web_page', withdrawnAt: null } }),
    prisma.sourceEntityChange.findMany({
      where: { sourceId: source.id, changeType: { in: INTENT_CHANGE_TYPES }, expiresAt: { gt: new Date() } },
      select: { changeType: true, createdAt: true },
      orderBy: { createdAt: 'desc' }, take: 50,
    }),
  ]);
  const dedupeKey = companyIdentity({ name: domain, domain }).dedupeKey;
  const projected = await prisma.withWorkspace(workspaceId, (tx) => tx.canonicalCompany.findUnique({
    where: { workspaceId_dedupeKey: { workspaceId, dedupeKey } },
    select: { attributes: true },
  }));
  const intent = (projected?.attributes as { intent?: { events?: unknown[] } } | null)?.intent;
  const projectedEvents = Array.isArray(intent?.events) ? intent.events.length : 0;
  console.log(JSON.stringify({ snapshots, events, projectedEvents }, null, 2));
  if (!snapshots || !events.length || !projectedEvents) process.exitCode = 2;
} finally {
  await prisma.$disconnect();
}
