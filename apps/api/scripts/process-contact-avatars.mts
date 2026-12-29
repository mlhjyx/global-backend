import { buildToolBroker } from '../src/tools/tool-broker.factory';
/**
 * Default: counts only, no website requests. Explicit modes never cascade.
 * TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx apps/api/scripts/process-contact-avatars.mts \
 *   --workspace UUID [--limit 1..100] [--refresh | --cleanup] [--apply]
 */
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { PrismaService } from '../src/prisma/prisma.service';
import { avatarEnabled } from '../src/contact-avatar/policy';
import { processNextRefresh, refreshEnabled } from '../src/contact-avatar/refresh';
import { cleanupAvatars, processNext } from '../src/contact-avatar/worker';

export function parseProcessArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: 'string' },
      limit: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      cleanup: { type: 'boolean' },
      refresh: { type: 'boolean' },
    },
  });
  const limit = values.limit ?? '5';
  if (
    !values.workspace ||
    !/^[\da-f]{8}(?:-[\da-f]{4}){3}-[\da-f]{12}$/iu.test(values.workspace) ||
    !/^(?:[1-9]\d?|100)$/u.test(limit) ||
    (values.cleanup && values.refresh) ||
    (values.apply && values['dry-run'])
  ) {
    throw Error('AVATAR_PROCESS_INVALID_OPTIONS');
  }
  return {
    workspaceId: values.workspace,
    limit: Number(limit),
    apply: values.apply === true,
    mode: values.refresh ? ('refresh' as const) : values.cleanup ? ('cleanup' as const) : ('images' as const),
  };
}

export async function processBatch(
  db: PrismaService,
  options: ReturnType<typeof parseProcessArgs>,
  signal: AbortSignal,
) {
  const { workspaceId, limit, mode, apply } = options;
  const counts: Record<string, number> = {};
  const enabled = mode === 'refresh' ? refreshEnabled(workspaceId) : avatarEnabled(workspaceId);
  // A disabled display feature is not a cleanup instruction.
  if (!apply) {
    const now = new Date();
    return db.withWorkspace(workspaceId, async (tx) => ({
      mode,
      enabled,
      dryRun: true,
      queuedImages: await tx.contactAvatar.count({
        where: { workspaceId, status: 'QUEUED', expiresAt: { gt: now } },
      }),
      dueRefresh: await tx.contactAvatarRefresh.count({
        where: { workspaceId, completedAt: null, retryAt: { lte: now } },
      }),
      expired: await tx.contactAvatar.count({ where: { workspaceId, expiresAt: { lte: now } } }),
    }));
  }
  if (!enabled && mode !== 'cleanup') throw Error('AVATAR_PROCESS_DISABLED');
  if (mode === 'cleanup') {
    if (!signal.aborted) counts.removed = await cleanupAvatars(db, workspaceId, limit);
  } else {
    const broker = buildToolBroker({ prisma: db });
    for (let i = 0; i < limit && !signal.aborted; i++) {
      const status =
        mode === 'refresh'
          ? await processNextRefresh(db, workspaceId, { signal, broker })
          : await processNext(db, workspaceId, undefined, broker, signal);
      if (status === 'IDLE') break;
      counts[status] = (counts[status] ?? 0) + 1;
      if (status === 'DISABLED' || status === 'PAUSED') break;
    }
  }
  return { mode, enabled, dryRun: false, paused: signal.aborted, counts };
}

async function main() {
  const options = parseProcessArgs(process.argv.slice(2));
  const db = new PrismaService();
  const pause = new AbortController();
  const abort = () => pause.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    if ((await db.reconnect()).status !== 'ready') throw Error('AVATAR_PROCESS_DATABASE');
    const result = await processBatch(db, options, pause.signal);
    console.log(JSON.stringify(result));
    if ('counts' in result && (result.counts.FAILED || result.counts.RETRY || result.counts.STALE))
      process.exitCode = 2;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    await db.$disconnect();
  }
}
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    console.error('Avatar processing failed. Check arguments, feature flags and scoped database access.');
    process.exitCode = 1;
  });
}
