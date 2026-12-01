import type { Prisma } from "@prisma/client";
import { MAX_MICROUSD } from "../../tools/microusd";
import { buildFrozenEnrichmentPlan } from "./enrichment-call-plan";
import {
  closedSafetyRecord,
  deepFreezeSafety,
  safetyInteger,
  type EnrichmentRuntimeExecutionRecord,
  type EnrichmentRuntimeStepRow,
  EnrichmentSafetyError,
  parseQuotedEnrichmentSlot,
  parseEnrichmentExecutionOptions,
  safetyDigest,
  type FrozenEnrichmentPlan,
} from "./enrichment-safety.contract";

export interface WorkspaceEnrichmentTransactions {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
  ): Promise<T>;
}
export type EnrichmentExecutionStatus =
  | "PREPARED"
  | "RUNNING"
  | "RESULT_UNKNOWN"
  | "APPLY_PENDING"
  | "COMPLETED"
  | "FAILED"
  | "REDACTED";
export interface EnrichmentExecutionView {
  readonly executionId: string;
  readonly operationRef: string;
  readonly planSha256: string;
  readonly status: EnrichmentExecutionStatus;
  readonly accountId: string;
  readonly authorityId: string;
  readonly generation: number;
}
export interface EnrichmentExecutionRow {
  id: string;
  workspace_id: string;
  company_id: string | null;
  authority_id: string;
  account_id: string;
  generation: number;
  operation_ref: string;
  plan_sha256: string;
  status: EnrichmentExecutionStatus;
  admission_request_sha256: string;
}
const uuid = (value: unknown): value is string =>
  typeof value === "string" &&
  /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/.test(
    value,
  );
function mismatch(): never {
  throw new EnrichmentSafetyError("CONTROL_MISMATCH");
}
function view(row: EnrichmentExecutionRow): EnrichmentExecutionView {
  if (
    !uuid(row.id) ||
    !uuid(row.workspace_id) ||
    !uuid(row.account_id) ||
    !uuid(row.authority_id) ||
    !Number.isSafeInteger(row.generation) ||
    row.generation < 1
  )
    mismatch();
  if (
    ![
      "PREPARED",
      "RUNNING",
      "RESULT_UNKNOWN",
      "APPLY_PENDING",
      "COMPLETED",
      "FAILED",
      "REDACTED",
    ].includes(row.status)
  )
    mismatch();
  return Object.freeze({
    executionId: row.id,
    operationRef: safetyDigest(row.operation_ref),
    planSha256: safetyDigest(row.plan_sha256),
    status: row.status,
    accountId: row.account_id,
    authorityId: row.authority_id,
    generation: row.generation,
  });
}

