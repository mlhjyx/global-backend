import { AGENT_KEYS } from "./agent-catalog";
import { AGENT_DECISION_TYPES } from "./agent-runtime";
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../prisma/prisma.service";

/**
 * 决策轨迹的 append-only 写入层（设计 §3.1/§5，F2 字段组子集，无 PII）。
 *
 * - 唯一写入口 `record`：INSERT … ON CONFLICT ("workspace_id", "run_id", "step_type",
 *   "discriminator") DO NOTHING —— 活动重试（同回合重放）不翻行。
 * - 刻意**不提供** UPDATE / DELETE 方法；DB 侧 app_user 也无对应权限（负向测试 4）。
 * - 现有写入方只提供聚合、来源码与候选引用，不存原文。
 */

export type AgentStepType = "discovery.query" | "discovery.quick_scan";

export interface AgentDecisionTraceWrite {
  readonly workspaceId: string;
  readonly runId: string;
  readonly workflowId?: string | null;
  readonly parentTraceId?: string | null;
  readonly stepType: AgentStepType;
  readonly agentKey: string;
  readonly attempt?: number;
  readonly decisionType: string;
  /** 回合幂等键：source.route 用 queryKey；fit.judge 用批次内容哈希。 */
  readonly discriminator: string;
  readonly chosenOption?:
    | { sourceClass: string; buyerSegment?: string; sources: readonly string[] }
    | { batchSize: number; judged: number; verdicts: Readonly<Record<string, number>> };
  readonly score?: number | null;
  readonly reasonCode?: string | null;
  readonly evidence?: readonly never[];
  readonly rejectedCandidates?: readonly { candidateRef: string; rejectReason: string; revivable: boolean }[];
  readonly costEstimatedMicros?: number | null;
  readonly costActualMicros?: number | null;
}

export interface AgentDecisionTraceStore {
  /** 幂等追加：同一 (workspace, run, stepType, discriminator) 重放不新增行。 */
  record(trace: AgentDecisionTraceWrite): Promise<void>;
}

/** 轨迹的租户只读行（9b-4）：按 (created_at, id) 键集分页返回。 */
export interface AgentDecisionTraceRow {
  readonly id: string;
  readonly stepType: string;
  readonly agentKey: string;
  readonly actorType: string;
  readonly attempt: number;
  readonly decisionType: string;
  readonly chosenOption: unknown;
  readonly score: number | null;
  readonly reasonCode: string | null;
  readonly evidence: unknown;
  readonly rejectedCandidates: unknown;
  readonly costEstimatedMicros: string | null;
  readonly costActualMicros: string | null;
  readonly createdAt: Date;
}

export interface AgentDecisionTraceReader {
  /** 键集分页：`after` 为上一页最后一行的 (created_at, id)；按时间升序返回最多 `limit` 行。 */
  listRunTrace(
    workspaceId: string,
    runId: string,
    after: { readonly createdAt: Date; readonly id: string } | null,
    limit: number,
  ): Promise<AgentDecisionTraceRow[]>;
}

type TransactionClient = Pick<Prisma.TransactionClient, "$executeRaw" | "$queryRaw">;

// Only the two aggregate payloads produced by discovery may cross this write boundary.
// Never serialize an arbitrary caller object (including any custom toJSON method).
function traceData(trace: AgentDecisionTraceWrite) {
  const invalid = (): never => { throw new TypeError('INVALID_DECISION_TRACE'); };
  const code = (v: string) => typeof v === 'string' && /^[a-z][a-z0-9_.:-]{0,127}$/i.test(v) ? v : invalid();
  const count = (n: number) => Number.isSafeInteger(n) && n >= 0 ? n : invalid();
  const route = trace.stepType === 'discovery.query';
  if (trace.evidence?.length ||
      trace.workflowId != null && !/^[a-z0-9:_-]{1,160}$/i.test(trace.workflowId) ||
      trace.reasonCode != null && !code(trace.reasonCode)) invalid();
  if (route) {
    if (trace.agentKey !== AGENT_KEYS.sourceScout || trace.decisionType !== AGENT_DECISION_TYPES.sourceRoute ||
        !/^(?:[a-f0-9]{64}|legacy:[a-f0-9]{40})$/.test(trace.discriminator)) invalid();
  } else if (trace.stepType !== 'discovery.quick_scan' || trace.agentKey !== AGENT_KEYS.qualifier ||
      trace.decisionType !== AGENT_DECISION_TYPES.fitJudge ||
      !/^(?:skill-gate|batch:[a-f0-9]{40})$/.test(trace.discriminator)) invalid();
  const rejected = Array.from(trace.rejectedCandidates ?? [], row => ({
    candidateRef: route ? code(row.candidateRef) :
      (/^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(row.candidateRef) ? row.candidateRef : invalid()),
    rejectReason: code(row.rejectReason),
    revivable: typeof row.revivable === 'boolean' ? row.revivable : invalid(),
  }));
  const option = trace.chosenOption;
  if (!option) return { chosen: null, rejected };
  if (route && 'sources' in option) {
    return { chosen: {
      sourceClass: code(option.sourceClass), sources: Array.from(option.sources, code),
      ...(option.buyerSegment ? { buyerSegment: code(option.buyerSegment) } : {}),
    }, rejected };
  }
  if (!route && 'verdicts' in option) {
    const verdicts = Object.fromEntries(Object.entries(option.verdicts).map(([k, n]) => [code(k), count(n)]));
    return { chosen: { batchSize: count(option.batchSize), judged: count(option.judged), verdicts }, rejected };
  }
  return invalid();
}

