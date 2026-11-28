import "reflect-metadata";
import { settlementReadbackConfigured } from "../runtime/settlement-readback-config";
import "dotenv/config";
import { resolve } from "node:path";
import { Runtime, Worker } from "@temporalio/worker";
import { DETERMINISTIC_LEDGER_FAILURE_INTERCEPTORS } from "./deterministic-ledger-failure.interceptor";
import { workerIdentity } from "./worker-composition";
import { enforceJudgeModelRouting } from "../ai-tasks/task-registry";
import { createRuntimeMachineTokenClient } from "../platform-authority/machine-token-runtime";
import {
  bindNativeMachineCredential,
  connectNativeMachine,
} from "./native-machine-connection";
import { PrismaClient } from "@prisma/client";
import { PrismaService } from "../prisma/prisma.service";
import { ModelProviderRegistry } from "../model-gateway/model-provider.registry";
import { ModelRouter } from "../model-gateway/model-router";
import { RouterModelGateway } from "../model-gateway/router-model-gateway";
import { buildGatewayProvider } from "../model-gateway/model-providers.config";
import { AiTraceSink } from "../model-gateway/ai-trace.sink";
import { createPrismaTenantDailyCostReader, TenantDailyCostBreaker } from "../model-gateway/tenant-daily-cost-breaker";
import { attachAuxiliaryCustomerWorkers, resolveCustomerWorkerRuntimeSpec } from "./worker-tenant-runtime";
import { createWorkspaceBudgetStore } from "../execution-budget/legacy-execution-budget-mode";
import { createUnderstandingActivities } from "./understanding.activities";
import { createCampaignPlanningActivities } from "./campaign-planning.activities";
import { BUILTIN_SKILLS } from "../skills/generated/builtin-skill-catalog";
import { BUILTIN_PACKS } from "../skills/packs/generated/builtin-pack-catalog";
import { BUILTIN_AGENTS } from "../agents/agent-catalog";
import { SANCTIONS_SOURCE_SEEDS } from "../sanctions/sanctions-seed";
import {
  assertScopedDatabasePrincipal,
  CUSTOMER_WORKER_OPS_DATABASE_ROLE,
  inspectScopedDatabaseUrl,
} from "../runtime/scoped-database-principal";
import {
  DEFAULT_EXPECTED_PROVIDER_KEYS,
  verifyPlatformCatalogsReadOnly,
} from "../runtime/platform-catalog-verification";
import { createDbSkillResolver } from "../skills/skill-resolver";
import { PrismaSkillRegistryStore } from "../skills/skill-registry.store";
import { createDbAgentResolver } from "../agents/agent-resolver";
import { PrismaAgentRegistryStore } from "../agents/agent-registry.store";
import { PrismaAgentDecisionTraceStore } from "../agents/agent-decision-trace.store";
import { createDiscoveryActivities } from "./discovery.activities";
import { createRun2Activities } from "./discovery.run2.activities";
import { createRun2PipelineActivities } from "./discovery.run2.pipeline.activities";
import { createPrismaUrlContentCache, type UrlContentCacheDb } from "../adapters/url-content-cache";
import { createSharedFactsHookFromEnv } from "../discovery/streaming/shared-facts-hook";
import { createStreamingDiscoveryActivities } from "./discovery.streaming.activities";
import { createDiscoveryV3WorkerActivities } from "./discovery-v3.worker-activities";
import { createNativeDiscoveryV3Executor } from "./discovery-v3-native-executor";
import { configureDiscoveryV3GatewayWorker } from "./discovery-v3-gateway-reconciliation";
import { prismaDiscoveryRunLeaseReader } from "./discovery-run-lease";
import { createRawSourceActivities } from "./raw-source.activities";
import { createToolBudgetReconciliationActivities } from "./tool-budget-reconciliation.activities";
import { createQualifyActivities } from "./qualify.activities";
import { createRejudgeActivities } from "./rejudge.activities";
import { createBacklogActivities } from "./backlog.activities";
import { createContactReverifyActivities } from "./contact-reverify.activities";
import { createContactWeeklyReportActivities } from "./contact-weekly-report.activities";
import { createDomainResolutionActivities } from "./domain-resolution.activities";
import { createRecallAuditActivities } from "./recall-audit.activities";
import { createExternalIntentActivities } from "./external-intent.activities";
import { createDeletionActivities } from "./deletion.activities";
import { createPersonalArtifactCleanupActivities } from "./personal-artifact-cleanup.activities";
import { PersonalArtifactCleanupService } from "../durable-results/artifact/personal-artifact-cleanup.contract";
import {
  personalArtifactCleanupPersistence,
  PrismaPersonalArtifactCleanupCommandRepository,
} from "../durable-results/artifact/personal-artifact-cleanup.repository";
import { createPersonalArtifactCleanupRuntime } from "../durable-results/artifact/personal-artifact-cleanup.runtime";
import { loadSiteBuilderWorkerActivities } from "./site-builder-worker-runtime";
import { createSellerDocumentActivities } from "../seller-knowledge/seller-document.activities";
import { SellerDocumentClaimsService } from "../seller-knowledge/seller-document-claims.service";
import { SellerDocumentsStorage } from "../seller-knowledge/seller-documents.storage";
import {
  costReconciliationCatalogCoversRoutes,
  createSiteBuildCostReconciliationCatalogFromEnv,
  createSiteBuildSettlementReadbackRuntimeFromEnv,
} from "../site-builder/site-build-cost-reconciliation-resolver";
import {
  resolveTaskRoute,
  SITE_BUILDER_GENERATIVE_TASK_IDS,
} from "../site-builder/agents/task-routes";
import { createMeasurementActivities } from "./measurement.activities";
import { SanctionsScreeningService } from "../sanctions/sanctions-screening.service";
import { EmbeddingsClient } from "../infra-clients/embeddings.client";
import { DoclingClient } from "../infra-clients/docling.client";
import { StorageService } from "../infra-clients/storage.service";
import { DiscoveryProviderRegistry } from "../discovery/provider.registry";
import { sourcePolicyReaderFrom } from "../tools/tool-broker.factory";
import { createWorkerContactEnrichmentSafety } from "../enrichment/safety/contact-enrichment-safety.composition";
import { TaxonomyResolver } from "../discovery/taxonomy-resolver";
import { UNDERSTANDING_TASK_QUEUE } from "./understanding.constants";
import { SiteBuildCostLedger } from "../site-builder/site-build-cost-ledger";
import { createSiteBuildProviderWireDatabaseFromEnv } from "../site-builder/site-build-provider-wire.database";
import { createWorkspacePurgeActivities } from "./workspace-purge.activities";
import { createDataExportActivities } from "./data-export.activities";
import { isSiteBuilderEnabled } from "../runtime/site-builder-feature-flag";
import { startLangfuseRuntimeTelemetry } from "../model-runtime";
import { resolveRuntimeSettings } from "../runtime/runtime-environment";
import { loadRuntimeReleaseIdentity } from "../runtime/runtime-release-identity";
import { inspectRuntimeAdmission } from "../runtime/runtime-admission";
import {
  assertMigrationCompatible,
  PrismaRuntimeProcessLeaseStore,
  RuntimeProcessLeaseService,
} from "../runtime/runtime-process-lease";
import {
  checkBrowserReadiness,
  checkGenericArtifactStorageReadiness,
  checkImagePipelineIsolationReadiness,
  checkModelGatewayReadiness,
  checkRedisReadiness,
  checkSiteBuildSettlementReadbackReadiness,
  rendererRuntimeIdentity,
} from "../runtime/managed-dependency-readiness";
import {
  createIdempotentWorkerShutdown,
  createWorkerCredentialFailure,
  startWorkerProcessSignalCoordinator,
  startWorkerLeaseHeartbeat,
} from "../runtime/worker-lease-heartbeat";
import { waitForWorkerQueueAdmission } from "../runtime/worker-queue-admission";
import {
  migrationCheckFailure,
  selectWorkerDependencyAdmission,
  waitForWorkerDependencyAdmission,
} from "../runtime/worker-dependency-admission";
import { startWorkerDependencyHeartbeat } from "../runtime/worker-dependency-heartbeat";
import { startHttpCacheMaintenance } from "../runtime/http-cache-maintenance";
import {
  configureLlmResultCache,
  createPrismaLlmResultCache,
} from "../model-runtime/llm-result-cache";
import {
  WORKER_SHUTDOWN_OPTIONS,
  armWorkerExitDeadline,
  armWorkerLeaseLossDeadline,
  holdWorkerNotReadyBounded,
} from "../runtime/worker-shutdown-policy";
import { workerConcurrencyOptions } from "./worker-concurrency";
import {
  devFastLaneWorkerLane,
  resolveDevFastLane,
  type DevFastLane,
} from "../runtime/dev-fast-lane";
import { runDevFastLaneWorker } from "./dev-fast-lane-worker";

