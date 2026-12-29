import { buildToolBroker } from '../src/tools/tool-broker.factory';
/**
 * Bounded historical LinkedIn avatar backfill via Exa /contents.
 * Dry-run by default: neither calls Exa nor writes candidates.
 *
 * TSX_TSCONFIG_PATH=apps/api/tsconfig.json node --import tsx apps/api/scripts/backfill-linkedin-avatars.mts \
 *   --workspace UUID [--company UUID] [--contact UUID] [--max-contacts 20] [--batch-size 20] \
 *   [--after TOKEN] [--max-cost-usd 2.50] [--apply] [--process]
 */
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import {
  checkLinkedinBackfillOptions,
  runLinkedinAvatarBackfill,
} from '../src/contact-avatar/backfill-linkedin';
import { PrismaService } from '../src/prisma/prisma.service';

export function parseLinkedinAvatarBackfillArgs(args: string[]) {
  const { values } = parseArgs({
    args,
    strict: true,
    allowPositionals: false,
    options: {
      workspace: { type: 'string' },
      company: { type: 'string' },
      contact: { type: 'string' },
      'max-contacts': { type: 'string' },
      'batch-size': { type: 'string' },
      'max-cost-usd': { type: 'string' },
      after: { type: 'string' },
      'dry-run': { type: 'boolean' },
      apply: { type: 'boolean' },
      process: { type: 'boolean' },
    },
  });
  if (!values.workspace || (values['dry-run'] && values.apply)) {
    throw Error('AVATAR_LINKEDIN_BACKFILL_SCOPE');
  }
  const options = {
    workspaceId: values.workspace,
    companyId: values.company,
    contactId: values.contact,
    maxContacts: Number(values['max-contacts'] ?? 20),
    batchSize: Number(values['batch-size'] ?? 20),
    maxCostUsd: Number(values['max-cost-usd'] ?? 2.50),
    after: values.after,
    apply: values.apply === true,
    process: values.process === true,
  };
  checkLinkedinBackfillOptions(options);
  return options;
}

async function main() {
  const options = parseLinkedinAvatarBackfillArgs(process.argv.slice(2));
  const db = new PrismaService();
  const pause = new AbortController();
  const abort = () => pause.abort();
  process.on('SIGINT', abort);
  process.on('SIGTERM', abort);
  try {
    if ((await db.reconnect()).status !== 'ready') throw Error('AVATAR_BACKFILL_DATABASE');
    const result = await runLinkedinAvatarBackfill(db, {
      ...options,
      signal: pause.signal,
      broker: options.apply && options.process ? buildToolBroker({ prisma: db }) : undefined,
    });
    console.log(JSON.stringify(result));
    if (result.paused || (!result.enabled && options.apply)) process.exitCode = 2;
  } finally {
    process.off('SIGINT', abort);
    process.off('SIGTERM', abort);
    await db.$disconnect();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch(() => {
    console.error(
      'LinkedIn avatar backfill failed. Check arguments, workspace, app database, Exa key and grants.',
    );
    process.exitCode = 1;
  });
}
