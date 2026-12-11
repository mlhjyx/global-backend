#!/usr/bin/env node
import { Prisma } from '@prisma/client';
import {
  EmbeddingsClient,
  HARRIER_EMBEDDING_MODEL,
} from '../src/infra-clients/embeddings.client';
import { PrismaService } from '../src/prisma/prisma.service';
import { formatPgVectorLiteral } from '../src/shared-facts/postgres-entity-graph.repository';

const BATCH_SIZE = 8;
const WORKSPACE_ARG = /^--workspace-id=([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i;

async function reembedWorkspace(workspaceId: string, execute: boolean): Promise<void> {
  const client = new EmbeddingsClient();
  if (client.backendMode !== 'local' || client.model !== HARRIER_EMBEDDING_MODEL ||
      client.dim !== 1024 || !client.version || client.version.length > 64) {
    throw new Error('Harrier local model, 1024 dimensions and a vector version are required');
  }

  const prisma = new PrismaService();
  const documentJoin = Prisma.sql`d."id" = c."document_id" AND d."workspace_id" = c."workspace_id"`;
  const eligible = Prisma.sql`
    c."workspace_id" = ${workspaceId}::uuid
    AND d."status" = 'ready' AND d."deleted_at" IS NULL
    AND (c."embedding" IS NULL OR c."embed_model" IS DISTINCT FROM ${client.model}
         OR c."embed_version" IS DISTINCT FROM ${client.version})
  `;
  const countPending = () => prisma.withWorkspace(workspaceId, async (tx) => {
    const [row] = await tx.$queryRaw<Array<{ count: number }>>(Prisma.sql`
      SELECT count(*)::int AS count FROM "seller_document_chunk" c
      JOIN "seller_document" d ON ${documentJoin} WHERE ${eligible}
    `);
    return row?.count ?? 0;
  });

  try {
    const readiness = await prisma.reconnect();
    if (readiness.status !== 'ready') throw new Error('Seller document re-embedding requires the scoped app_user database role');

    const pending = await countPending();
    console.log(`seller-document re-embedding: ${pending} pending (${execute ? 'execute' : 'dry run'})`);
    if (!execute || pending === 0) return;

    let afterId: string | null = null;
    let updated = 0;
    for (;;) {
      const batch = await prisma.withWorkspace(workspaceId, (tx) =>
        tx.$queryRaw<Array<{ id: string; text: string; model: string | null; version: string | null; has_vector: boolean }>>(Prisma.sql`
          SELECT c."id", c."text", c."embed_model" AS model, c."embed_version" AS version,
                 c."embedding" IS NOT NULL AS has_vector
          FROM "seller_document_chunk" c
          JOIN "seller_document" d ON ${documentJoin}
          WHERE ${eligible} AND (${afterId}::uuid IS NULL OR c."id" > ${afterId}::uuid)
          ORDER BY c."id" LIMIT ${BATCH_SIZE}
        `),
      );
      const last = batch.at(-1);
      if (!last) break;
      const vectors = await client.embed(batch.map(({ text }) => text), undefined, workspaceId);
      updated += await prisma.withWorkspace(workspaceId, async (tx) => {
        for (const [index, chunk] of batch.entries()) {
          const vector = formatPgVectorLiteral(vectors[index]);
          if (!vector) throw new Error('Harrier returned an invalid seller document vector');
          const written = await tx.$executeRaw(Prisma.sql`
            UPDATE "seller_document_chunk" c
            SET "embedding" = ${vector}::vector(1024), "embed_model" = ${client.model},
                "embed_version" = ${client.version}
            FROM "seller_document" d
            WHERE ${documentJoin} AND ${eligible}
              AND c."id" = ${chunk.id}::uuid AND c."text" = ${chunk.text}
              AND c."embed_model" IS NOT DISTINCT FROM ${chunk.model}::text
              AND c."embed_version" IS NOT DISTINCT FROM ${chunk.version}::text
              AND (c."embedding" IS NOT NULL) = ${chunk.has_vector}
          `);
          if (written !== 1) throw new Error('Seller document chunk changed during re-embedding');
        }
        return batch.length;
      });
      afterId = last.id;
    }

    const remaining = await countPending();
    console.log(`seller-document re-embedding: ${updated} updated, ${remaining} pending`);
    if (remaining > 0) process.exitCode = 1;
  } finally {
    await prisma.$disconnect();
  }
}

const [workspaceArg, mode, ...extra] = process.argv.slice(2);
const workspaceId = WORKSPACE_ARG.exec(workspaceArg ?? '')?.[1];
if (!workspaceId || (mode !== undefined && mode !== '--execute') || extra.length > 0) {
  console.error('Usage: pnpm --filter @global/api exec tsx scripts/reembed-seller-document-chunks.mts --workspace-id=<uuid> [--execute]');
  process.exitCode = 1;
} else {
  try {
    await reembedWorkspace(workspaceId, mode === '--execute');
  } catch {
    console.error('Seller document re-embedding stopped. Check concurrent edits, the scoped database and local Harrier configuration, then run again without --execute to count pending chunks.');
    process.exitCode = 1;
  }
}
