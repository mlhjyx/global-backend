import { closeSync, constants, existsSync, fstatSync, openSync, readFileSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { Logger } from '@nestjs/common';
import { PrismaService } from '../src/prisma/prisma.service';
import { emptyRescreenCounts, isUuid, rescreenDeliveries, type RescreenScope } from '../src/sanctions/sanctions-rescreen-deliveries';
import { SanctionsScreeningService } from '../src/sanctions/sanctions-screening.service';

const USAGE = 'Usage: node --import tsx scripts/rescreen-delivered-buyers.mts (--dry-run|--execute) --batch=<uuid> --manifest=<absolute-path>';
const MAX_DELIVERIES = 200;

function parseManifest(path: string): RescreenScope[] {
  const resolved = realpathSync(path);
  for (let parent = dirname(resolved); ; parent = dirname(parent)) {
    if (existsSync(join(parent, '.git'))) throw new Error('INVALID_MANIFEST');
    if (parent === dirname(parent)) break;
  }
  const fd = openSync(resolved, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let raw: unknown;
  try {
    const file = fstatSync(fd);
    if (!file.isFile() || file.uid !== process.getuid?.() || (file.mode & 0o777) !== 0o600) {
      throw new Error('INVALID_MANIFEST');
    }
    raw = JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
  if (!Array.isArray(raw) || !raw.length || raw.length > MAX_DELIVERIES) throw new Error('INVALID_MANIFEST');
  const workspaces = new Set<string>();
  const events = new Set<string>();
  for (const scope of raw) {
    if (!isUuid(scope?.workspaceId) || workspaces.has(scope.workspaceId) ||
        !Array.isArray(scope.deliveryEventIds) || !scope.deliveryEventIds.length) {
      throw new Error('INVALID_MANIFEST');
    }
    workspaces.add(scope.workspaceId);
    for (const id of scope.deliveryEventIds) {
      if (!isUuid(id) || events.has(id) || events.size === MAX_DELIVERIES) throw new Error('INVALID_MANIFEST');
      events.add(id);
    }
  }
  return raw;
}

async function main(): Promise<number> {
  const args = process.argv.slice(2);
  if (args.length === 1 && args[0] === '--help') {
    console.log(USAGE);
    return 0;
  }
  const mode = args.find((arg) => arg === '--dry-run' || arg === '--execute');
  const batchId = args.find((arg) => arg.startsWith('--batch='))?.slice('--batch='.length);
  const path = args.find((arg) => arg.startsWith('--manifest='))?.slice('--manifest='.length);
  if (args.length !== 3 || !mode || !isUuid(batchId) || !path || !isAbsolute(path) || !process.env.APP_DATABASE_URL) {
    console.error(USAGE);
    return 2;
  }

  let scopes: RescreenScope[];
  try {
    scopes = parseManifest(path);
  } catch {
    console.error('INVALID_MANIFEST');
    return 2;
  }
  Logger.overrideLogger(false);
  const prisma = new PrismaService();
  try {
    if ((await prisma.reconnect()).status !== 'ready') throw new Error('DB_NOT_READY');
    const screening = new SanctionsScreeningService(prisma);
    await screening.rebuildIndex();
    const totals = emptyRescreenCounts();
    let completedWorkspaces = 0;
    for (const scope of scopes) {
      try {
        const result = await prisma.withWorkspace(scope.workspaceId,
          (tx) => rescreenDeliveries(tx, screening, scope, batchId, mode === '--execute'),
          { timeout: 30_000 });
        for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += result[key];
        completedWorkspaces++;
      } catch {
        console.log(JSON.stringify({ mode, completedWorkspaces, ...totals }));
        console.error('RESCREEN_WORKSPACE_FAILED');
        return 1;
      }
    }
    console.log(JSON.stringify({ mode, completedWorkspaces, ...totals }));
    return totals.ineligibleDeliveries || totals.inconclusive ? 1 : 0;
  } catch {
    console.error('RESCREEN_UNAVAILABLE');
    return 1;
  } finally {
    await prisma.onModuleDestroy();
  }
}

process.exitCode = await main();
