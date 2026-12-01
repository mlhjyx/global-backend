import { Injectable, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import {
  resolveModelGatewayBaseUrl,
  validateModelGatewayEndpoint,
} from "../adapters/model-gateway-endpoint";
import { PrismaService } from "../prisma/prisma.service";
import { S3Client } from "@aws-sdk/client-s3";
import Redis from "ioredis";
import type { RuntimeComponentStatus } from "./runtime-readiness-registry";
import { RuntimeReadinessContributorRegistry } from "./runtime-readiness-registry";
import { validateRedisConnectionUrl } from "../tools/redis-rate-limit-store";
import { probeJwksDocument } from "../auth/jwks-readiness";
import { validateJwksTokenVerifierConfiguration } from "../auth/jwks-token-verifier";
import { ExecutionBudgetAuthorityRepository } from "../execution-budget/execution-budget-authority.repository";
import {
  loadExecutionBudgetJwks,
  validateExecutionBudgetGrantVerifierConfiguration,
  type ExecutionBudgetJwksFetch,
} from "../execution-budget/execution-budget-grant.verifier";
import { isLegacyExecutionBudgetBypass } from "../execution-budget/legacy-execution-budget-mode";
import { S3GenericOperationArtifactStore } from "../durable-results/artifact/generic-operation-artifact.store";
import {
  genericArtifactStorageConfig,
  type GenericArtifactStorageConfig,
} from "../durable-results/artifact/generic-operation-artifact.storage-config";
import { checkMinioAllVersionLifecycle } from "../durable-results/artifact/generic-operation-artifact.minio-lifecycle";
import { isInternalDbPlatformAuthorityMode } from "../platform-authority/platform-authority-mode";
import { inspectInternalDbPlatformAuthorityReadiness } from "../platform-authority/internal-db-platform-authority";
import {
  PlatformScheduleConfigService,
  type PlatformScheduleConfigReaderDb,
} from "../platform-authority/platform-schedule-config.service";
import { loadVerifiedPlatformAuthorityPolicyAsset } from "../platform-authority/platform-authority-policy-asset";
import {
  PlatformAutomationReadinessService,
  platformAutomationReadinessFactName,
  type PlatformAutomationReadinessIdentity,
  type PlatformAutomationReadinessReport,
} from "../platform-authority/platform-automation-readiness";
import { PLATFORM_EXECUTION_TECHNICAL_CONTRACT_V1 } from "../platform-authority/platform-execution-contract";
import { resolveCurrentPlatformExecutionProviderSnapshotV1 } from "../platform-authority/platform-execution-provider-snapshot";
import { PlatformExecutionTechnicalQuoteService } from "../platform-authority/platform-execution-technical-quote";
import { PLATFORM_EGRESS_FENCE_UNAVAILABLE } from "../platform-authority/platform-egress-fence";
import { PLATFORM_TECHNICAL_QUOTE_AUTHENTICATION_READINESS_CONTRIBUTOR } from "../platform-authority/platform-technical-quote-service-auth";

interface RedisProbeClient {
  readonly status: string;
  connect(): Promise<unknown>;
  ping(): Promise<string>;
  disconnect(): void;
}

type RedisProbeFactory = (url: string) => RedisProbeClient;
type GatewayProbeFetch = (
  input: string,
  init: RequestInit,
) => Promise<Pick<Response, "ok" | "body">>;
interface GenericArtifactStorageProbe {
  checkReadiness(): Promise<
    | Readonly<{ status: "ready" }>
    | Readonly<{
        status: "not_ready";
        code: "GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE";
      }>
  >;
  checkLifecycleExtension(): Promise<boolean>;
  destroy(): void;
}

type GenericArtifactStorageProbeFactory = (
  config: GenericArtifactStorageConfig,
) => GenericArtifactStorageProbe;

function defaultGenericArtifactStorageProbe(
  config: GenericArtifactStorageConfig,
): GenericArtifactStorageProbe {
  const client = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: {
      accessKeyId: config.accessKeyId,
      secretAccessKey: config.secretAccessKey,
    },
    maxAttempts: 1,
    requestChecksumCalculation: "WHEN_REQUIRED",
    requestHandler: {
      connectionTimeout: 1_500,
      requestTimeout: 2_500,
    },
  });
  const store = new S3GenericOperationArtifactStore({
    bucket: config.bucket,
    client,
  });
  return Object.freeze({
    checkReadiness: () => store.checkReadiness(),
    checkLifecycleExtension: () => checkMinioAllVersionLifecycle(config),
    destroy: () => client.destroy(),
  });
}

