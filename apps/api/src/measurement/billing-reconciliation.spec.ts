import { describe, expect, it, vi } from "vitest";
import {
  BillingReconciliationInputError,
  BillingReconciliationService,
  SELF_HOSTED_FREE_RESULT_SCHEMAS,
  evaluateWalletBillingReadiness,
  reconcileSides,
  reconcileThreeLedgers,
} from "./billing-reconciliation";
import type { GatewaySpendReconciliationPort } from "./gateway-spend-reconciliation.port";
import type { PrismaService } from "../prisma/prisma.service";

const WORKSPACE_ID = "00000000-0000-4000-8000-000000000001";

function mockPrismaFourQueries(input?: {
  aiTrace?: { row_count: number; null_cost_rows: number; cost_usd: number };
  usage?: Array<{ resource_type: string; row_count: number; cost_usd: number }>;
  settle?: Array<{
    purpose: string;
    settled: bigint;
    self_hosted_settled: bigint;
    in_flight: bigint;
    stale_reserved_count?: number;
  }>;
  envelope?: {
    open_accounts: number;
    cap_microusd: bigint;
    charged_microusd: bigint;
    reserved_microusd: bigint;
  };
}): PrismaService {
  const queryRaw = vi
    .fn()
    .mockResolvedValueOnce([
      input?.aiTrace ?? { row_count: 12, null_cost_rows: 0, cost_usd: 0.25 },
    ])
    .mockResolvedValueOnce(
      input?.usage ?? [{ resource_type: "ai_tokens", row_count: 12, cost_usd: 0.25 }],
    )
    .mockResolvedValueOnce(
      input?.settle ?? [
        {
          purpose: "discovery.run",
          settled: 280_000n,
          self_hosted_settled: 30_000n,
          in_flight: 10_000n,
          stale_reserved_count: 0,
        },
      ],
    )
    .mockResolvedValueOnce([
      input?.envelope ?? {
        open_accounts: 1,
        cap_microusd: 1_000_000n,
        charged_microusd: 280_000n,
        reserved_microusd: 10_000n,
      },
    ]);

  return {
    withWorkspace: vi.fn(
      async (_ws: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({ $queryRaw: queryRaw }),
    ),
  } as unknown as PrismaService;
}

describe("BillingReconciliationService (three-ledger + Wave 4 RMB gateway & wallet readiness)", () => {
  it("computes consistent deltas across ai_trace, usage_ledger, and external vs full settled ledgers", () => {
    expect(reconcileSides({ usageMicrousd: 120_000, settledMicrousd: 150_000 })).toEqual({
      deltaMicrousd: -30_000,
    });
    expect(
      reconcileThreeLedgers({
        aiTraceMicrousd: 120_000,
        usageMicrousd: 120_000,
        settledMicrousd: 150_000,
        externalSettledMicrousd: 120_000,
      }),
    ).toEqual({
      deltaUsageMinusSettledMicrousd: -30_000,
      deltaAiTraceMinusUsageMicrousd: 0,
      deltaUsageMinusExternalSettledMicrousd: 0,
    });
  });

  it("rejects malformed date bounds", async () => {
    const service = new BillingReconciliationService({} as PrismaService);
    await expect(
      service.view({ workspaceId: WORKSPACE_ID, from: "2026/11/01" }),
    ).rejects.toBeInstanceOf(BillingReconciliationInputError);
    await expect(
      service.view({ workspaceId: WORKSPACE_ID, to: "not-a-date" }),
    ).rejects.toBeInstanceOf(BillingReconciliationInputError);
  });

  it("reconciles three ledgers with RMB ¥ totals, unconfigured gateway graceful fallback, and readyForWalletCutover", async () => {
    const prisma = mockPrismaFourQueries();
    const service = new BillingReconciliationService(prisma, undefined, {
      CNY_PER_USD: "7.3",
      WALLET_BILLING_ENABLED: "false",
      LEGACY_EXECUTION_BUDGET_MODE: "bypass",
      TENANT_HARD_COST_BREAKER_MODE: "hard",
    });

    const report = await service.view({
      workspaceId: WORKSPACE_ID,
      from: "2026-11-01",
      to: "2026-11-29",
    });

    expect(SELF_HOSTED_FREE_RESULT_SCHEMAS).toContain("crawl4ai-fetch/v1");
    expect(SELF_HOSTED_FREE_RESULT_SCHEMAS).toContain("crawl4ai-render/v1");
    expect(report).toMatchObject({
      from: "2026-11-01",
      to: "2026-11-29",
      fxRateCnyPerUsd: 7.3,
      aiTraceCostCny: 1.825,
      usageLedgerCostCny: 1.825,
      externalSettledCostCny: 1.825,
      gatewaySource: "unconfigured",
      gatewayActualCostCny: null,
      varianceCny: null,
      variancePct: null,
      driftThresholdPct: 15,
      driftAlert: false,
      internalLedgerVarianceCny: 0,
      aiTrace: {
        rowCount: 12,
        nullCostRowCount: 0,
        totalMicrousd: 250_000,
        totalCny: 1.825,
      },
      usage: {
        totalMicrousd: 250_000,
        totalCny: 1.825,
      },
      settled: {
        settledMicrousd: 280_000,
        settledCny: 2.044,
        externalSettledMicrousd: 250_000,
        externalSettledCny: 1.825,
        selfHostedExcludedMicrousd: 30_000,
        selfHostedExcludedCny: 0.219,
        inFlightMicrousd: 10_000,
        inFlightCny: 0.073,
      },
      deltaAiTraceMinusUsageMicrousd: 0,
      deltaUsageMinusSettledMicrousd: -30_000,
      deltaUsageMinusExternalSettledMicrousd: 0,
      walletReadiness: {
        walletBillingMode: "disabled",
        walletBillingEnabled: false,
        legacyExecutionBudgetMode: "bypass",
        hardCostBreakerActive: true,
        hardCostBreakerMode: "hard",
        hardCostHourlyCapCny: 182.5,
        hardCostDailyCapCny: 730,
        staleReservedCount: 0,
        nullCostAiTraceCount: 0,
        readyForWalletCutover: true,
        blockers: [],
      },
    });

    // Strict RMB user-facing copy guarantee: zero '$' USD in serialized output
    const serialized = JSON.stringify(report);
    expect(serialized).not.toContain("$");
    expect(serialized).toContain("¥");
  });

  it("raises driftAlert and blocks wallet cutover when live new-api spend deviates >15% or stale RESERVED exists", async () => {
    const prisma = mockPrismaFourQueries({
      aiTrace: { row_count: 50, null_cost_rows: 1, cost_usd: 1.0 },
      settle: [
        {
          purpose: "discovery.run",
          settled: 1_000_000n,
          self_hosted_settled: 0n,
          in_flight: 50_000n,
          stale_reserved_count: 17,
        },
      ],
    });

    const gatewayPort: GatewaySpendReconciliationPort = {
      fetchActualSpend: vi.fn().mockResolvedValue({
        source: "live",
        actualCostMicrousd: 700_000,
        actualCostCny: 5.11,
        note: "已实时拉取 new-api 只读消费对账数据（实际耗费 ¥5.1100）。",
      }),
    };

    const service = new BillingReconciliationService(prisma, gatewayPort, {
      CNY_PER_USD: "7.3",
      WALLET_BILLING_ENABLED: "false",
      TENANT_HARD_COST_BREAKER_MODE: "soft_warn",
    });

    const report = await service.view({ workspaceId: WORKSPACE_ID });
    expect(report.gatewaySource).toBe("live");
    expect(report.aiTraceCostCny).toBe(7.3);
    expect(report.gatewayActualCostCny).toBe(5.11);
    expect(report.varianceCny).toBe(2.19);
    expect(report.variancePct).toBeCloseTo(42.86, 1);
    expect(report.driftAlert).toBe(true);
    expect(report.driftAlertReason).toContain("¥7.3000");
    expect(report.driftAlertReason).not.toContain("$");

    expect(report.walletReadiness.hardCostBreakerActive).toBe(false);
    expect(report.walletReadiness.staleReservedCount).toBe(17);
    expect(report.walletReadiness.nullCostAiTraceCount).toBe(1);
    expect(report.walletReadiness.readyForWalletCutover).toBe(false);
    expect(report.walletReadiness.blockers).toHaveLength(4);
  });

  it("evaluates enabled wallet mode cleanly in evaluateWalletBillingReadiness", () => {
    const readiness = evaluateWalletBillingReadiness({
      env: {
        WALLET_BILLING_ENABLED: "true",
        TENANT_HARD_HOURLY_USD_CAP: "10",
        TENANT_HARD_DAILY_USD_CAP: "50",
      },
      fxRateCnyPerUsd: 7.2,
      staleReservedCount: 0,
      nullCostAiTraceCount: 0,
      driftAlert: false,
    });
    expect(readiness.walletBillingMode).toBe("enabled");
    expect(readiness.walletBillingEnabled).toBe(true);
    expect(readiness.hardCostHourlyCapCny).toBe(72);
    expect(readiness.hardCostDailyCapCny).toBe(360);
    expect(readiness.readyForWalletCutover).toBe(true);
    expect(readiness.zhSummary).toContain("¥72.00");
    expect(readiness.zhSummary).not.toContain("$");
  });
});
