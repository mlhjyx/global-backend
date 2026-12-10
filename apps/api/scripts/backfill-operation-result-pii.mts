import { openSync, closeSync, fsyncSync, readFileSync, writeFileSync } from 'node:fs';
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
type Journal = { version: 1; workspaceId: string; operations: JournalEntry[] };

async function compareAndReplace(
  tx: Prisma.TransactionClient, id: string, expectedDigest: string, result: unknown,
): Promise<void> {
  await tx.$executeRaw`SELECT set_config('app.discovery_v3_operation_pii_rewrite_id', ${id}, true)`;
  const changed = await tx.$executeRaw`
    UPDATE public.discovery_v3_operation SET result = ${JSON.stringify(result)}::jsonb
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${id}::uuid AND result->>'digest' = ${expectedDigest}`;
  if (changed !== 1) throw new Error('OPERATION_PII_BACKFILL_RESULT_CHANGED');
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
  if (!principal[0]?.owner) throw new Error('OPERATION_PII_BACKFILL_OWNER_REQUIRED');
  if (mode === '--dry-run') {
    const operations = await database.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::integer AS count FROM public.discovery_v3_operation WHERE ${candidate}
        AND (result->>'schema' <> ${DISCOVERY_V3_REPAIR_DRAFT_SCHEMA}
             OR (result#>>'{data,draftJson}')::jsonb->'redacted' IS DISTINCT FROM 'true'::jsonb)`;
    const cache = await database.$queryRaw<Array<{ count: number }>>`
      SELECT count(*)::integer AS count FROM public.llm_extraction_cache WHERE ${cacheCandidate}`;
    return { operations: operations[0]!.count, cacheRows: cache[0]!.count };
  }

  return database.$transaction(async (tx) => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId!);
    if (mode === '--rollback') {
      const ciphertext = readFileSync(journalPath!, 'utf8');
      const journal = JSON.parse(decryptPii(ciphertext, {
        workspaceId: workspaceId!, purpose: backupPurpose, allowLegacyPlaintext: false,
      })) as Journal;
      if (journal.version !== 1 || journal.workspaceId !== workspaceId) {
        throw new Error('OPERATION_PII_BACKFILL_JOURNAL_SCOPE_MISMATCH');
      }
      for (const entry of journal.operations) {
        const projection = parseGenericOperationProjection(entry.result);
        if (operationResultSha256(projection) !== entry.resultSha256) {
          throw new Error('OPERATION_PII_BACKFILL_JOURNAL_INTEGRITY');
        }
        await compareAndReplace(tx, entry.id, entry.sealedDigest, projection);
        await tx.discoveryV3OperationPiiRef.deleteMany({ where: { workspaceId, operationId: entry.id } });
      }
      return { operations: journal.operations.length, cacheRows: 0 };
    }

    const rows = await tx.$queryRaw<Row[]>`
      SELECT id, result, result_sha256 AS "resultSha256"
      FROM public.discovery_v3_operation WHERE ${candidate}
      ORDER BY id FOR UPDATE`;
    const rewrites = rows.flatMap((row) => {
      const projection = parseGenericOperationProjection(row.result);
      if (isRedactedRepairDraftProjection(projection)) return [];
      if (operationResultSha256(projection) !== row.resultSha256) {
        throw new Error('OPERATION_PII_BACKFILL_RECEIPT_INTEGRITY');
      }
      const sealed = sealOperationProjection(projection, workspaceId!);
      return [{ row, projection, sealed }];
    });
    const journal: Journal = {
      version: 1, workspaceId: workspaceId!,
      operations: rewrites.map(({ row, sealed }) => ({ ...row, sealedDigest: sealed.digest })),
    };
    const ciphertext = encryptPii(JSON.stringify(journal), {
      workspaceId: workspaceId!, purpose: backupPurpose, deterministic: false,
    });
    const fd = openSync(journalPath!, 'wx', 0o600);
    try {
      writeFileSync(fd, ciphertext, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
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
    return { operations: rewrites.length, cacheRows };
  }, { maxWait: 10_000, timeout: 120_000 });
}

try {
  console.log(JSON.stringify(await main()));
} catch {
  // Prisma diagnostics can include SQL parameters. This command only reports a
  // bounded failure, keeping legacy JSON and connection details out of logs.
  console.error('OPERATION_PII_BACKFILL_FAILED');
  process.exitCode = 1;
} finally {
  await database.$disconnect();
}