/** Raw parameterized source only. Proposed tables have no Prisma delegates; real SQL/RLS remains a separate mandatory gate. */
interface RuntimeEnrichmentHeadRow extends EnrichmentExecutionRow {
  entrypoint: "http" | "discovery_run"; business_run_id: string | null; request_sha256: string;
  protocol_version: number; frozen_limits: unknown; target_snapshot: unknown; created_at: Date; result_revision: number; result_snapshot: unknown;
}
/** Scoped SELECT-only runtime lookup; no account re-attestation, deadline refresh or implicit new execution. */
export class EnrichmentExecutionQueryRepository {
  constructor(private readonly database: WorkspaceEnrichmentTransactions) {}
  async loadById(context: { workspaceId: string; companyId: string }, executionId: string): Promise<EnrichmentRuntimeExecutionRecord | null> {
    if (!uuid(executionId)) return mismatch(); return this.lookup(context, { executionId, operationRef: null });
  }
  async loadByRef(context: { workspaceId: string; companyId: string }, operationRef: string): Promise<EnrichmentRuntimeExecutionRecord | null> {
    safetyDigest(operationRef); return this.lookup(context, { executionId: null, operationRef });
  }
  private async lookup(context: { workspaceId: string; companyId: string }, identity: { executionId: string | null; operationRef: string | null }): Promise<EnrichmentRuntimeExecutionRecord | null> {
    if (!uuid(context.workspaceId) || !uuid(context.companyId)) return mismatch();
    return this.database.withWorkspace(context.workspaceId, async (tx) => {
      const heads = await tx.$queryRaw<RuntimeEnrichmentHeadRow[]>`SELECT e.id::text,e.workspace_id::text,e.company_id::text,e.authority_id::text,e.account_id::text,e.generation,
        e.operation_ref,e.plan_sha256,e.status,e.admission_request_sha256,e.entrypoint,e.business_run_id::text,e.request_sha256,e.protocol_version,e.frozen_limits,e.target_snapshot,e.created_at,e.result_revision,e.result_snapshot
        FROM public.contact_enrichment_execution e
        WHERE e.workspace_id=${context.workspaceId}::uuid AND e.company_id=${context.companyId}::uuid
          AND (${identity.executionId}::uuid IS NULL OR e.id=${identity.executionId}::uuid)
          AND (${identity.operationRef}::text IS NULL OR e.operation_ref=${identity.operationRef})
        ORDER BY e.created_at,e.id LIMIT 2`;
      if (heads.length === 0) return null;
      if (heads.length !== 1 || !heads[0]) throw new EnrichmentSafetyError("HOLD");
      const head = heads[0];
      if (head.workspace_id !== context.workspaceId || head.company_id !== context.companyId) return null;
      if ((identity.executionId !== null && head.id !== identity.executionId) || (identity.operationRef !== null && head.operation_ref !== identity.operationRef)) return mismatch();
      const steps = await tx.$queryRaw<EnrichmentRuntimeStepRow[]>`SELECT
        id::text, contact_id::text, contact_ordinal, slot_key, phase, provider, tool_id, tool_version,
        quote_microusd, pricing_version, depends_on_slot_key, dispatch_phase
        FROM public.contact_enrichment_execution_step
        WHERE workspace_id=${context.workspaceId}::uuid AND execution_id=${head.id}::uuid
        ORDER BY slot_ordinal,id LIMIT 71`;
      return this.hydrate(head, steps);
    });
  }
  private hydrate(head: RuntimeEnrichmentHeadRow, steps: readonly EnrichmentRuntimeStepRow[]): EnrichmentRuntimeExecutionRecord {
    const currentView = view(head);
    if (head.protocol_version !== 1 || (head.entrypoint !== "http" && head.entrypoint !== "discovery_run") || (head.entrypoint === "http") !== (head.business_run_id === null) ||
        (head.business_run_id !== null && !uuid(head.business_run_id)) ||
        !(head.created_at instanceof Date) || !Number.isFinite(head.created_at.getTime()) || steps.length > 70 || new Set(steps.map((step) => step.id)).size !== steps.length) return mismatch();
    const frozen = closedSafetyRecord(head.frozen_limits, ["caps", "admittedAtMs", "deadlineAtMs", "targetCount", "executionOptions"]);
    const targetCount = safetyInteger(frozen.targetCount, 0, 10);
    if (frozen.executionOptions !== null) parseEnrichmentExecutionOptions(frozen.executionOptions);
    for (const step of steps) this.assertStepHeader(head, step);
    const plan = head.status === "REDACTED" ? null : buildFrozenEnrichmentPlan({ workspaceId: head.workspace_id, companyId: head.company_id!, entrypoint: head.entrypoint, businessRunId: head.business_run_id, requestSha256: safetyDigest(head.request_sha256),
      admittedAtMs: safetyInteger(frozen.admittedAtMs, 0, Number.MAX_SAFE_INTEGER), deadlineAtMs: safetyInteger(frozen.deadlineAtMs, 1, Number.MAX_SAFE_INTEGER), targets: head.target_snapshot as FrozenEnrichmentPlan["targets"],
      slots: steps.map((step) => parseQuotedEnrichmentSlot({ slotKey: step.slot_key, contactId: step.contact_id, contactOrdinal: step.contact_ordinal, phase: step.phase, provider: step.provider, toolId: step.tool_id, toolVersion: step.tool_version, quoteMicrousd: step.quote_microusd.toString(), pricingVersion: step.pricing_version, dependsOnSlotKey: step.depends_on_slot_key })), limits: frozen.caps as FrozenEnrichmentPlan["limits"] });
    if (plan && (plan.planSha256 !== head.plan_sha256 || plan.targets.length !== targetCount)) return mismatch();
    return deepFreezeSafety({ view: currentView, workspaceId: head.workspace_id, companyId: head.company_id!, entrypoint: head.entrypoint, businessRunId: head.business_run_id,
      plan, targetCount,
      createdAt: head.created_at.toISOString(), resultRevision: safetyInteger(head.result_revision, 1, 2147483647), resultSnapshot: head.result_snapshot, steps });
  }
  private assertStepHeader(head: RuntimeEnrichmentHeadRow, step: EnrichmentRuntimeStepRow): void {
    if (!uuid(step.id) || typeof step.quote_microusd !== "bigint" ||
        step.quote_microusd < 0n || step.quote_microusd > MAX_MICROUSD ||
        (head.status !== "REDACTED" && (step.contact_id === null || !uuid(step.contact_id)))) return mismatch();
  }
}


