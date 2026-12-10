import {
  constants, closeSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync,
  type Stats,
} from 'node:fs';
import { dirname } from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import {
  extractOperationProjectionSubjectRefs,
  isRedactedRepairDraftProjection,
  operationResultSha256,
  PII_MODEL_TASK_IDS,
  PII_OPERATION_PROJECTION_SCHEMAS,
  sealOperationProjection,
} from '../src/compliance/operation-result-pii.js';
import { decryptPii, encryptPii } from '../src/compliance/pii-crypto.js';
import { parseGenericOperationProjection } from '../src/tools/generic-operation-projection.js';
import { DISCOVERY_V3_REPAIR_DRAFT_SCHEMA } from '../src/durable-results/discovery-v3-operation-contract.js';
import { lockWorkspaceSuppressionPolicy } from '../src/discovery/suppression-policy-lock.js';
import { scrubBoundContactOperationResults } from '../src/compliance/operation-result-erasure.js';
import { PrismaService } from '../src/prisma/prisma.service.js';

const backupPurpose = 'DiscoveryV3Operation.backfillBackup';
const journalFileErrors = new Set(['EEXIST', 'ENOENT', 'EACCES', 'EPERM', 'ENOSPC', 'EROFS', 'ELOOP', 'ENOTDIR', 'EISDIR', 'EIO']);
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;
const [mode, workspaceId, journalPath] = process.argv.slice(2);
if (!['--dry-run', '--apply', '--rollback', '--erase-contact'].includes(mode ?? '') ||
  !workspaceId || !uuid.test(workspaceId) ||
  (mode !== '--dry-run' && !journalPath) ||
  (mode === '--erase-contact'
    ? !uuid.test(journalPath ?? '') || !process.env.APP_DATABASE_URL
    : !process.env.DATABASE_URL)) {
  console.error('usage: backfill-operation-result-pii.mts --dry-run|--apply|--rollback <workspace-uuid> [encrypted-journal-file], or --erase-contact <workspace-uuid> <contact-uuid>');
  process.exit(2);
}

const database = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
const candidate = Prisma.sql`
  workspace_id = ${workspaceId}::uuid AND status = 'SUCCEEDED'
  AND result#>>'{data,piiEncoding}' IS DISTINCT FROM 'enc:v2'
  AND result#>>'{data,result,data,data,replayPolicy}' IS DISTINCT FROM 'digest_only_no_pii'
  AND (
    result->>'schema' = ANY(${[...PII_OPERATION_PROJECTION_SCHEMAS]}::text[])
    OR (result->>'schema' = ${DISCOVERY_V3_REPAIR_DRAFT_SCHEMA}
        AND action = ANY(${[...PII_MODEL_TASK_IDS]}::text[]))
  )`;
const cacheCandidate = Prisma.sql`workspace_id = ${workspaceId}::uuid
  AND task_id = ANY(${[...PII_MODEL_TASK_IDS]}::text[])`;

type Row = { id: string; result: unknown; resultSha256: string };
type JournalEntry = Row & { sealedDigest: string };
type Journal = { workspaceId: string; operations: JournalEntry[] } &
  ({ version: 1 } | { version: 2; transactionId: string });

class BackfillError extends Error {
  constructor(code: string) {
    super(`OPERATION_PII_BACKFILL_${code}`);
  }
}

function filesystemCode(error: unknown): string | undefined {
  return error instanceof Error && typeof (error as NodeJS.ErrnoException).code === 'string'
    ? (error as NodeJS.ErrnoException).code : undefined;
}

