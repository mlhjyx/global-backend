/**
 * GET /metrics/billing-reconciliation（获客 vNext W3 + Phase 2B + Wave 4 人民币与网关实耗对账）：
 * AI Trace ↔ 用量（usage_ledger）↔ 结算（tool_budget_operation）↔ 余额包络（tool_budget_account）
 * ↔ 可选 new-api 真实网关消费对账 + 预充值积分钱包切换就绪检查。
 *
 * 四方权威口径（响应里逐项标注，不混用；所有面向运维展示的金额均提供人民币 ¥ 字段，底层微美元列保持向后兼容）：
 *   1. ai_trace：模型调用明细账（与 usage_ledger 共享同一 settledCost 口径）；
 *   2. usage_ledger：应用层已记费用账（AI tokens + 外部 provider 调用）；
 *   3. tool_budget_operation：工具与模型预留/实扣 microusd；额外拆出
 *      `externalSettledMicrousd` 与 `selfHostedExcludedMicrousd`，将历史自托管工具
 *      （crawl4ai.fetch / crawl4ai.render / social.fetch 等）的虚扣与真实外部支出分离；
 *   4. tool_budget_account：未关闭执行包络的累计快照（余额真值仍在 gain-saas 预充值积分钱包侧）。
 */
import { Inject, Injectable, Optional } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import {
  formatCny,
  MICROUSD_PER_USD_SCALE,
  microusdToCny,
  resolveCnyPerUsd,
  roundCny,
} from "../common/cny-currency";
import { PrismaService } from "../prisma/prisma.service";
import {
  computeGatewayVariance,
  DEFAULT_DRIFT_THRESHOLD_PCT,
  GATEWAY_SPEND_RECONCILIATION_PORT,
  HttpGatewaySpendReconciliationAdapter,
  type GatewayReconciliationSource,
  type GatewaySpendReconciliationPort,
} from "./gateway-spend-reconciliation.port";

const DAY = /^\d{4}-\d{2}-\d{2}$/;
const DEFAULT_HARD_HOURLY_USD = 25;
const DEFAULT_HARD_DAILY_USD = 100;

export const BILLING_RECONCILIATION_ENV = Symbol("BILLING_RECONCILIATION_ENV");

/** 自托管零外部边际成本工具的结果 schema 闭集，对账时单列剔除，不与外部付费调用混算。 */
export const SELF_HOSTED_FREE_RESULT_SCHEMAS = Object.freeze([
  "crawl4ai-fetch/v1",
  "crawl4ai-render/v1",
  "social-fetch/v1",
  "searxng-search/v1",
  "http-get/v1",
  "smtp-probe-verdict/v1",
] as const);

export class BillingReconciliationInputError extends Error {}

export interface WalletBillingReadiness {
  walletBillingMode: "enabled" | "disabled";
  walletBillingEnabled: boolean;
  legacyExecutionBudgetMode: "bypass" | "enforce";
  hardCostBreakerActive: boolean;
  hardCostBreakerMode: "hard" | "soft_warn";
  hardCostHourlyCapCny: number;
  hardCostDailyCapCny: number;
  staleReservedCount: number;
  nullCostAiTraceCount: number;
  readyForWalletCutover: boolean;
  blockers: string[];
  zhSummary: string;
}

