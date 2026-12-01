import { Injectable, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import {
  resolveModelGatewayBaseUrl,
  validateModelGatewayEndpoint,
} from "../adapters/model-gateway-endpoint";
import { S3Client } from "@aws-sdk/client-s3";
import Redis from "ioredis";
import type { RuntimeComponentStatus } from "./runtime-readiness-registry";
import { RuntimeReadinessContributorRegistry } from "./runtime-readiness-registry";
import { validateRedisConnectionUrl } from "../tools/redis-rate-limit-store";
import { probeJwksDocument } from "../auth/jwks-readiness";
import { validateJwksTokenVerifierConfiguration } from "../auth/jwks-token-verifier";
import { S3GenericOperationArtifactStore } from "../durable-results/artifact/generic-operation-artifact.store";
import {
  genericArtifactStorageConfig,
  type GenericArtifactStorageConfig,
} from "../durable-results/artifact/generic-operation-artifact.storage-config";
import { checkMinioAllVersionLifecycle } from "../durable-results/artifact/generic-operation-artifact.minio-lifecycle";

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