export async function checkGenericArtifactStorageReadiness(
  env: NodeJS.ProcessEnv,
  factory: GenericArtifactStorageProbeFactory = defaultGenericArtifactStorageProbe,
): Promise<RuntimeComponentStatus> {
  let probe: GenericArtifactStorageProbe | undefined;
  try {
    probe = factory(genericArtifactStorageConfig(env));
    const result = await probe.checkReadiness();
    const lifecycleExtensionReady =
      result.status === "ready" && (await probe.checkLifecycleExtension());
    return lifecycleExtensionReady
      ? { status: "ok" }
      : {
          status: "failed",
          code: "GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE",
        };
  } catch {
    return {
      status: "failed",
      code: "GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE",
    };
  } finally {
    probe?.destroy();
  }
}

function defaultRedisProbe(url: string): RedisProbeClient {
  return new Redis(url, {
    lazyConnect: true,
    connectTimeout: 1_500,
    commandTimeout: 1_500,
    enableOfflineQueue: false,
    maxRetriesPerRequest: 0,
  });
}

export async function checkRedisReadiness(
  env: NodeJS.ProcessEnv,
  factory: RedisProbeFactory = defaultRedisProbe,
): Promise<RuntimeComponentStatus> {
  const raw = env.TOOL_RATE_LIMIT_REDIS_URL ?? env.REDIS_URL;
  if (!raw?.trim()) {
    return { status: "failed", code: "REDIS_CONFIG_REQUIRED" };
  }
  let configured: string;
  try {
    configured = validateRedisConnectionUrl(raw);
  } catch {
    return { status: "failed", code: "REDIS_CONFIG_INVALID" };
  }
  let client: RedisProbeClient | undefined;
  try {
    client = factory(configured);
    if (client.status === "wait" || client.status === "end")
      await client.connect();
    return (await client.ping()) === "PONG"
      ? { status: "ok" }
      : { status: "failed", code: "REDIS_UNAVAILABLE" };
  } catch {
    return { status: "failed", code: "REDIS_UNAVAILABLE" };
  } finally {
    client?.disconnect();
  }
}

export async function checkAuthJwksReadiness(
  env: NodeJS.ProcessEnv,
): Promise<RuntimeComponentStatus> {
  try {
    const config = validateJwksTokenVerifierConfiguration(env);
    return (await probeJwksDocument(config.jwks.href))
      ? { status: "ok" }
      : { status: "failed", code: "AUTH_JWKS_UNAVAILABLE" };
  } catch {
    return { status: "failed", code: "AUTH_JWKS_UNAVAILABLE" };
  }
}

export async function checkExecutionBudgetJwksReadiness(
  env: NodeJS.ProcessEnv,
  fetcher: ExecutionBudgetJwksFetch = fetch,
): Promise<RuntimeComponentStatus> {
  if (isLegacyExecutionBudgetBypass(env)) {
    return { status: "ok" };
  }
  try {
    const config = validateExecutionBudgetGrantVerifierConfiguration(env);
    await loadExecutionBudgetJwks(config, fetcher);
    return { status: "ok" };
  } catch {
    return {
      status: "failed",
      code: "EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE",
    };
  }
}

const PLATFORM_READINESS_WORKFLOW_RUN_IDS = Object.freeze({
  "acq-sweep": "11111111-1111-4111-8111-111111111111",
  "patents-cache-refresh": "22222222-2222-4222-8222-222222222222",
  "intent-sweep": "33333333-3333-4333-8333-333333333333",
  "sanctions-refresh": "44444444-4444-4444-8444-444444444444",
} as const);

function failed(code: string): RuntimeComponentStatus {
  return Object.freeze({ status: "failed", code });
}