function holdWorkerNotReady(
  code: string,
  leases?: RuntimeProcessLeaseService,
): Promise<never> {
  return holdWorkerNotReadyBounded({
    code,
    onTick: () => {
      void leases?.heartbeat("WORKER", "STARTING", UNDERSTANDING_TASK_QUEUE).catch(() => undefined);
    },
  });
}

function catalogVerificationErrorCode(error: unknown): string {
  return error instanceof Error && "code" in error && typeof error.code === "string" ? error.code : "PLATFORM_CATALOG_NOT_SEEDED";
}

async function admitSiteBuilderWorkerDependencies(
  siteBuilderEnabled: boolean,
  dependencyBlocked: (code: string) => void,
): Promise<StorageService | undefined> {
  if (!siteBuilderEnabled) return undefined;
  const siteBuilderStorage = new StorageService();
  await siteBuilderStorage.onModuleInit();
  await waitForWorkerDependencyAdmission({
    check: () => siteBuilderStorage.checkReadiness(),
    onBlocked: dependencyBlocked,
  });
  await waitForWorkerDependencyAdmission({
    check: () => checkSiteBuildSettlementReadbackReadiness(process.env),
    onBlocked: dependencyBlocked,
  });
  await waitForWorkerDependencyAdmission({
    check: () => checkBrowserReadiness(process.env),
    onBlocked: dependencyBlocked,
  });
  await waitForWorkerDependencyAdmission({
    check: () => checkImagePipelineIsolationReadiness(),
    onBlocked: dependencyBlocked,
  });
  return siteBuilderStorage;
}