export interface BillingReconciliation {
  from: string | null;
  to: string | null;
  aiTrace: {
    rowCount: number;
    nullCostRowCount: number;
    totalMicrousd: number;
    totalCny: number;
  };
  usage: {
    totalMicrousd: number;
    totalCny: number;
    byResourceType: Array<{
      resourceType: string;
      rows: number;
      microusd: number;
      cny: number;
    }>;
  };
  settled: {
    settledMicrousd: number;
    settledCny: number;
    externalSettledMicrousd: number;
    externalSettledCny: number;
    selfHostedExcludedMicrousd: number;
    selfHostedExcludedCny: number;
    inFlightMicrousd: number;
    inFlightCny: number;
    byPurpose: Array<{ purpose: string; settledMicrousd: number; settledCny: number }>;
  };
  envelope: {
    openAccounts: number;
    authorizedCapMicrousd: number;
    authorizedCapCny: number;
    chargedMicrousd: number;
    chargedCny: number;
    reservedMicrousd: number;
    reservedCny: number;
    remainingMicrousd: number;
    remainingCny: number;
    /** 账户侧是累计快照（charged 为 lifetime），不与窗口用量直接相减。 */
    lifetimeCumulative: true;
  };
  /** ai_trace − usage_ledger（同窗口）；统一记账口径后理想值为 0（仅允许跨表异步延迟）。 */
  deltaAiTraceMinusUsageMicrousd: number;
  /** usage − settled（同窗口全量，向后兼容既有字段）。 */
  deltaUsageMinusSettledMicrousd: number;
  /** usage − externalSettled（剔除历史自托管工具虚扣后的真实外部费用差额）。 */
  deltaUsageMinusExternalSettledMicrousd: number;
  /** Wave 4 人民币（¥）汇总与 new-api 真实消费对账字段。 */
  fxRateCnyPerUsd: number;
  aiTraceCostCny: number;
  usageLedgerCostCny: number;
  externalSettledCostCny: number;
  gatewaySource: GatewayReconciliationSource;
  gatewayActualCostCny: number | null;
  gatewayActualCostMicrousd: number | null;
  gatewayNote: string;
  varianceCny: number | null;
  variancePct: number | null;
  driftThresholdPct: number;
  driftAlert: boolean;
  driftAlertReason: string | null;
  internalLedgerVarianceCny: number;
  walletReadiness: WalletBillingReadiness;
  sources: {
    aiTraceTable: "ai_trace";
    usageTable: "usage_ledger";
    settleTable: "tool_budget_operation";
    balanceTable: "tool_budget_account";
    note: string;
  };
}

/** 对账差额（纯函数，保持旧签名与返回结构 100% 兼容）。 */
export function reconcileSides(input: {
  usageMicrousd: number;
  settledMicrousd: number;
}): { deltaMicrousd: number } {
  return { deltaMicrousd: input.usageMicrousd - input.settledMicrousd };
}

/** 三账对账差额（纯函数：ai_trace ↔ usage_ledger ↔ external/full settled）。 */
export function reconcileThreeLedgers(input: {
  aiTraceMicrousd: number;
  usageMicrousd: number;
  settledMicrousd: number;
  externalSettledMicrousd: number;
}): {
  deltaUsageMinusSettledMicrousd: number;
  deltaAiTraceMinusUsageMicrousd: number;
  deltaUsageMinusExternalSettledMicrousd: number;
} {
  return {
    deltaUsageMinusSettledMicrousd: reconcileSides(input).deltaMicrousd,
    deltaAiTraceMinusUsageMicrousd: input.aiTraceMicrousd - input.usageMicrousd,
    deltaUsageMinusExternalSettledMicrousd:
      input.usageMicrousd - input.externalSettledMicrousd,
  };
}

function parsePositiveUsdMicro(raw: string | undefined, fallbackUsd: number): number {
  const trimmed = raw?.trim();
  if (!trimmed) return Math.round(fallbackUsd * MICROUSD_PER_USD_SCALE);
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0
    ? Math.max(1, Math.round(parsed * MICROUSD_PER_USD_SCALE))
    : Math.round(fallbackUsd * MICROUSD_PER_USD_SCALE);
}

function parsePositiveMicro(raw: string | undefined): number | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  const parsed = Number(trimmed);
  return Number.isFinite(parsed) && parsed > 0 ? Math.max(1, Math.trunc(parsed)) : null;
}

