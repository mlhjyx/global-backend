import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import { NativeConnection, Worker } from "@temporalio/worker";
import { DETERMINISTIC_LEDGER_FAILURE_INTERCEPTORS } from "./deterministic-ledger-failure.interceptor";
import { workerIdentity } from "./worker-composition";
import { PrismaService } from "../prisma/prisma.service";
import {
  configureLlmResultCache,
  createPrismaLlmResultCache,
} from "../model-runtime/llm-result-cache";
import { ModelProviderRegistry } from "../model-gateway/model-provider.registry";
import { ModelRouter } from "../model-gateway/model-router";
import { RouterModelGateway } from "../model-gateway/router-model-gateway";
import { createSuspendedSourceDomainsReader } from "../model-gateway/vendor-web-search";
import { buildGatewayProvider } from "../model-gateway/model-providers.config";
import { AiTraceSink } from "../model-gateway/ai-trace.sink";
import { createUnderstandingActivities } from "./understanding.activities";
import { createDbSkillResolver } from "../skills/skill-resolver";
import { PrismaSkillRegistryStore } from "../skills/skill-registry.store";
import { createDbAgentResolver } from "../agents/agent-resolver";
import { PrismaAgentRegistryStore } from "../agents/agent-registry.store";
import { PrismaAgentDecisionTraceStore } from "../agents/agent-decision-trace.store";
import { createDiscoveryActivities } from "./discovery.activities";
import { discoveryRunLeaseReader } from "./discovery-run-lease";
import { createQualifyActivities } from "./qualify.activities";
import { SanctionsScreeningService } from "../sanctions/sanctions-screening.service";
import { DiscoveryProviderRegistry } from "../discovery/provider.registry";
import { DoclingClient } from "../infra-clients/docling.client";
import {
  buildToolBroker,
  sourcePolicyReaderFrom,
} from "../tools/tool-broker.factory";
import { TaxonomyResolver } from "../discovery/taxonomy-resolver";
import { startLangfuseRuntimeTelemetry } from "../model-runtime";
import { assertMigrationRevision } from "../runtime/runtime-process-lease";
import { createWorkspaceBudgetStore } from "../execution-budget/legacy-execution-budget-mode";
import {
  checkGenericArtifactStorageReadiness,
  checkModelGatewayReadiness,
  checkRedisReadiness,
} from "../runtime/managed-dependency-readiness";
import {
  createIdempotentWorkerShutdown,
  startWorkerProcessSignalCoordinator,
} from "../runtime/worker-lease-heartbeat";
import {
  selectWorkerDependencyAdmission,
  waitForWorkerDependencyAdmission,
} from "../runtime/worker-dependency-admission";
import { startWorkerDependencyHeartbeat } from "../runtime/worker-dependency-heartbeat";
import {
  checkDevFastLaneSourceSchema,
  NULL_LEASE_WRITER,
  type EnabledDevFastLane,
} from "../runtime/dev-fast-lane";
import {
  DEV_FAST_LANE_PRISMA_ROOT_FROM_DIST_TEMPORAL,
  readDevFastLaneSourceProvenance,
} from "../runtime/dev-fast-lane-source";

const NOT_READY_LOG_INTERVAL_MS = 30_000;

function holdNotReady(code: string): Promise<never> {
  console.error(
    `[worker] not ready: ${code}; Temporal polling remains disabled`,
  );
  return new Promise<never>(() => {
    setInterval(() => {
      console.error(`[worker] still not ready: ${code}`);
    }, NOT_READY_LOG_INTERVAL_MS);
  });
}

/**
 * Development fast-lane customer worker (runtime/dev-fast-lane.ts). worker.ts
 * forks here only for an unattested development build whose single failed
 * admission check is the missing build receipt while the lane switch is on.
 *
 * Differences from the managed worker, all deliberate:
 * - polls only the lane workspace's queue on the loopback development Temporal
 *   (plaintext, no machine token), never 'understanding' on native Temporal;
 * - writes no runtime_process_lease row, so the managed worker and readiness
 *   never see it;
 * - holds no owner database connection and runs no platform seeds;
 * - registers only the activities of the three routed workflows, so no
 *   workspace erasure dependency is needed;
 * - takes migration revision and schema digest from its source tree, and
 *   requires the schema digest to equal the managed image's.
 * The shared acquisition activities retain the managed wiring. The watchdog
 * that reconciles v3 gateway calls across workspaces runs on the managed worker.
 */
