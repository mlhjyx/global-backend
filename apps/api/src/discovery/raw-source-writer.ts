import { randomUUID } from "node:crypto";
import { Prisma } from "@prisma/client";
import type { ChannelCatalogV4Proof } from "./channel-catalog-v4-proof";
import {
  buildSqlRejectedFallbackRow,
  type PreparedRawSourceRow,
  type RawSourceDispositionCode,
} from "./raw-source-ingestion";

interface WriterReceiptRow {
  raw_record_id: string;
  payload_hash: string;
  payload_bytes: number;
  ingest_status: string;
  inserted: boolean;
}

export interface RawSourceWriterResult {
  id: string;
  payloadHash: string;
  payloadBytes: number;
  ingestStatus: PreparedRawSourceRow["ingestStatus"];
  dispositionCode: RawSourceDispositionCode | null;
  inserted: boolean;
  sqlValidationRejected?: boolean;
}

let sqlValidationRejectedCount = 0;

export function getRawSourceSqlValidationRejectedCount(): number {
  return sqlValidationRejectedCount;
}

function sourcePolicyId(snapshot: Record<string, unknown>): string | null {
  return snapshot.kind === "source_policy" && typeof snapshot.id === "string"
    ? snapshot.id
    : null;
}

function buildWriterCommand(args: {
  workspaceId: string;
  runId: string | null;
  sourceEntityId: string | null;
  providerKey: string;
  sourceClass: string;
  row: PreparedRawSourceRow;
  costCents?: number;
  channelCatalogProof?: ChannelCatalogV4Proof;
}) {
  return {
    schemaVersion: "raw-source-writer/v2",
    recordId: randomUUID(),
    workspaceId: args.workspaceId,
    runId: args.runId,
    sourceEntityId: args.sourceEntityId,
    providerKey: args.providerKey,
    sourceClass: args.sourceClass,
    externalId: args.row.externalId,
    payload: args.row.payload,
    sourceUrl: args.row.sourceUrl,
    fetchedAt: args.row.fetchedAt?.toISOString() ?? null,
    contentHash: args.row.contentHash,
    parserVersion: args.row.parserVersion,
    ingestKey: args.row.ingestKey,
    ingestStatus: args.row.ingestStatus,
    dispositionCode: args.row.dispositionCode,
    sourcePolicyId: sourcePolicyId(args.row.sourcePolicySnapshot),
    retentionDays: args.row.retentionDays,
    costCents: args.costCents ?? 0,
    ...(args.channelCatalogProof ? { channelCatalogProof: args.channelCatalogProof } : {}),
  };
}

function extractSqlValidationRejection(
  error: unknown,
): { sqlState: string; errorCode: string } | null {
  if (!error || typeof error !== "object") return null;
  const err = error as {
    code?: unknown;
    message?: unknown;
    meta?: { code?: unknown; message?: unknown };
  };
  const sqlState =
    typeof err.meta?.code === "string"
      ? err.meta.code
      : typeof err.code === "string"
        ? err.code
        : "";
  const combinedMsg = [
    typeof err.meta?.message === "string" ? err.meta.message : "",
    typeof err.message === "string" ? err.message : "",
  ].join(" ");
  if (
    sqlState === "23514" &&
    combinedMsg.includes("RAW_SOURCE_WRITER_PAYLOAD_SCHEMA_INVALID")
  ) {
    return { sqlState, errorCode: "RAW_SOURCE_WRITER_PAYLOAD_SCHEMA_INVALID" };
  }
  if (
    sqlState === "54000" &&
    combinedMsg.includes("RAW_SOURCE_WRITER_PAYLOAD_BOUNDS")
  ) {
    return { sqlState, errorCode: "RAW_SOURCE_WRITER_PAYLOAD_BOUNDS" };
  }
  return null;
}