function syncJournalDirectory(path: string): void {
  const fd = openSync(dirname(path), constants.O_RDONLY | constants.O_DIRECTORY);
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function readJournal(path: string): Journal {
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  let ciphertext: string;
  try {
    const stat = fstatSync(fd);
    if (!stat.isFile() || (stat.mode & 0o777) !== 0o600 || stat.uid !== process.getuid?.()) {
      throw new BackfillError('JOURNAL_PERMISSIONS');
    }
    ciphertext = readFileSync(fd, 'utf8');
  } finally {
    closeSync(fd);
  }
  let journal: Journal;
  try {
    journal = JSON.parse(decryptPii(ciphertext, {
      workspaceId: workspaceId!, purpose: backupPurpose, allowLegacyPlaintext: false,
    })) as Journal;
  } catch {
    throw new BackfillError('JOURNAL_INTEGRITY');
  }
  if (!journal || ![1, 2].includes(journal.version) || journal.workspaceId !== workspaceId ||
      !Array.isArray(journal.operations) ||
      (journal.version === 2 && !/^[0-9]{1,20}$/u.test(journal.transactionId))) {
    throw new BackfillError('JOURNAL_SCOPE_MISMATCH');
  }
  return journal;
}

async function existingJournalStatus(tx: Prisma.TransactionClient, path: string): Promise<void> {
  let journal: Journal;
  try {
    journal = readJournal(path);
  } catch (error) {
    if (filesystemCode(error) === 'ENOENT') return;
    throw error;
  }
  if (journal.version === 1) throw new BackfillError('JOURNAL_EXISTS');
  let state: string | null | undefined;
  try {
    const [transaction] = await tx.$queryRaw<Array<{ state: string | null }>>`
      SELECT pg_catalog.pg_xact_status(${journal.transactionId}::xid8) AS state`;
    state = transaction?.state;
  } catch {
    throw new BackfillError('JOURNAL_COMMIT_UNKNOWN');
  }
  if (state === 'committed') throw new BackfillError('JOURNAL_COMMITTED');
  if (state === 'aborted') throw new BackfillError('JOURNAL_ABORTED');
  throw new BackfillError('JOURNAL_COMMIT_UNKNOWN');
}

function unlinkCreatedJournal(path: string, created: Stats): void {
  const current = lstatSync(path);
  if (!current.isFile() || current.ino !== created.ino || current.dev !== created.dev) {
    throw new BackfillError('JOURNAL_CLEANUP_REQUIRED');
  }
  unlinkSync(path);
  syncJournalDirectory(path);
}

async function compareAndReplace(
  tx: Prisma.TransactionClient, id: string, expectedDigest: string, result: unknown,
): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.discovery_v3_operation_pii_rewrite_id', ${id}, true)`;
  const changed = await tx.$executeRaw`
    UPDATE public.discovery_v3_operation SET result = ${JSON.stringify(result)}::jsonb
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid AND result->>'digest' = ${expectedDigest}`;
  if (changed !== 1) throw new BackfillError('RESULT_CHANGED');
  await tx.$executeRaw`SELECT set_config('app.discovery_v3_operation_pii_rewrite_id', '', true)`;
}