/** 计算预充值积分钱包切换就绪状态（纯函数，只读观测，不修改任何运行开关）。 */
export function evaluateWalletBillingReadiness(input: {
  env: NodeJS.ProcessEnv;
  fxRateCnyPerUsd: number;
  staleReservedCount: number;
  nullCostAiTraceCount: number;
  driftAlert: boolean;
}): WalletBillingReadiness {
  const walletBillingEnabled =
    (input.env.WALLET_BILLING_ENABLED ?? "").trim().toLowerCase() === "true";
  const walletBillingMode: "enabled" | "disabled" = walletBillingEnabled
    ? "enabled"
    : "disabled";
  const legacyExecutionBudgetMode: "bypass" | "enforce" =
    (input.env.LEGACY_EXECUTION_BUDGET_MODE ?? "").trim().toLowerCase() === "bypass"
      ? "bypass"
      : "enforce";

  const rawBreakerMode = (input.env.TENANT_HARD_COST_BREAKER_MODE ?? "").trim().toLowerCase();
  const hardCostBreakerMode: "hard" | "soft_warn" =
    rawBreakerMode === "soft_warn" || rawBreakerMode === "soft" ? "soft_warn" : "hard";
  const hardCostBreakerActive = hardCostBreakerMode === "hard";

  const hourlyMicro =
    parsePositiveMicro(input.env.TENANT_HARD_HOURLY_MICROUSD_CAP) ??
    parsePositiveUsdMicro(input.env.TENANT_HARD_HOURLY_USD_CAP, DEFAULT_HARD_HOURLY_USD);
  const dailyMicro = Math.max(
    hourlyMicro,
    parsePositiveMicro(input.env.TENANT_HARD_DAILY_MICROUSD_CAP) ??
      parsePositiveUsdMicro(input.env.TENANT_HARD_DAILY_USD_CAP, DEFAULT_HARD_DAILY_USD),
  );
  const hardCostHourlyCapCny = microusdToCny(hourlyMicro, input.fxRateCnyPerUsd, 2);
  const hardCostDailyCapCny = microusdToCny(dailyMicro, input.fxRateCnyPerUsd, 2);

  const blockers: string[] = [];
  if (!hardCostBreakerActive) {
    blockers.push("单租户硬技术熔断阀当前处于软告警（soft_warn），切换钱包前请恢复 hard 模式。");
  }
  if (input.staleReservedCount > 0) {
    blockers.push(
      `存在 ${input.staleReservedCount} 条超 2 小时未结算预占（RESERVED）记录，请先清收后再切换预充值钱包。`,
    );
  }
  if (input.nullCostAiTraceCount > 0) {
    blockers.push(
      `窗口内存在 ${input.nullCostAiTraceCount} 条无单价记录的 AI 调用，请补齐模型价格表。`,
    );
  }
  if (input.driftAlert) {
    blockers.push(`引擎记账与网关实耗偏差超过 ${DEFAULT_DRIFT_THRESHOLD_PCT}% 阈值，请先完成核账。`);
  }

  const readyForWalletCutover = blockers.length === 0;
  const zhSummary = walletBillingEnabled
    ? `预充值积分钱包已启用；硬熔断阀上限 ${formatCny(hardCostHourlyCapCny, 2)}/时、${formatCny(hardCostDailyCapCny, 2)}/日。`
    : readyForWalletCutover
      ? `钱包当前处于关闭（只读观测）状态，各项对账与熔断前置条件已就绪（硬上限 ${formatCny(hardCostHourlyCapCny, 2)}/时、${formatCny(hardCostDailyCapCny, 2)}/日），经审批后可开启 WALLET_BILLING_ENABLED。`
      : `钱包当前处于关闭状态，尚有 ${blockers.length} 项切换阻塞待处理（硬上限 ${formatCny(hardCostHourlyCapCny, 2)}/时、${formatCny(hardCostDailyCapCny, 2)}/日）。`;

  return {
    walletBillingMode,
    walletBillingEnabled,
    legacyExecutionBudgetMode,
    hardCostBreakerActive,
    hardCostBreakerMode,
    hardCostHourlyCapCny,
    hardCostDailyCapCny,
    staleReservedCount: input.staleReservedCount,
    nullCostAiTraceCount: input.nullCostAiTraceCount,
    readyForWalletCutover,
    blockers,
    zhSummary,
  };
}

