import { buildToolBroker } from '../src/tools/tool-broker.factory';
/**
 * One bounded batch. A dry run neither visits a website nor writes a candidate.
 * TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx apps/api/scripts/backfill-contact-avatars.mts \
 *   --workspace UUID [--company UUID] [--contact UUID] [--max-pages 5] [--after CURSOR] [--apply]
 * Keep the same scope to resume. SIGINT/SIGTERM pauses between pages.
 */
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { checkBackfillOptions, runContactAvatarBackfill } from '../src/contact-avatar/backfill';
import { PrismaService } from '../src/prisma/prisma.service';

export function parseAvatarBackfillArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: 'string' },
      company: { type: 'string' },
      contact: { type: 'string' },
      'max-pages': { type: 'string' },
      after: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
    },
  });
  if (!values.workspace || (values['dry-run'] && values.apply)) throw Error('AVATAR_BACKFILL_SCOPE');
  const options = {
    workspaceId: values.workspace,
    companyId: values.company,
    contactId: values.contact,
    maxPages: Number(values['max-pages'] ?? 5),
    after: values.after,
    apply: values.apply === true,
  };
  checkBackfillOptions(options);
  return options;
}

async function main() {
  const options = parseAvatarBackfillArgs(process.argv.slice(2));
  const db = new PrismaService();
  const pause = new AbortController();
  const abort = () => pause.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    if ((await db.reconnect()).status !== 'ready') throw Error('AVATAR_BACKFILL_DATABASE');
    const result = await runContactAvatarBackfill(db, {
      ...options,
      signal: pause.signal,
      broker: options.apply ? buildToolBroker({ prisma: db }) : undefined,
    });
    console.log(JSON.stringify(result));
    if (result.failedPages || (!result.enabled && options.apply)) process.exitCode = 2;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    await db.$disconnect();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    console.error('Avatar backfill failed. Check arguments, workspace, app database and source permissions.');
    process.exitCode = 1;
  });
}