function siteBuilderDependencyChecks(siteBuilderStorage: StorageService | undefined) {
  if (!siteBuilderStorage) return [];
  return [
    siteBuilderStorage.checkReadiness(),
    checkSiteBuildSettlementReadbackReadiness(process.env),
    checkBrowserReadiness(process.env),
    checkImagePipelineIsolationReadiness(),
  ];
}

/**
 * Standalone worker process (apps/worker-ai equivalent). Builds the deps it needs
 * directly — no Nest bootstrap — so it never starts HTTP or the relay.
 */
async function main(): Promise<void> {
  Runtime.install({ shutdownSignals: [] });
  const runtimeSettings = resolveRuntimeSettings(process.env);
  // 终判 judge 模型路由自检（P3 J03）：worker 是判定活动真正的执行者，
  // 受控模式下与 API 同样 fail-closed，不允许 flash 终判上线。
  enforceJudgeModelRouting({ mode: runtimeSettings.mode });
  let devFastLane: DevFastLane;
  try {
    devFastLane = resolveDevFastLane(runtimeSettings.mode, process.env);
  } catch (error) {
    // main().catch prints only a generic line; name the refused variable first.
    console.error(
      `[worker] ${error instanceof Error ? error.message : String(error)}`,
    );
    throw error;
  }
  const releaseIdentity = await loadRuntimeReleaseIdentity({
    mode: runtimeSettings.mode,
    artifactRoot: resolve(__dirname, ".."),
    env: process.env,
    devFastLane,
  });
  const admission = inspectRuntimeAdmission(
    runtimeSettings,
    process.env,
    releaseIdentity,
    "WORKER",
  );
  // Development fast lane: an unattested source build whose only failed check
  // is the missing receipt serves the lane queue instead (dev-fast-lane.ts).
  // Every other process, including an attested one with the switch set,
  // continues on the unchanged managed path below.
  const lane = devFastLaneWorkerLane(devFastLane, releaseIdentity, admission);
  if (lane.active && devFastLane.enabled) {
    return runDevFastLaneWorker(devFastLane);
  }
  if (devFastLane.enabled) {
    console.warn(
      "[worker] RUNTIME_DEV_FAST_LANE_WORKSPACE_ID is set but this process is not the fast-lane worker (attested build, or admission fails beyond the missing receipt); it keeps the managed path",
    );
  }
  if (!admission.admitted) {
    const failed = Object.entries(admission.checks)
      .filter(([, check]) => check.status === "failed")
      .map(([name, check]) => `${name}:${check.code ?? "FAILED"}`)
      .join(",");
    await holdWorkerNotReady(failed || "RUNTIME_ADMISSION_FAILED");
  }

  const runtimeTelemetry = await startLangfuseRuntimeTelemetry();
  const prisma = new PrismaService();
  // PR-B：llm_extraction_cache 端口注入（env ACQ_LLM_CACHE=off 时运行时自行旁路）
  // 与页面缓存过期清理（启动即清一轮，之后每 6h）。
  configureLlmResultCache(createPrismaLlmResultCache(prisma));
  startHttpCacheMaintenance(prisma);
  const configuredProviderWireDatabase = (() => {
    try {
      return createSiteBuildProviderWireDatabaseFromEnv(
        process.env,
        undefined,
        releaseIdentity.attested
          ? releaseIdentity.migration_revision
          : undefined,
      );
    } catch {
      return undefined;
    }
  })();
  if (!configuredProviderWireDatabase) {
    await runtimeTelemetry.shutdown();
    return holdWorkerNotReady("SITE_BUILD_PROVIDER_WIRE_DATABASE_UNAVAILABLE");
  }
  const providerWireDatabase = configuredProviderWireDatabase;
  await waitForWorkerDependencyAdmission({
    check: async () => {
      const appDatabaseReadiness = await prisma.reconnect();
      if (appDatabaseReadiness.status !== "ready") {
        return { status: "failed", code: appDatabaseReadiness.code } as const;
      }
      try {
        await assertMigrationCompatible(prisma, releaseIdentity);
        return { status: "ok" } as const;
      } catch {
        return {
          status: "failed",
          code: "MIGRATION_REVISION_MISMATCH",
        } as const;
      }
    },
    onBlocked: (code) =>
      console.error(
        `[worker] not ready: ${code}; Temporal polling remains disabled`,
      ),
  });
  const runtimeLeaseStore = new PrismaRuntimeProcessLeaseStore(prisma, {
    roles: ["WORKER"],
  });
  const runtimeLeases = new RuntimeProcessLeaseService(runtimeLeaseStore, {
    identity: releaseIdentity,
  });
  const controlledSignals = startWorkerProcessSignalCoordinator({
    leases: runtimeLeases,
    taskQueue: UNDERSTANDING_TASK_QUEUE,
    onDrainLeaseFailure: () =>
      console.error(
        "[worker] draining lease unavailable; process exit continues fail-closed",
      ),
    terminalizeUncertainRegistration: () =>
      runtimeLeases.terminalize("WORKER", UNDERSTANDING_TASK_QUEUE),
    onEarlyCleanup: async () => {
      await runtimeTelemetry.shutdown().catch(() => undefined);
      await providerWireDatabase.disconnect().catch(() => undefined);
      await runtimeLeaseStore.disconnectWriters().catch(() => undefined);
      await prisma.$disconnect().catch(() => undefined);
    },
    onEarlyExit: (signal) => {
      process.kill(process.pid, signal);
    },
  });
  try {
    await controlledSignals.registered;
  } catch {
    await runtimeTelemetry.shutdown();
    await holdWorkerNotReady("RUNTIME_PROCESS_LEASE_PUBLISH_UNAVAILABLE");
  }
  const startingHeartbeat = setInterval(() => {
    void runtimeLeases
      .heartbeat("WORKER", "STARTING", UNDERSTANDING_TASK_QUEUE)
      .catch(() => undefined);
  }, 10_000);
  startingHeartbeat.unref();
  await waitForWorkerQueueAdmission({
    leases: runtimeLeases,
    taskQueue: UNDERSTANDING_TASK_QUEUE,
    onBlocked: (code) =>
      console.error(
        `[worker] not ready: ${code}; Temporal polling remains disabled`,
      ),
  });
  await waitForWorkerDependencyAdmission({
    check: () => providerWireDatabase.checkReadiness(),
    onBlocked: (code) =>
      console.error(
        `[worker] not ready: ${code}; Temporal polling remains disabled`,
      ),
  });
  const costLedger = new SiteBuildCostLedger(prisma, {
    providerWireDatabase,
  });
  const siteBuilderEnabled = isSiteBuilderEnabled(process.env);
  const dependencyBlocked = (code: string): void =>
    console.error(
      `[worker] not ready: ${code}; Temporal polling remains disabled`,
    );
  const siteBuilderStorage = await admitSiteBuilderWorkerDependencies(
    siteBuilderEnabled,
    dependencyBlocked,
  );
  await waitForWorkerDependencyAdmission({
    check: () => checkGenericArtifactStorageReadiness(process.env),
    onBlocked: dependencyBlocked,
  });
  await waitForWorkerDependencyAdmission({
    check: () => checkRedisReadiness(process.env),
    onBlocked: dependencyBlocked,
  });
  await waitForWorkerDependencyAdmission({
    check: () => checkModelGatewayReadiness(process.env),
    onBlocked: dependencyBlocked,
  });
  const personalArtifactCleanupRuntime = await (async () => {
    try {
      return createPersonalArtifactCleanupRuntime(process.env);
    } catch {
      await runtimeTelemetry.shutdown();
      return holdWorkerNotReady(
        "PERSONAL_ARTIFACT_CLEANUP_CONFIG_INVALID",
        runtimeLeases,
      );
    }
  })();
  const personalArtifactCleanupService = new PersonalArtifactCleanupService(
    new PrismaPersonalArtifactCleanupCommandRepository(
      personalArtifactCleanupPersistence(prisma),
    ),
    personalArtifactCleanupRuntime.port,
  );
  await waitForWorkerDependencyAdmission({
    check: () => personalArtifactCleanupRuntime.checkReadiness(),
    onBlocked: dependencyBlocked,
  });
  const rendererBuildIdentity = siteBuilderEnabled
    ? rendererRuntimeIdentity(releaseIdentity)
    : undefined;

  // 专用受限跨租户扫描/维护连接（CUSTOMER_WORKER_OPS_DATABASE_URL → runtime_customer_worker_ops，
  // NOSUPERUSER NOBYPASSRLS）：仅覆盖 ExternalIntent / SiteBuilder KB+reconcile / ReleaseMaintenance /
  // ContactReverify / ContactWeeklyReport / MeasurementRollup；绝不持有 superuser 或 outbox/budget 权限。
  // 租户数据读写仍走 withWorkspace（app_user）。
  const workerOpsCheck = inspectScopedDatabaseUrl(
    "CUSTOMER_WORKER_OPS_DATABASE_URL",
    process.env.CUSTOMER_WORKER_OPS_DATABASE_URL,
  );
  if (workerOpsCheck.status !== "ok") {
    clearInterval(startingHeartbeat);
    personalArtifactCleanupRuntime.destroy();
    await providerWireDatabase.disconnect().catch(() => undefined);
    await runtimeTelemetry.shutdown();
    return holdWorkerNotReady(workerOpsCheck.code, runtimeLeases);
  }
  const workerOpsDb = new PrismaClient({
    datasourceUrl: process.env.CUSTOMER_WORKER_OPS_DATABASE_URL,
  });
  const holdPlatformNotReady = async (code: string): Promise<never> => {
    clearInterval(startingHeartbeat);
    personalArtifactCleanupRuntime.destroy();
    await providerWireDatabase.disconnect().catch(() => undefined);
    await workerOpsDb.$disconnect().catch(() => undefined);
    await runtimeTelemetry.shutdown();
    return holdWorkerNotReady(code, runtimeLeases);
  };
  try {
    await workerOpsDb.$connect();
    await assertScopedDatabasePrincipal(
      workerOpsDb,
      CUSTOMER_WORKER_OPS_DATABASE_ROLE,
      "worker",
    );
  } catch (error) {
    console.error("[worker] customer worker ops principal check failed:", error);
    await holdPlatformNotReady("CUSTOMER_WORKER_OPS_DATABASE_UNAVAILABLE");
  }
  const budgetStore = createWorkspaceBudgetStore(prisma);
  // 部署期已通过 seed-platform-catalogs 写入平台目录；worker 启动只经 app_user 做只读就绪校验。
  try {
    const catalogSummary = await verifyPlatformCatalogsReadOnly(prisma, {
      requireJurisdictionPolicy: true,
      expectedProviderKeys: DEFAULT_EXPECTED_PROVIDER_KEYS,
      expectedSanctionsKeys: SANCTIONS_SOURCE_SEEDS.map((s) => s.key),
      expectedSkillVersions: BUILTIN_SKILLS.map((s) => ({
        skillKey: s.manifest.platform.skillKey,
        version: s.manifest.platform.version,
      })),
      expectedPackVersions: BUILTIN_PACKS.map((p) => ({
        packKey: p.manifest.packKey,
        version: p.manifest.version,
      })),
      expectedAgentKeys: BUILTIN_AGENTS.map((a) => a.agentKey),
    });
    console.log(
      `[worker] platform catalogs verified read-only (${JSON.stringify(catalogSummary)})`,
    );
  } catch (error) {
    console.error("[worker] platform catalog verification failed:", error);
    await holdPlatformNotReady(catalogVerificationErrorCode(error));
  }

  // Schedule provisioning is an independently authorized operator action.

  const registry = new ModelProviderRegistry();
  const gatewayProvider = buildGatewayProvider();
  if (gatewayProvider) registry.register(gatewayProvider);
  const gateway = new RouterModelGateway(
    new ModelRouter(registry),
    new AiTraceSink(prisma),
    budgetStore,
  );
  gateway.paidLedger = costLedger;
  gateway.dailyCostBreaker = new TenantDailyCostBreaker({ reader: createPrismaTenantDailyCostReader(prisma) });
  // S0 技能运行时：DB 解析器（ops 启停生效；解析结果写不可变快照）。
  const skillResolver = createDbSkillResolver(
    new PrismaSkillRegistryStore(prisma),
  );
  // M2 步 9b：agent 注册表解析器（fail-closed，30s 缓存）与决策轨迹（append-only、幂等）。
  const agentResolver = createDbAgentResolver(new PrismaAgentRegistryStore(prisma));
  const agentTraces = new PrismaAgentDecisionTraceStore(prisma);
  let costReconciliationCatalog: ReturnType<typeof createSiteBuildCostReconciliationCatalogFromEnv> | undefined;
  let settlementReadbackRuntime: ReturnType<typeof createSiteBuildSettlementReadbackRuntimeFromEnv> | undefined;
  let costReconciliationResolver: NonNullable<typeof settlementReadbackRuntime>["reconciliationResolver"] | undefined;
  if (settlementReadbackConfigured(process.env)) {
    costReconciliationCatalog =
      createSiteBuildCostReconciliationCatalogFromEnv();
    const activeSettlementRoutes = (() => {
      try {
        return SITE_BUILDER_GENERATIVE_TASK_IDS.flatMap((taskId) => {
          const route = resolveTaskRoute(taskId, process.env);
          return [route.primary, ...route.fallbacks].map((alias) =>
            Object.freeze({ taskId, alias, maxOutputTokens: route.maxTokens }),
          );
        });
      } catch {
        return undefined;
      }
    })();
    if (
      !activeSettlementRoutes ||
      !costReconciliationCatalogCoversRoutes(
        costReconciliationCatalog,
        activeSettlementRoutes,
      )
    ) {
      await holdPlatformNotReady(
        "SITE_BUILD_COST_RECONCILIATION_CATALOG_UNAVAILABLE",
      );
    }
    settlementReadbackRuntime =
      createSiteBuildSettlementReadbackRuntimeFromEnv(costLedger);
    if (!settlementReadbackRuntime) {
      return await holdPlatformNotReady(
        "SITE_BUILD_MODEL_SETTLEMENT_READBACK_UNAVAILABLE",
      );
    }
    costReconciliationResolver = settlementReadbackRuntime.reconciliationResolver;
  }
  gateway.costReconciliationCatalog = costReconciliationCatalog;
  gateway.settlementDerivationKeyring = settlementReadbackRuntime?.keyring;
  gateway.settlementReadbackResolver = settlementReadbackRuntime?.resolver;
  const discoveryV3Gateway = await configureDiscoveryV3GatewayWorker(prisma, gateway);

  // 收口②：**唯一执行闸门**——全部原始出网（搜索/抓取/结构化 API/SMTP）经同一个 ToolBroker
  // （allowedTools 白名单 + source_policy fail-closed + 预算 reserve-settle + 限流 + Trace）。
  const sourcePolicyReader = sourcePolicyReaderFrom(prisma);
  const safetyComposition = await createWorkerContactEnrichmentSafety({ prisma, budgetStore, costLedger, sourcePolicyReader });
  const broker = safetyComposition.broker;
  const taxonomy = new TaxonomyResolver(
    prisma,
    gateway,
    runtimeTelemetry.telemetry,
    budgetStore,
  ); // discovery + external-intent sweep 共享一实例
  // 第五门制裁筛查引擎（worker 侧）：qualify 活动 screen 公司名 + 刷新活动重建索引。手工构造（非 Nest DI）；
  // 平台表无 RLS、app_user 只读 → prisma 读即可。DISABLED（Phase 1 默认）→ 空索引 → not_screened，no-op。
  const sanctionsScreening = new SanctionsScreeningService(prisma);
  try {
    await sanctionsScreening.rebuildIndex();
    sanctionsScreening.startPeriodicRefresh();
  } catch {
    await holdPlatformNotReady("SANCTIONS_INDEX_UNAVAILABLE");
  }
  // prisma（app_user）给专利缓存读/enqueue 闭包（平台表无 RLS）——PATENT_SOURCE_MODE=cache 时零 BQ 字节读缓存。
  const providers = new DiscoveryProviderRegistry({
    gateway,
    broker,
    prisma,
    runtimeTelemetry: runtimeTelemetry.telemetry,
  });

  if (!releaseIdentity.attested)
    throw new Error("RUNTIME_RELEASE_IDENTITY_UNAVAILABLE");
  const dependencyCheck = (requireReady: boolean) => async () => {
    const queueIdentity = await runtimeLeases.inspectWorkerQueue(
      UNDERSTANDING_TASK_QUEUE,
      { requireReady },
    );
    if (queueIdentity.status !== "ok") return queueIdentity;
    const database = await prisma.reconnect();
    if (database.status !== "ready") {
      return { status: "failed", code: database.code } as const;
    }
    try {
      await assertMigrationCompatible(prisma, releaseIdentity);
    } catch (error) {
      // Only the deterministic revision mismatch drains at once; an
      // unreadable database stays on the consecutive-failure tolerance.
      return migrationCheckFailure(error, "WORKER_DATABASE_UNAVAILABLE");
    }
    const checks = await Promise.all([
      providerWireDatabase.checkReadiness(),
      checkGenericArtifactStorageReadiness(process.env),
      personalArtifactCleanupRuntime.checkReadiness(),
      checkRedisReadiness(process.env),
      checkModelGatewayReadiness(process.env),
      ...siteBuilderDependencyChecks(siteBuilderStorage),
    ]);
    return selectWorkerDependencyAdmission({
      hardChecks: checks,
      authorityCapabilities: [],
    });
  };
  // Same gate as the platform worker: after a restart the process waits here
  // (STARTING, no polling) until every dependency probe passes, so a drain
  // that outlives the restart recovers on its own instead of holding forever.
  await waitForWorkerDependencyAdmission({
    check: dependencyCheck(false),
    onBlocked: (code) =>
      console.error(
        `[worker] not ready: ${code}; Temporal polling remains disabled`,
      ),
  });
  const machine = await createRuntimeMachineTokenClient(
    "temporal-customer-worker",
    releaseIdentity.artifact_digest.replace(/^sha256:/, ""),
  );
  const workerRuntime = resolveCustomerWorkerRuntimeSpec(process.env);
  const connection = await connectNativeMachine(machine.client, workerRuntime.tlsEnv).catch(
    async () => holdPlatformNotReady("TEMPORAL_WORKER_CONNECTION_UNAVAILABLE"),
  );
  const primaryIdentity = workerIdentity(machine.subject, runtimeLeases.instanceId("WORKER"));
  const siteBuilderActivities =
    siteBuilderStorage && rendererBuildIdentity
      ? await loadSiteBuilderWorkerActivities({
          prisma,
          workerOpsDb,
          costLedger,
          costReconciliationResolver,
          gateway,
          runtimeTelemetry: runtimeTelemetry.telemetry,
          broker,
          siteBuilderStorage,
          rendererBuildIdentity,
        })
      : {};
  const sharedEmbeddings = new EmbeddingsClient();
  const streamingSharedFacts = createSharedFactsHookFromEnv(process.env, {
    pgReader: prisma,
    pgWriter: workerOpsDb,
    embeddings: sharedEmbeddings,
  });
  const sharedWorkerOptions = {
    connection,
    dataConverter: workerRuntime.dataConverter,
    // B2（F5）：确定性账本错误在活动边界标 nonRetryable + 每租户活动并发上限。
    interceptors: DETERMINISTIC_LEDGER_FAILURE_INTERCEPTORS,
    namespace: workerRuntime.namespace,
    workflowsPath: require.resolve("./customer-workflows"),
    ...workerConcurrencyOptions(),
    ...WORKER_SHUTDOWN_OPTIONS,
    activities: {
      ...createUnderstandingActivities({
        prisma,
        gateway,
        broker,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        budgetStore,
        skills: skillResolver,
      }),
      // M2.1 受限 Campaign 规划器（propose-only，影子期不执行任何动作）。
      ...createCampaignPlanningActivities({
        prisma,
        gateway,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        budgetStore,
        skills: skillResolver,
      }),
      ...createDiscoveryActivities({
        prisma,
        providers,
        gateway,
        taxonomy,
        broker,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        budgetStore,
        runLease: prismaDiscoveryRunLeaseReader(prisma),
        sweepDiscoveryV3Gateway: discoveryV3Gateway.sweep,
        skills: skillResolver,
        agentRuntime: { agents: agentResolver, traces: agentTraces },
      }),
      // Run 2.0（M0③）：快扫三段——规则预筛 / 批量粗判 / 临时候选物化。
      ...createRun2Activities({
        prisma,
        gateway,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        budgetStore,
        skills: skillResolver,
        agentRuntime: { agents: agentResolver, traces: agentTraces },
      }),
      // Run 2.0（M0④）：深挖单公司活动（画像/精判/信号/联系人 + job 状态写回）；Phase 2 方案 B 流式三段漏斗。
      ...createRun2PipelineActivities({ prisma, providers, gateway, broker, runtimeTelemetry: runtimeTelemetry.telemetry, budgetStore, skills: skillResolver, contactEnrichmentSafety: safetyComposition.service }),
      ...createStreamingDiscoveryActivities({ prisma, providers, gateway, broker, runtimeTelemetry: runtimeTelemetry.telemetry, budgetStore, sharedFactsHook: streamingSharedFacts, contactEnrichmentSafety: safetyComposition.service, urlContentCache: createPrismaUrlContentCache(prisma as unknown as UrlContentCacheDb) }),
      ...createDiscoveryV3WorkerActivities(prisma, createNativeDiscoveryV3Executor({
        prisma, providers, gateway, broker, runtimeTelemetry: runtimeTelemetry.telemetry,
      }), discoveryV3Gateway.reconcile),
      ...createRawSourceActivities({ prisma }),
      ...createQualifyActivities({ prisma, sanctionsScreening }),
      ...createRejudgeActivities({ prisma, providers, gateway, broker, runtimeTelemetry: runtimeTelemetry.telemetry, budgetStore, skills: skillResolver }),
      ...createBacklogActivities({
        prisma,
        providers,
        gateway,
        ownerDb: workerOpsDb,
        broker,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        budgetStore,
      }),
      // P1-19：联系人邮箱再验证（contact-reverify-sweep Schedule，注册即 paused；
      // 三重门不满足时活动零调用零成本）。broker 供 SMTP 兜底票（第二票）出网。
      ...createContactReverifyActivities({ prisma, ownerDb: workerOpsDb, broker }),
      ...createContactWeeklyReportActivities({ ownerDb: workerOpsDb }),
      // ch03 执行面 3b：域名解析 / 召回审计编排（env 门默认关——DOMAIN_RESOLUTION_WORKFLOW_ENABLED /
      // RECALL_AUDIT_WORKFLOW_ENABLED 未开时活动一律 fail closed，零调用零落库；不注册任何 schedule）。
      ...createDomainResolutionActivities({ prisma }),
      ...createRecallAuditActivities({ prisma }),
      // B4（F1）：未结预算操作清收（RESERVED 释放 / RESULT_UNKNOWN 保守结清）。
      ...createToolBudgetReconciliationActivities({ prisma }),
      // 外部源 intent sweep（TED 招标 + openFDA 510k 清关 → ACTIVE ICP 投影，externalIntentSweepWorkflow 调度）
      ...createExternalIntentActivities({
        prisma,
        taxonomy,
        ownerDb: workerOpsDb,
        broker,
        budgetStore,
      }),
      // 收口⑥ PR-B 删除编排（GDPR Art.17，on-demand：DeletionService 按 deletion_request 触发 deletionWorkflow）
      ...createDeletionActivities({ prisma }),
      ...createPersonalArtifactCleanupActivities({
        service: personalArtifactCleanupService,
      }),
      // 独立站建设（SITE_BUILDER_ENABLED=false 时零加载 site-builder.activities.ts 与重型图片管线）
      ...siteBuilderActivities,
      ...createSellerDocumentActivities({
        prisma,
        storage: new SellerDocumentsStorage(),
        docling: new DoclingClient(),
        embeddings: sharedEmbeddings,
        claims: new SellerDocumentClaimsService(prisma),
        gateway,
        runtimeTelemetry: runtimeTelemetry.telemetry,
      }),
      ...createMeasurementActivities({ ownerDb: workerOpsDb }),
      ...createWorkspacePurgeActivities({ prisma, siteBuilderStorage, personalArtifactCleanupPort: personalArtifactCleanupRuntime.port }),
      ...createDataExportActivities({ prisma }),
    },
  };
  const worker = await Worker.create({
    ...sharedWorkerOptions,
    dataConverter: { failureConverterPath: require.resolve("./diagnostic-failure-converter"), ...(typeof workerRuntime === "object" ? workerRuntime.payloadCodecOption : {}) },
    identity: primaryIdentity,
    taskQueue: workerRuntime.primaryTaskQueue,
  })
    .then((primary) => attachAuxiliaryCustomerWorkers(primary, sharedWorkerOptions, primaryIdentity, workerRuntime))
    .catch(async () => {
      await connection.close().catch(() => undefined);
      return holdPlatformNotReady("WORKER_INITIALIZATION_UNAVAILABLE");
    });

  console.log(
    `[worker] understanding worker up on task queue '${[workerRuntime.primaryTaskQueue, ...workerRuntime.auxiliaryTaskQueues].join(",")}'`,
  );
  clearInterval(startingHeartbeat);
  const workerShutdown = createIdempotentWorkerShutdown(worker, () =>
    console.error(
      "[worker] duplicate or invalid shutdown request was contained",
    ),
  );
  let exitCodeAfterDrain: 0 | 1 = 0;
  let leaseLostExitDeadline: ReturnType<typeof armWorkerExitDeadline> | undefined;
  const readyHeartbeat = await startWorkerLeaseHeartbeat({
    leases: runtimeLeases,
    worker: workerShutdown,
    taskQueue: UNDERSTANDING_TASK_QUEUE,
    onLeaseLost: () => {
      exitCodeAfterDrain = 1;
      leaseLostExitDeadline ??= armWorkerLeaseLossDeadline();
      console.error(
        "[worker] runtime lease lost; polling is shutting down and readiness is closed",
      );
    },
  });
  const credentialFailure = createWorkerCredentialFailure({
    role: "WORKER",
    leases: runtimeLeases,
    heartbeat: readyHeartbeat,
    worker: workerShutdown,
    taskQueue: UNDERSTANDING_TASK_QUEUE,
  });
  const stopCredentialBinding = bindNativeMachineCredential(
    machine.client,
    connection,
    credentialFailure.fail,
  );
  const dependencyHeartbeat = await startWorkerDependencyHeartbeat({
    check: dependencyCheck(true),
    leases: runtimeLeases,
    worker: workerShutdown,
    taskQueue: UNDERSTANDING_TASK_QUEUE,
    onBlocked: (code) =>
      console.error(
        `[worker] dependency became unavailable: ${code}; polling is shutting down`,
      ),
  });
  if (!dependencyHeartbeat.admitted) {
    readyHeartbeat.stop();
    await holdPlatformNotReady("WORKER_DEPENDENCY_UNAVAILABLE");
  }
  controlledSignals.attach({
    shutdown: workerShutdown,
    stopHeartbeats: () => {
      dependencyHeartbeat.stop();
      readyHeartbeat.stop();
    },
  });
  if (!credentialFailure.available())
    throw new Error("WORKER_MACHINE_CREDENTIAL_UNAVAILABLE");
  machine.client.currentToken();
  const runPromise = worker.run();
  workerShutdown.markRunning();
  try {
    await runPromise;
  } finally {
    // The worker has stopped polling. If anything below hangs, the process
    // must still exit so the container's restart policy re-enters the startup
    // gates instead of leaving a drained container alive (2026-11-05).
    const exitDeadline = armWorkerExitDeadline(undefined, undefined, exitCodeAfterDrain);
    leaseLostExitDeadline?.clear();
    await controlledSignals.stop();
    stopCredentialBinding();
    machine.client.close();
    dependencyHeartbeat.stop();
    readyHeartbeat.stop();
    await runtimeLeases
      .heartbeat("WORKER", "STOPPED", UNDERSTANDING_TASK_QUEUE)
      .catch(() => undefined);
    await runtimeTelemetry.shutdown();
    sanctionsScreening.onModuleDestroy();
    personalArtifactCleanupRuntime.destroy();
    await connection.close().catch(() => undefined);
    await providerWireDatabase.disconnect().catch(() => undefined);
    await streamingSharedFacts.close().catch(() => undefined);
    await workerOpsDb.$disconnect().catch(() => undefined);
    await runtimeLeaseStore.disconnectWriters();
    await prisma.$disconnect().catch(() => undefined);
    exitDeadline.clear();
  }
  if (exitCodeAfterDrain) process.exit(exitCodeAfterDrain);
}

main().catch(() => {
  console.error("[customer-worker] startup failed; polling disabled");
  process.exit(1);
});