async function main() {
  if (mode === '--erase-contact') {
    const app = new PrismaService();
    try {
      return await app.withWorkspace(workspaceId!, (tx) =>
        scrubBoundContactOperationResults(tx, workspaceId!, journalPath!),
      { maxWait: 10_000, timeout: 30_000 });
    } finally {
      await app.$disconnect();
    }
  }
  const principal = await database.$queryRaw<Array<{ owner: boolean }>>`
    SELECT current_user = 'global' AND session_user = 'global' AS owner`;
  if (!principal[0]?.owner) throw new BackfillError('OWNER_REQUIRED');
  if (mode === '--dry-run') {
    const operations = await database.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::integer AS count FROM public.discovery_v3_operation WHERE ${candidate}
        AND (result->>'schema' <> ${DISCOVERY_V3_REPAIR_DRAFT_SCHEMA}
             OR (result#>>'{data,draftJson}')::jsonb->'redacted' IS DISTINCT FROM 'true'::jsonb)`;
    const cache = await database.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::integer AS count FROM public.llm_extraction_cache WHERE ${cacheCandidate}`;
    return { operations: operations[0]!.count, cacheRows: cache[0]!.count };
  }

  const path = journalPath!;
  let createdJournal: Stats | undefined;
  let readyToCommit = false;
  try {
    return await database.$transaction(async (tx) => {
      await lockWorkspaceSuppressionPolicy(tx, workspaceId!);
      if (mode === '--rollback') {
        const journal = readJournal(path);
        const entries = journal.operations.map((entry) => {
          const projection = parseGenericOperationProjection(entry.result);
          if (operationResultSha256(projection) !== entry.resultSha256) {
            throw new BackfillError('JOURNAL_INTEGRITY');
          }
          return { entry, projection };
        });
        const states = await tx.$queryRaw<Array<{ id: string; digest: string }>>`
          SELECT id, result->>'digest' AS digest FROM public.discovery_v3_operation
          WHERE workspace_id = ${workspaceId}::uuid AND id = ANY(${entries.map(({ entry }) => entry.id)}::uuid[])
          ORDER BY id FOR UPDATE`;
        const digests = new Map(states.map(({ id, digest }) => [id, digest]));
        if (entries.every(({ entry, projection }) => digests.get(entry.id) === projection.digest)) {
          return { operations: 0, cacheRows: 0 };
        }
        if (!entries.every(({ entry }) => digests.get(entry.id) === entry.sealedDigest)) {
          throw new BackfillError('RESULT_CHANGED');
        }
        for (const { entry, projection } of entries) {
          await compareAndReplace(tx, entry.id, entry.sealedDigest, projection);
          await tx.discoveryV3OperationPiiRef.deleteMany({ where: { workspaceId, operationId: entry.id } });
        }
        readyToCommit = true;
        return { operations: entries.length, cacheRows: 0 };
      }

      await existingJournalStatus(tx, path);
      const rows = await tx.$queryRaw<Row[]>`
        SELECT id, result, result_sha256 AS "resultSha256"
        FROM public.discovery_v3_operation WHERE ${candidate}
        ORDER BY id FOR UPDATE`;
      const rewrites = rows.flatMap((row) => {
        const projection = parseGenericOperationProjection(row.result);
        if (isRedactedRepairDraftProjection(projection)) return [];
        if (operationResultSha256(projection) !== row.resultSha256) {
          throw new BackfillError('RECEIPT_INTEGRITY');
        }
        const sealed = sealOperationProjection(projection, workspaceId!);
        return [{ row, projection, sealed }];
      });
      const [transaction] = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT pg_catalog.pg_current_xact_id()::text AS id`;
      const journal: Journal = {
        version: 2, workspaceId: workspaceId!, transactionId: transaction!.id,
        operations: rewrites.map(({ row, sealed }) => ({ ...row, sealedDigest: sealed.digest })),
      };
      const ciphertext = encryptPii(JSON.stringify(journal), {
        workspaceId: workspaceId!, purpose: backupPurpose, deterministic: false,
      });
      const fd = openSync(path, 'wx', 0o600);
      try {
        createdJournal = fstatSync(fd);
        writeFileSync(fd, ciphertext, 'utf8');
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      syncJournalDirectory(path);
      for (const { row, projection, sealed } of rewrites) {
        await compareAndReplace(tx, row.id, projection.digest, sealed);
        const refs = extractOperationProjectionSubjectRefs(projection, workspaceId!);
        if (refs.length) {
          await tx.discoveryV3OperationPiiRef.createMany({
            data: refs.map((ref) => ({ ...ref, workspaceId: workspaceId!, operationId: row.id })),
            skipDuplicates: true,
          });
        }
      }
      const cacheRows = await tx.$executeRaw`DELETE FROM public.llm_extraction_cache WHERE ${cacheCandidate}`;
      readyToCommit = true;
      return { operations: rewrites.length, cacheRows };
    }, { maxWait: 10_000, timeout: 120_000 });
  } catch (error) {
    // Once the callback handed control to Prisma, COMMIT can succeed even
    // if the client never receives the reply. The journal is the recovery copy.
    if (readyToCommit) throw new BackfillError('COMMIT_UNKNOWN');
    if (!createdJournal) throw error;
    try {
      unlinkCreatedJournal(path, createdJournal);
    } catch {
      throw new BackfillError('JOURNAL_CLEANUP_REQUIRED');
    }
    if (error instanceof BackfillError || journalFileErrors.has(filesystemCode(error) ?? '')) throw error;
    throw new BackfillError('ROLLED_BACK');
  }
}

try {
  console.log(JSON.stringify(await main()));
} catch (error) {
  // SQL/connection diagnostics can contain sensitive values. Emit only codes.
  const code = filesystemCode(error);
  if (error instanceof BackfillError) console.error(error.message);
  else if (code && journalFileErrors.has(code)) {
    console.error(`OPERATION_PII_BACKFILL_JOURNAL_${code}`);
  } else console.error('OPERATION_PII_BACKFILL_FAILED');
  process.exitCode = 1;
} finally {
  await database.$disconnect();
}