export class PrismaAgentDecisionTraceStore
  implements AgentDecisionTraceStore, AgentDecisionTraceReader
{
  constructor(private readonly prisma: Pick<PrismaService, "withWorkspace">) {}

  async record(trace: AgentDecisionTraceWrite): Promise<void> {
    const { chosen, rejected } = traceData(trace);
    await this.prisma.withWorkspace(trace.workspaceId, async (tx: TransactionClient) => {
      await tx.$executeRaw(Prisma.sql`
        INSERT INTO "agent_decision_trace"
          ("workspace_id", "run_id", "workflow_id", "parent_trace_id", "step_type", "agent_key",
           "actor_type", "attempt", "decision_type", "discriminator", "chosen_option", "score",
           "reason_code", "evidence", "rejected_candidates", "cost_estimated_micros",
           "cost_actual_micros")
        VALUES
          (${trace.workspaceId}::uuid, ${trace.runId}::uuid,
           ${trace.workflowId ?? null}, ${trace.parentTraceId ?? null}::uuid,
           ${trace.stepType}, ${trace.agentKey}, 'agent', ${trace.attempt ?? 1},
           ${trace.decisionType}, ${trace.discriminator},
           ${chosen === null ? null : JSON.stringify(chosen)}::jsonb,
           ${trace.score ?? null}, ${trace.reasonCode ?? null},
           '[]'::jsonb, ${JSON.stringify(rejected)}::jsonb,
           ${trace.costEstimatedMicros ?? null}, ${trace.costActualMicros ?? null})
        ON CONFLICT ("workspace_id", "run_id", "step_type", "discriminator") DO NOTHING
      `);
    });
  }

  async listRunTrace(
    workspaceId: string,
    runId: string,
    after: { readonly createdAt: Date; readonly id: string } | null,
    limit: number,
  ): Promise<AgentDecisionTraceRow[]> {
    return this.prisma.withWorkspace(workspaceId, async (tx: TransactionClient) => {
      const rows = await tx.$queryRaw<
        Array<{
          id: string;
          stepType: string;
          agentKey: string;
          actorType: string;
          attempt: number;
          decisionType: string;
          chosenOption: unknown;
          score: number | null;
          reasonCode: string | null;
          evidence: unknown;
          rejectedCandidates: unknown;
          costEstimatedMicros: string | null;
          costActualMicros: string | null;
          createdAt: Date;
        }>
      >(Prisma.sql`
        SELECT "id"::text AS "id",
               "step_type" AS "stepType",
               "agent_key" AS "agentKey",
               "actor_type" AS "actorType",
               "attempt",
               "decision_type" AS "decisionType",
               "chosen_option" AS "chosenOption",
               "score",
               "reason_code" AS "reasonCode",
               "evidence",
               "rejected_candidates" AS "rejectedCandidates",
               "cost_estimated_micros"::text AS "costEstimatedMicros",
               "cost_actual_micros"::text AS "costActualMicros",
               "created_at" AS "createdAt"
        FROM "agent_decision_trace"
        WHERE "run_id" = ${runId}::uuid
          ${
            after
              ? Prisma.sql`AND ("created_at", "id") > (${after.createdAt}, ${after.id}::uuid)`
              : Prisma.empty
          }
        ORDER BY "created_at" ASC, "id" ASC
        LIMIT ${limit}
      `);
      return rows;
    });
  }
}
