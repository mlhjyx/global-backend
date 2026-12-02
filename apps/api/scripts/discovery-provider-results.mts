import { canonicalDomain } from '../src/discovery/canonical-domain';
import { readDiscoveryProviderResults } from '../src/discovery/discovery-provider-result-diagnostics';
import { PrismaService } from '../src/prisma/prisma.service';

const [workspaceId, runId, inputDomain, extra] = process.argv.slice(2);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const domain = canonicalDomain(inputDomain);
if (!workspaceId || !runId || !uuid.test(workspaceId) || !uuid.test(runId) || !domain || extra !== undefined) {
  throw new Error('Usage: tsx scripts/discovery-provider-results.mts <workspace UUID> <run UUID> <company domain>');
}

const prisma = new PrismaService();
try {
  if ((await prisma.reconnect()).status !== 'ready') throw new Error('APP_DATABASE_NOT_READY');
  const scopedWorkspaceId = workspaceId.toLowerCase();
  const result = await prisma.withWorkspace(scopedWorkspaceId, async (tx) => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    return readDiscoveryProviderResults(tx, scopedWorkspaceId, runId, domain);
  }, { isolationLevel: 'RepeatableRead' });
  process.stdout.write(`${JSON.stringify(result, null, 2)}\n`);
} finally {
  await prisma.onModuleDestroy();
}