export async function runDevFastLaneWorker(
  lane: EnabledDevFastLane,
): Promise<void> {
  console.error(
    `[worker] DEV FAST LANE: unattested source worker for workspace ${lane.workspaceId} on task queue '${lane.taskQueue}' at ${lane.temporalAddress}; tolerated admission failure: build:DEV_FAST_LANE_UNATTESTED`,
  );
  const source = await readDevFastLaneSourceProvenance(
    resolve(__dirname, DEV_FAST_LANE_PRISMA_ROOT_FROM_DIST_TEMPORAL),
  ).catch(() => holdNotReady("DEV_FAST_LANE_SOURCE_PROVENANCE_UNAVAILABLE"));
  const schema = checkDevFastLaneSourceSchema(lane, source.schemaDigest);
  if (schema.status !== "ok") return holdNotReady(schema.code);

  const runtimeTelemetry = await startLangfuseRuntimeTelemetry();
  const prisma = new PrismaService();
  // PR-B：与主 worker 相同的 llm_extraction_cache 端口注入。
  configureLlmResultCache(createPrismaLlmResultCache(prisma));
  const holdLaneNotReady = async (code: string): Promise<never> => {
    await prisma.$disconnect().catch(() => undefined);
    await runtimeTelemetry.shutdown();
    return holdNotReady(code);
  };
  const controlledSignals = startWorkerProcessSignalCoordinator({
    leases: NULL_LEASE_WRITER,
    taskQueue: lane.taskQueue,
    onEarlyCleanup: async () => {
      await runtimeTelemetry.shutdown().catch(() => undefined);
      await prisma.$disconnect().catch(() => undefined);
    },
    onEarlyExit: (signal) => {
      process.kill(process.pid, signal);
    },
  });
  await controlledSignals.registered;
  const dependencyBlocked = (code: string): void =>
    console.error(
      `[worker] not ready: ${code}; Temporal polling remains disabled`,
    );
  await waitForWorkerDependencyAdmission({
    check: async () => {
      const appDatabaseReadiness = await prisma.reconnect();
      if (appDatabaseReadiness.status !== "ready") {
        return { status: "failed", code: appDatabaseReadiness.code } as const;
      }
      try {
        await assertMigrationRevision(prisma, source.migrationRevision);
        return { status: "ok" } as const;
      } catch {
        return {
          status: "failed",
          code: "MIGRATION_REVISION_MISMATCH",
        } as const;
      }
    },
    onBlocked: dependencyBlocked,
  });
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
  const budgetStore = createWorkspaceBudgetStore();

  const registry = new ModelProviderRegistry();
  const gatewayProvider = buildGatewayProvider();
  if (gatewayProvider) registry.register(gatewayProvider);
  const gateway = new RouterModelGateway(
    new ModelRouter(registry),
    new AiTraceSink(prisma),
    budgetStore,
    createSuspendedSourceDomainsReader(prisma),
  );
  // S0 技能运行时：与 managed worker 同款 DB 解析器（目录由 managed worker/relay 启动期 seed）。
  const skillResolver = createDbSkillResolver(
    new PrismaSkillRegistryStore(prisma),
  );
  // M2 步 9b：agent 解析器与决策轨迹（同 managed worker；目录由 managed worker/relay seed）。
  const agentResolver = createDbAgentResolver(new PrismaAgentRegistryStore(prisma));
  const agentTraces = new PrismaAgentDecisionTraceStore(prisma);
  const sourcePolicyReader = sourcePolicyReaderFrom(prisma);
  const broker = buildToolBroker({
    sourcePolicyReader,
    budgetStore,
    prisma,
  });
  const taxonomy = new TaxonomyResolver(
    prisma,
    gateway,
    runtimeTelemetry.telemetry,
  );
  const sanctionsScreening = new SanctionsScreeningService(prisma);
  try {
    await sanctionsScreening.rebuildIndex();
  } catch {
    await holdLaneNotReady("SANCTIONS_INDEX_UNAVAILABLE");
  }
  const sharedDocling = new DoclingClient();
  const providers = new DiscoveryProviderRegistry({
    gateway,
    broker,
    prisma,
    runtimeTelemetry: runtimeTelemetry.telemetry,
    docling: sharedDocling,
  });

  const connection = await NativeConnection.connect({
    address: lane.temporalAddress,
  }).catch(async () => holdLaneNotReady("DEV_FAST_LANE_TEMPORAL_UNAVAILABLE"));
  const worker = await Worker.create({
    connection,
    dataConverter: {
      failureConverterPath: require.resolve("./diagnostic-failure-converter"),
    },
    // B2（F5）：确定性账本错误在活动边界标 nonRetryable。
    interceptors: DETERMINISTIC_LEDGER_FAILURE_INTERCEPTORS,
    namespace: lane.temporalNamespace,
    identity: workerIdentity("dev-fast-lane", randomUUID()),
    taskQueue: lane.taskQueue,
    workflowsPath: require.resolve("./customer-workflows"),
    activities: {
      ...createUnderstandingActivities({
        prisma,
        gateway,
        broker,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        skills: skillResolver,
      }),
      ...createDiscoveryActivities({
        prisma,
        providers,
        gateway,
        taxonomy,
        broker,
        runtimeTelemetry: runtimeTelemetry.telemetry,
        runLease: discoveryRunLeaseReader(prisma),
        skills: skillResolver,
        agentRuntime: { agents: agentResolver, traces: agentTraces },
      }),
      ...createQualifyActivities({
        prisma,
        sanctionsScreening,
        broker,
        gateway,
        runtimeTelemetry: runtimeTelemetry.telemetry,
      }),
    },
  }).catch(async () => {
    await connection.close().catch(() => undefined);
    return holdLaneNotReady("WORKER_INITIALIZATION_UNAVAILABLE");
  });

  console.log(
    `[worker] dev fast lane worker up on task queue '${lane.taskQueue}'`,
  );
  const workerShutdown = createIdempotentWorkerShutdown(worker, () =>
    console.error(
      "[worker] duplicate or invalid shutdown request was contained",
    ),
  );
  const dependencyHeartbeat = await startWorkerDependencyHeartbeat({
    check: async () => {
      const database = await prisma.reconnect();
      if (database.status !== "ready") {
        return { status: "failed", code: database.code } as const;
      }
      try {
        await assertMigrationRevision(prisma, source.migrationRevision);
      } catch {
        return {
          status: "failed",
          code: "MIGRATION_REVISION_MISMATCH",
        } as const;
      }
      const checks = await Promise.all([
        checkGenericArtifactStorageReadiness(process.env),
        checkRedisReadiness(process.env),
        checkModelGatewayReadiness(process.env),
      ]);
      return selectWorkerDependencyAdmission({
        hardChecks: checks,
        authorityCapabilities: [],
      });
    },
    leases: NULL_LEASE_WRITER,
    worker: workerShutdown,
    taskQueue: lane.taskQueue,
    onBlocked: (code) =>
      console.error(
        `[worker] dependency became unavailable: ${code}; polling is shutting down`,
      ),
  });
  if (!dependencyHeartbeat.admitted) {
    await connection.close().catch(() => undefined);
    await holdLaneNotReady("WORKER_DEPENDENCY_UNAVAILABLE");
  }
  controlledSignals.attach({
    shutdown: workerShutdown,
    stopHeartbeats: () => dependencyHeartbeat.stop(),
  });
  const runPromise = worker.run();
  workerShutdown.markRunning();
  try {
    await runPromise;
  } finally {
    await controlledSignals.stop();
    dependencyHeartbeat.stop();
    await runtimeTelemetry.shutdown();
    await connection.close().catch(() => undefined);
    await prisma.$disconnect().catch(() => undefined);
  }
}