/** Audited DSR redaction in the caller's existing freeze/erase transaction. Never deletes ledger or rewrites funds. */
export async function redactEnrichmentSubject(tx: Prisma.TransactionClient, input: {
  workspaceId: string; subjectType: "contact" | "company"; subjectId: string; deletionRequestId: string;
}): Promise<Readonly<{ headsRedacted: number; stepsRedacted: number }>> {
  if (!uuid(input.workspaceId) || !uuid(input.subjectId) || !uuid(input.deletionRequestId) || (input.subjectType !== "contact" && input.subjectType !== "company")) throw new EnrichmentSafetyError("INVALID_PLAN");
  const heads = await tx.$queryRaw<{ redacted: number }[]>`UPDATE public.contact_enrichment_execution
    SET target_snapshot='[]'::jsonb,status='REDACTED',
        result_snapshot=jsonb_build_object(
          'version',1,
          'targetCount',LEAST(10,GREATEST(0,COALESCE(NULLIF(frozen_limits->>'targetCount','')::int,jsonb_array_length(target_snapshot),0))),
          'newCandidatePoints',LEAST(10,GREATEST(0,COALESCE(NULLIF(result_snapshot->>'newCandidatePoints','')::int,0))),
          'contacts','[]'::jsonb)
    WHERE workspace_id=${input.workspaceId}::uuid AND ((${input.subjectType}::text='company' AND company_id=${input.subjectId}::uuid) OR (${input.subjectType}::text='contact' AND id IN (SELECT execution_id FROM public.contact_enrichment_execution_step WHERE workspace_id=${input.workspaceId}::uuid AND contact_id=${input.subjectId}::uuid))) RETURNING 1 AS redacted`;
  const steps = await tx.$queryRaw<{ redacted: number }[]>`UPDATE public.contact_enrichment_execution_step
    SET contact_id=NULL,candidate_ref=NULL,input_fingerprint=NULL,domain_state='REDACTED'
    WHERE workspace_id=${input.workspaceId}::uuid AND ((${input.subjectType}::text='company' AND execution_id IN (SELECT id FROM public.contact_enrichment_execution WHERE workspace_id=${input.workspaceId}::uuid AND company_id=${input.subjectId}::uuid)) OR (${input.subjectType}::text='contact' AND contact_id=${input.subjectId}::uuid)) RETURNING 1 AS redacted`;
  return Object.freeze({ headsRedacted: heads.length, stepsRedacted: steps.length });
}


/** Persist the original settled reference on the step index. Parameterized source only; real PG is a separate gate. */
/** Company-scoped keyset listing of already admitted heads; SELECT-only. */
export async function listCompanyEnrichmentHeads(database: WorkspaceEnrichmentTransactions, context: { workspaceId: string; companyId: string }, page: {
  limit: number; cursor: { createdAt: string; id: string } | null; businessRunId: string | null; includeStreaming?: boolean;
}): Promise<readonly { id: string; createdAt: string; streaming: boolean }[] | null> {
  if (!uuid(context.workspaceId) || !uuid(context.companyId) || !Number.isSafeInteger(page.limit) || page.limit < 1 || page.limit > 10) throw new EnrichmentSafetyError("INVALID_PLAN");
  return database.withWorkspace(context.workspaceId, async (tx) => {
    // A missing/foreign/soft-deleted company is not a legitimate empty result; zero executions for a
    // readable company still is. Both checks share the same RLS-scoped transaction.
    const company = await tx.$queryRaw<{ id: string }[]>`SELECT id::text FROM public.canonical_company
      WHERE id=${context.companyId}::uuid AND workspace_id=${context.workspaceId}::uuid LIMIT 1`;
    if (company.length !== 1) return null;
    // Legacy heads use clock_timestamp() with microseconds. Compare both sources
    // at the millisecond precision carried by the public cursor.
    const rows = await tx.$queryRaw<{ id: string; created_at: Date; streaming: boolean }[]>`
      WITH page_scope AS (
        SELECT ${context.workspaceId}::uuid AS workspace_id, ${context.companyId}::uuid AS company_id,
          ${page.businessRunId}::uuid AS run_id, ${page.cursor?.createdAt ?? null}::timestamptz AS cursor_at,
          ${page.cursor?.id ?? null}::uuid AS cursor_id
      )
      SELECT head.id::text, head.created_at, head.streaming
      FROM (
        SELECT e.id, date_trunc('milliseconds', e.created_at) AS created_at, FALSE AS streaming
        FROM public.contact_enrichment_execution e CROSS JOIN page_scope s
        WHERE e.workspace_id = s.workspace_id AND e.company_id = s.company_id
          AND (s.run_id IS NULL OR e.business_run_id = s.run_id)
          AND e.created_at >= COALESCE(s.cursor_at, '-infinity'::timestamptz)
        UNION ALL
        SELECT j.id, j.contact_enrichment_started_at AS created_at, TRUE AS streaming
        FROM public.discovery_company_job j CROSS JOIN page_scope s
        WHERE ${page.includeStreaming === true}::boolean AND j.workspace_id = s.workspace_id
          AND j.canonical_company_id = s.company_id AND j.contact_enrichment_operation_ref IS NOT NULL
          AND (s.run_id IS NULL OR j.run_id = s.run_id)
          AND j.contact_enrichment_started_at >= COALESCE(s.cursor_at, '-infinity'::timestamptz)
      ) head CROSS JOIN page_scope s
      WHERE s.cursor_at IS NULL OR (head.created_at, head.id) > (s.cursor_at, s.cursor_id)
      ORDER BY head.created_at, head.id LIMIT ${page.limit + 1}`;
    return rows.map((row) => ({ id: row.id, createdAt: row.created_at.toISOString(), streaming: row.streaming }));
  });
}