async function invokeRawWriter(
  tx: Prisma.TransactionClient,
  command: ReturnType<typeof buildWriterCommand>,
  expectedStatus: string,
): Promise<WriterReceiptRow> {
  const rows = await tx.$queryRaw<WriterReceiptRow[]>(
    Prisma.sql`SELECT raw_record_id::text, payload_hash, payload_bytes,
      ingest_status, inserted
      FROM write_raw_source_record_v2(${JSON.stringify(command)}::jsonb)`,
  );
  const receipt = rows[0];
  if (
    !receipt ||
    typeof receipt.raw_record_id !== "string" ||
    !/^[0-9a-f]{64}$/u.test(receipt.payload_hash) ||
    !Number.isSafeInteger(receipt.payload_bytes) ||
    receipt.payload_bytes < 1 ||
    receipt.payload_bytes > 4 * 1024 * 1024 ||
    receipt.ingest_status !== expectedStatus ||
    typeof receipt.inserted !== "boolean"
  ) {
    throw new Error("RAW_SOURCE_WRITER_RECEIPT_INVALID");
  }
  return receipt;
}

/**
 * The app supplies one bound command as a single SQL parameter. PostgreSQL
 * independently derives the canonical payload digest/bytes and every policy,
 * provider, workspace, run, or monitored-source binding before insertion.
 *
 * For run-scoped ACCEPTED rows (`runId !== null`), wraps the write in a per-record
 * `SAVEPOINT` so an unexpected PostgreSQL schema/bounds rejection degrades only that
 * record into a deterministic `REJECTED` receipt (`RAW_SQL_VALIDATION_REJECTED`) instead
 * of aborting the entire batch transaction.
 */
export async function persistPreparedRawSourceRecord(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    runId: string | null;
    sourceEntityId: string | null;
    providerKey: string;
    sourceClass: string;
    row: PreparedRawSourceRow;
    costCents?: number;
    channelCatalogProof?: ChannelCatalogV4Proof;
  },
): Promise<RawSourceWriterResult> {
  const command = buildWriterCommand(args);
  const useSavepoint = args.runId !== null && args.row.ingestStatus === "ACCEPTED";

  if (!useSavepoint) {
    const receipt = await invokeRawWriter(tx, command, args.row.ingestStatus);
    return {
      id: receipt.raw_record_id,
      payloadHash: receipt.payload_hash,
      payloadBytes: receipt.payload_bytes,
      ingestStatus: args.row.ingestStatus,
      dispositionCode: args.row.dispositionCode,
      inserted: receipt.inserted,
    };
  }

  await tx.$executeRaw(Prisma.sql`SAVEPOINT raw_source_row_write`);
  try {
    const receipt = await invokeRawWriter(tx, command, args.row.ingestStatus);
    await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT raw_source_row_write`);
    return {
      id: receipt.raw_record_id,
      payloadHash: receipt.payload_hash,
      payloadBytes: receipt.payload_bytes,
      ingestStatus: args.row.ingestStatus,
      dispositionCode: args.row.dispositionCode,
      inserted: receipt.inserted,
    };
  } catch (error) {
    const rejection = extractSqlValidationRejection(error);
    if (!rejection) {
      throw error;
    }
    await tx.$executeRaw(Prisma.sql`ROLLBACK TO SAVEPOINT raw_source_row_write`);
    await tx.$executeRaw(Prisma.sql`RELEASE SAVEPOINT raw_source_row_write`);
    sqlValidationRejectedCount += 1;
    // PII-free diagnostic log: only structural identifiers and digests, never payload content.
    console.warn(
      "[raw-source-writer] sql validation fallback to REJECTED receipt",
      JSON.stringify({
        providerKey: args.providerKey,
        runId: args.runId,
        sqlState: rejection.sqlState,
        errorCode: rejection.errorCode,
        payloadBytes: args.row.payloadBytes,
        payloadHash: args.row.payloadHash,
        totalSqlValidationRejected: sqlValidationRejectedCount,
      }),
    );
    const fallbackRow = buildSqlRejectedFallbackRow(args.row);
    const fallbackReceipt = await invokeRawWriter(
      tx,
      buildWriterCommand({ ...args, row: fallbackRow, costCents: 0 }),
      fallbackRow.ingestStatus,
    );
    return {
      id: fallbackReceipt.raw_record_id,
      payloadHash: fallbackReceipt.payload_hash,
      payloadBytes: fallbackReceipt.payload_bytes,
      ingestStatus: fallbackRow.ingestStatus,
      dispositionCode: fallbackRow.dispositionCode,
      inserted: fallbackReceipt.inserted,
      sqlValidationRejected: true,
    };
  }
}