export async function inspectPlatformBudgetAuthorityReadiness(
  repository:
    | (Pick<
        ExecutionBudgetAuthorityRepository,
        "inspectPlatformWriterCapability"
      > &
        Partial<
          Pick<
            ExecutionBudgetAuthorityRepository,
            "inspectPlatformEgressFenceCapability"
          >
        >)
    | undefined,
  registry: RuntimeReadinessContributorRegistry,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly scheduleConfigReader?: PlatformScheduleConfigReaderDb;
  },
): Promise<PlatformAutomationReadinessReport> {
  const env = options?.env ?? process.env;
  if (isInternalDbPlatformAuthorityMode(env)) {
    const configService = options?.scheduleConfigReader
      ? new PlatformScheduleConfigService({
          reader: options.scheduleConfigReader,
          env,
        })
      : undefined;
    return inspectInternalDbPlatformAuthorityReadiness(configService);
  }
  const policyAsset = loadVerifiedPlatformAuthorityPolicyAsset();
  const quoteService = new PlatformExecutionTechnicalQuoteService({
    policyAsset,
    technicalContract: PLATFORM_EXECUTION_TECHNICAL_CONTRACT_V1,
  });
  // Per-inspection expected source facts, never an authoritative budget cache.
  const expectedPolicies = new Map<string, { policyArtifactSha256: string; executionEnvelopeSha256: string; requiredCapMicrousd: bigint }>();
  const registryProbe =
    (fact: "temporal_proof" | "issuer" | "revocation_delivery") =>
    (identity: PlatformAutomationReadinessIdentity) =>
      registry.check(
        platformAutomationReadinessFactName(fact, identity.scheduleId),
      );

  return new PlatformAutomationReadinessService({
    technicalContract: PLATFORM_EXECUTION_TECHNICAL_CONTRACT_V1,
    policyAsset,
    quote: async (identity) => {
      const authentication = await registry.check(
        PLATFORM_TECHNICAL_QUOTE_AUTHENTICATION_READINESS_CONTRIBUTOR,
      );
      if (authentication.status !== "ok") return authentication;
      const row = PLATFORM_EXECUTION_TECHNICAL_CONTRACT_V1.rows.find(
        (candidate) => candidate.scheduleId === identity.scheduleId,
      );
      if (!row) return failed("PLATFORM_EXECUTION_BUDGET_POLICY_DRIFT");
      try {
        const quote = quoteService.quote({
          purpose: row.purpose,
          scheduleId: row.scheduleId,
          workflowType: row.workflowType,
          workflowId: `readiness-${row.scheduleId}`,
          workflowRunId: PLATFORM_READINESS_WORKFLOW_RUN_IDS[row.scheduleId],
          scheduleRequestSha256: row.scheduleRequestSha256,
          now: new Date(0),
          providerSnapshot:
            resolveCurrentPlatformExecutionProviderSnapshotV1(row.scheduleId),
        });
        expectedPolicies.set(row.scheduleId, { policyArtifactSha256: quote.policy_artifact_sha256,
          executionEnvelopeSha256: quote.execution_envelope_sha256, requiredCapMicrousd: BigInt(quote.required_cap_per_run_microusd) });
        return { status: "ok" } as const;
      } catch {
        return failed("PLATFORM_EXECUTION_BUDGET_QUOTE_UNAVAILABLE");
      }
    },
    temporalProof: registryProbe("temporal_proof"),
    issuer: registryProbe("issuer"),
    writer: async () => {
      if (!repository) {
        return failed("PLATFORM_BUDGET_AUTHORITY_WRITER_UNAVAILABLE");
      }
      try {
        const result = await repository.inspectPlatformWriterCapability();
        return result.status === "available"
          ? ({ status: "ok" } as const)
          : failed("PLATFORM_BUDGET_AUTHORITY_WRITER_UNAVAILABLE");
      } catch {
        return failed("PLATFORM_BUDGET_AUTHORITY_WRITER_UNAVAILABLE");
      }
    },
    revocationDelivery: registryProbe("revocation_delivery"),
    egressFence: async (identity) => {
      const inspectFence = repository?.inspectPlatformEgressFenceCapability;
      const expectedPolicy = expectedPolicies.get(identity.scheduleId);
      if (!inspectFence || !expectedPolicy) return failed(PLATFORM_EGRESS_FENCE_UNAVAILABLE);
      try {
        const capability = await inspectFence.call(
          repository,
          identity.scheduleId,
          expectedPolicy,
        );
        return capability.status === "available"
          ? ({ status: "ok" } as const)
          : failed(
              capability.status === "writer_unavailable"
                ? "PLATFORM_BUDGET_AUTHORITY_WRITER_UNAVAILABLE"
                : PLATFORM_EGRESS_FENCE_UNAVAILABLE,
            );
      } catch {
        return failed(PLATFORM_EGRESS_FENCE_UNAVAILABLE);
      }
    },
  }).inspect();
}

export async function checkPlatformBudgetAuthorityReadiness(
  repository:
    | Pick<ExecutionBudgetAuthorityRepository, "inspectPlatformWriterCapability">
    | undefined,
  registry: RuntimeReadinessContributorRegistry,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly scheduleConfigReader?: PlatformScheduleConfigReaderDb;
  },
): Promise<RuntimeComponentStatus> {
  return (
    await checkPlatformBudgetAuthorityReadinessSnapshot(
      repository,
      registry,
      options,
    )
  ).component;
}