@Injectable()
export class BillingReconciliationService {
  private readonly gatewayPort: GatewaySpendReconciliationPort;
  private readonly env: NodeJS.ProcessEnv;

  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(GATEWAY_SPEND_RECONCILIATION_PORT)
    gatewayPort?: GatewaySpendReconciliationPort,
    @Optional()
    @Inject(BILLING_RECONCILIATION_ENV)
    env?: NodeJS.ProcessEnv,
  ) {
    this.env = env ?? process.env;
    this.gatewayPort =
      gatewayPort ?? new HttpGatewaySpendReconciliationAdapter({ env: this.env });
  }

  async view(input: {
    workspaceId: string;
    from?: string;
    to?: string;
  }): Promise<BillingReconciliation> {
    if (input.from !== undefined && !DAY.test(input.from)) {
      throw new BillingReconciliationInputError("from 必须是 YYYY-MM-DD");
    }
    if (input.to !== undefined && !DAY.test(input.to)) {
      throw new BillingReconciliationInputError("to 必须是 YYYY-MM-DD");
    }
    const from = input.from ? new Date(`${input.from}T00:00:00.000Z`) : null;
    const to = input.to ? new Date(`${input.to}T23:59:59.999Z`) : null;
    const fxRateCnyPerUsd = resolveCnyPerUsd(this.env);

    const [ledgerData, gatewayResult] = await Promise.all([
      this.queryLedgerData(input.workspaceId, from, to),
      this.gatewayPort.fetchActualSpend({
        workspaceId: input.workspaceId,
        from: input.from ?? null,
        to: input.to ?? null,
        fxRateCnyPerUsd,
      }),
    ]);

    const { aiTraceRow, usageRows, settleRows, envelope } = ledgerData;
    const aiTraceMicrousd = Math.round((aiTraceRow?.cost_usd ?? 0) * 1e6);
    const aiTraceCostCny = microusdToCny(aiTraceMicrousd, fxRateCnyPerUsd, 4);

    const byResourceType = usageRows.map((row) => {
      const microusd = Math.round(row.cost_usd * 1e6);
      return {
        resourceType: row.resource_type,
        rows: row.row_count,
        microusd,
        cny: microusdToCny(microusd, fxRateCnyPerUsd, 4),
      };
    });
    const usageMicrousd = byResourceType.reduce((sum, row) => sum + row.microusd, 0);
    const usageLedgerCostCny = microusdToCny(usageMicrousd, fxRateCnyPerUsd, 4);

    const byPurpose = settleRows
      .map((row) => {
        const settledMicrousd = Number(row.settled);
        return {
          purpose: row.purpose,
          settledMicrousd,
          settledCny: microusdToCny(settledMicrousd, fxRateCnyPerUsd, 4),
        };
      })
      .filter((row) => row.settledMicrousd !== 0);
    const settledMicrousd = byPurpose.reduce((sum, row) => sum + row.settledMicrousd, 0);
    const selfHostedExcludedMicrousd = settleRows.reduce(
      (sum, row) => sum + Number(row.self_hosted_settled ?? 0n),
      0,
    );
    const externalSettledMicrousd = Math.max(0, settledMicrousd - selfHostedExcludedMicrousd);
    const inFlightMicrousd = settleRows.reduce((sum, row) => sum + Number(row.in_flight), 0);
    const staleReservedCount = settleRows.reduce(
      (sum, row) => sum + Number(row.stale_reserved_count ?? 0),
      0,
    );

    const cap = Number(envelope?.cap_microusd ?? 0n);
    const charged = Number(envelope?.charged_microusd ?? 0n);
    const reserved = Number(envelope?.reserved_microusd ?? 0n);
    const remaining = cap - charged;

    const deltas = reconcileThreeLedgers({
      aiTraceMicrousd,
      usageMicrousd,
      settledMicrousd,
      externalSettledMicrousd,
    });
    const variance = computeGatewayVariance({
      aiTraceCostCny,
      gatewaySource: gatewayResult.source,
      gatewayActualCostCny: gatewayResult.actualCostCny,
    });
    const walletReadiness = evaluateWalletBillingReadiness({
      env: this.env,
      fxRateCnyPerUsd,
      staleReservedCount,
      nullCostAiTraceCount: aiTraceRow?.null_cost_rows ?? 0,
      driftAlert: variance.driftAlert,
    });

    return {
      from: input.from ?? null,
      to: input.to ?? null,
      aiTrace: {
        rowCount: aiTraceRow?.row_count ?? 0,
        nullCostRowCount: aiTraceRow?.null_cost_rows ?? 0,
        totalMicrousd: aiTraceMicrousd,
        totalCny: aiTraceCostCny,
      },
      usage: {
        totalMicrousd: usageMicrousd,
        totalCny: usageLedgerCostCny,
        byResourceType,
      },
      settled: {
        settledMicrousd,
        settledCny: microusdToCny(settledMicrousd, fxRateCnyPerUsd, 4),
        externalSettledMicrousd,
        externalSettledCny: microusdToCny(externalSettledMicrousd, fxRateCnyPerUsd, 4),
        selfHostedExcludedMicrousd,
        selfHostedExcludedCny: microusdToCny(selfHostedExcludedMicrousd, fxRateCnyPerUsd, 4),
        inFlightMicrousd,
        inFlightCny: microusdToCny(inFlightMicrousd, fxRateCnyPerUsd, 4),
        byPurpose,
      },
      envelope: {
        openAccounts: envelope?.open_accounts ?? 0,
        authorizedCapMicrousd: cap,
        authorizedCapCny: microusdToCny(cap, fxRateCnyPerUsd, 4),
        chargedMicrousd: charged,
        chargedCny: microusdToCny(charged, fxRateCnyPerUsd, 4),
        reservedMicrousd: reserved,
        reservedCny: microusdToCny(reserved, fxRateCnyPerUsd, 4),
        remainingMicrousd: remaining,
        remainingCny: microusdToCny(remaining, fxRateCnyPerUsd, 4),
        lifetimeCumulative: true,
      },
      deltaAiTraceMinusUsageMicrousd: deltas.deltaAiTraceMinusUsageMicrousd,
      deltaUsageMinusSettledMicrousd: deltas.deltaUsageMinusSettledMicrousd,
      deltaUsageMinusExternalSettledMicrousd: deltas.deltaUsageMinusExternalSettledMicrousd,
      fxRateCnyPerUsd,
      aiTraceCostCny,
      usageLedgerCostCny,
      externalSettledCostCny: microusdToCny(externalSettledMicrousd, fxRateCnyPerUsd, 4),
      gatewaySource: gatewayResult.source,
      gatewayActualCostCny: gatewayResult.actualCostCny,
      gatewayActualCostMicrousd: gatewayResult.actualCostMicrousd,
      gatewayNote: gatewayResult.note,
      varianceCny: variance.varianceCny,
      variancePct: variance.variancePct,
      driftThresholdPct: variance.driftThresholdPct,
      driftAlert: variance.driftAlert,
      driftAlertReason: variance.driftAlertReason,
      internalLedgerVarianceCny: roundCny(aiTraceCostCny - usageLedgerCostCny, 4),
      walletReadiness,
      sources: {
        aiTraceTable: "ai_trace",
        usageTable: "usage_ledger",
        settleTable: "tool_budget_operation",
        balanceTable: "tool_budget_account",
        note: `所有展示金额已按汇率 1:${fxRateCnyPerUsd} 换算为人民币（¥）；自托管免费工具（crawl4ai 等）已从外部实耗单独剔除；客户预充值积分钱包真值在 gain-saas 计费侧。`,
      },
    };
  }

  private async queryLedgerData(workspaceId: string, from: Date | null, to: Date | null) {
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const [aiTraceRow] = await tx.$queryRaw<
        Array<{ row_count: number; null_cost_rows: number; cost_usd: number }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS row_count,
          COUNT(*) FILTER (WHERE cost_usd IS NULL)::int AS null_cost_rows,
          COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd
        FROM ai_trace
        WHERE workspace_id = ${workspaceId}::uuid
          AND (${from}::timestamptz IS NULL OR created_at >= ${from}::timestamptz)
          AND (${to}::timestamptz IS NULL OR created_at <= ${to}::timestamptz)
      `);

      const usageRows = await tx.$queryRaw<
        Array<{ resource_type: string; row_count: number; cost_usd: number }>
      >(Prisma.sql`
        SELECT resource_type, COUNT(*)::int AS row_count, COALESCE(SUM(cost_usd), 0)::float8 AS cost_usd
        FROM usage_ledger
        WHERE workspace_id = ${workspaceId}::uuid
          AND (${from}::timestamptz IS NULL OR created_at >= ${from}::timestamptz)
          AND (${to}::timestamptz IS NULL OR created_at <= ${to}::timestamptz)
        GROUP BY 1
        ORDER BY 1
      `);

      const settleRows = await tx.$queryRaw<
        Array<{
          purpose: string;
          settled: bigint;
          self_hosted_settled: bigint;
          in_flight: bigint;
          stale_reserved_count?: number;
        }>
      >(Prisma.sql`
        SELECT
          COALESCE(a.purpose::text, 'unknown') AS purpose,
          COALESCE(SUM(
            CASE
              WHEN o.status IN ('SETTLED', 'RESULT_UNKNOWN')
                AND (${from}::timestamptz IS NULL OR o.settled_at >= ${from}::timestamptz)
                AND (${to}::timestamptz IS NULL OR o.settled_at <= ${to}::timestamptz)
              THEN CASE
                WHEN o.amount_unit = 'microusd'
                  THEN COALESCE(o.charged_microusd, o.reserved_microusd, 0)
                ELSE COALESCE(o.charged_cents, o.reserved_cents, 0) * 10000
              END
              ELSE 0
            END
          ), 0)::bigint AS settled,
          COALESCE(SUM(
            CASE
              WHEN o.status IN ('SETTLED', 'RESULT_UNKNOWN')
                AND o.result_schema IN (
                  'crawl4ai-fetch/v1',
                  'crawl4ai-render/v1',
                  'social-fetch/v1',
                  'searxng-search/v1',
                  'http-get/v1',
                  'smtp-probe-verdict/v1'
                )
                AND (${from}::timestamptz IS NULL OR o.settled_at >= ${from}::timestamptz)
                AND (${to}::timestamptz IS NULL OR o.settled_at <= ${to}::timestamptz)
              THEN CASE
                WHEN o.amount_unit = 'microusd'
                  THEN COALESCE(o.charged_microusd, o.reserved_microusd, 0)
                ELSE COALESCE(o.charged_cents, o.reserved_cents, 0) * 10000
              END
              ELSE 0
            END
          ), 0)::bigint AS self_hosted_settled,
          COALESCE(SUM(
            CASE
              WHEN o.status = 'RESERVED'
                AND (${from}::timestamptz IS NULL OR o.created_at >= ${from}::timestamptz)
                AND (${to}::timestamptz IS NULL OR o.created_at <= ${to}::timestamptz)
              THEN CASE
                WHEN o.amount_unit = 'microusd' THEN COALESCE(o.reserved_microusd, 0)
                ELSE COALESCE(o.reserved_cents, 0) * 10000
              END
              ELSE 0
            END
          ), 0)::bigint AS in_flight,
          COUNT(*) FILTER (
            WHERE o.status = 'RESERVED'
              AND o.created_at < now() - interval '2 hours'
          )::int AS stale_reserved_count
        FROM tool_budget_operation o
        LEFT JOIN tool_budget_account acct
          ON acct.id = o.account_id AND acct.scope_key = o.scope_key
        LEFT JOIN execution_budget_authority a ON a.id = acct.authority_id
        WHERE o.scope_key = ${workspaceId}
        GROUP BY 1
        ORDER BY 1
      `);

      const [envelope] = await tx.$queryRaw<
        Array<{
          open_accounts: number;
          cap_microusd: bigint;
          charged_microusd: bigint;
          reserved_microusd: bigint;
        }>
      >(Prisma.sql`
        SELECT
          COUNT(*)::int AS open_accounts,
          COALESCE(SUM(COALESCE(authorized_cap_microusd, cap_cents * 10000)), 0)::bigint AS cap_microusd,
          COALESCE(SUM(charged_microusd), 0)::bigint AS charged_microusd,
          COALESCE(SUM(reserved_microusd), 0)::bigint AS reserved_microusd
        FROM tool_budget_account
        WHERE scope_key = ${workspaceId}
          AND closed_at IS NULL
      `);

      return { aiTraceRow, usageRows, settleRows, envelope };
    });
  }
}