export async function checkPlatformBudgetAuthorityReadinessSnapshot(
  repository:
    | Pick<ExecutionBudgetAuthorityRepository, "inspectPlatformWriterCapability">
    | undefined,
  registry: RuntimeReadinessContributorRegistry,
  options?: {
    readonly env?: NodeJS.ProcessEnv;
    readonly scheduleConfigReader?: PlatformScheduleConfigReaderDb;
  },
) {
  try {
    const report = await inspectPlatformBudgetAuthorityReadiness(
      repository,
      registry,
      options,
    );
    if (report.status === "ready") {
      return Object.freeze({
        component: { status: "ok" as const },
        platformAutomationReport: report,
      });
    }
    const closed = report.rows.find((row) =>
      row.desiredMode === "ENABLED"
        ? row.state !== "ISSUABLE"
        : row.state !== "INTENTIONALLY_DISABLED_NO_EGRESS",
    );
    return Object.freeze({
      component: failed(
        closed?.code ?? "PLATFORM_BUDGET_AUTHORITY_UNAVAILABLE",
      ),
      platformAutomationReport: report,
    });
  } catch {
    return Object.freeze({
      component: failed("PLATFORM_BUDGET_AUTHORITY_UNAVAILABLE"),
      platformAutomationReport: undefined,
    });
  }
}

export async function checkModelGatewayReadiness(
  env: NodeJS.ProcessEnv,
  fetcher: GatewayProbeFetch = fetch,
): Promise<RuntimeComponentStatus> {
  const configured = resolveModelGatewayBaseUrl(env);
  if (!configured || !env.MODEL_GATEWAY_KEY?.trim()) {
    return { status: "failed", code: "MODEL_GATEWAY_CONFIG_REQUIRED" };
  }
  const validated = validateModelGatewayEndpoint(configured, {
    allowInternalServiceHttp: true,
    env,
  });
  if (!validated.ok || !validated.url) {
    return { status: "failed", code: "MODEL_GATEWAY_CONFIG_INVALID" };
  }
  const base = validated.url;
  const endpoint = new URL(
    `${base.pathname.replace(/\/$/, "")}/models`,
    base.origin,
  );
  // 10s, not 2s: the probe rides the same event loop as extraction payloads, and
  // a busy loop can hold its response past a 2s abort while the gateway keeps
  // answering in milliseconds (2026-11-04: three such ticks drained the customer
  // worker and the run hung with no worker polling).
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  timeout.unref();
  try {
    const response = await fetcher(endpoint.href, {
      method: "GET",
      headers: { Authorization: `Bearer ${env.MODEL_GATEWAY_KEY}` },
      redirect: "error",
      signal: controller.signal,
    });
    await response.body?.cancel().catch(() => undefined);
    return response.ok
      ? { status: "ok" }
      : { status: "failed", code: "MODEL_GATEWAY_UNAVAILABLE" };
  } catch {
    return { status: "failed", code: "MODEL_GATEWAY_UNAVAILABLE" };
  } finally {
    clearTimeout(timeout);
  }
}

@Injectable()
export class ManagedDependencyReadinessContributors
  implements OnModuleInit, OnModuleDestroy
{
  private unregister: ReadonlyArray<() => void> = [];

  constructor(private readonly registry: RuntimeReadinessContributorRegistry) {}

  onModuleInit(): void {
    const registrations: Array<() => void> = [
      this.registry.register("redis", () => checkRedisReadiness(process.env)),
      this.registry.register("auth_jwks", () =>
        checkAuthJwksReadiness(process.env),
      ),
      this.registry.register("execution_budget_jwks", () =>
        checkExecutionBudgetJwksReadiness(process.env),
      ),
      this.registry.register("generic_artifact_storage", () =>
        checkGenericArtifactStorageReadiness(process.env),
      ),
      this.registry.register("model_gateway", () =>
        checkModelGatewayReadiness(process.env),
      ),
    ];
    this.unregister = Object.freeze(registrations);
  }

  onModuleDestroy(): void {
    for (const unregister of this.unregister) unregister();
    this.unregister = [];
  }
}

@Injectable()
export class ExecutionBudgetAuthorityReadinessContributors
  implements OnModuleInit, OnModuleDestroy
{
  private unregister?: () => void;

  constructor(
    private readonly registry: RuntimeReadinessContributorRegistry,
    private readonly repository: ExecutionBudgetAuthorityRepository,
    @Optional() private readonly prisma?: PrismaService,
  ) {}

  onModuleInit(): void {
    this.unregister = this.registry.register("platform_budget_authority", () =>
      checkPlatformBudgetAuthorityReadinessSnapshot(
        this.repository,
        this.registry,
        { scheduleConfigReader: this.prisma },
      ).then((snapshot) => ({
        ...snapshot.component,
        platformAutomation: snapshot.platformAutomationReport,
      })),
    );
  }

  onModuleDestroy(): void {
    this.unregister?.();
    this.unregister = undefined;
  }
}
