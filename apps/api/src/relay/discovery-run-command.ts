import type { PrismaClient } from "@prisma/client";
import { readManufacturerNetworkExecutionSnapshot } from "../discovery/manufacturer-network-execution";
import { isDiscoveryDeliveryTarget } from "../discovery/delivery-target";
import { CUSTOMER_COMMAND_VERSION, isCommandUuid } from "../temporal/customer-command";
import {
  DISCOVERY_DEEP_COMPANY_CONCURRENCY_BOUNDS,
  DISCOVERY_DEEP_COMPANY_CONCURRENCY_DEFAULT,
  DISCOVERY_POOL_SEARCH_FALLBACK_THRESHOLD_BOUNDS,
  DISCOVERY_POOL_SEARCH_FALLBACK_THRESHOLD_DEFAULT,
  DISCOVERY_QUERY_BATCH_SIZE_BOUNDS,
  DISCOVERY_QUERY_BATCH_SIZE_DEFAULT,
  DISCOVERY_WORKFLOW_KNOB_ENV,
  boundedKnob,
  type WorkflowKnobBounds,
} from "../temporal/discovery.workflow-knobs";
import {
  STREAMING_RELAY_KNOB_BOUNDS,
  STREAMING_RELAY_KNOB_DEFAULTS,
  STREAMING_WORKFLOW_KNOB_ENV,
} from "../temporal/discovery.streaming-knobs";
import {
  DISCOVERY_STREAMING_WORKFLOW,
  DISCOVERY_WORKFLOW,
} from "../temporal/understanding.constants";

/**
 * B1（L01）：把参与工作流控制流的可调常量显式写进启动输入（随 run 记录进历史）。
 * 流式专属旋钮仅在启动 discoveryStreamingWorkflow 时注入，保持旧 discoveryWorkflow 契约不变。
 */
export function resolveDiscoveryStartKnobs(
  workflowType: string,
  warn: (msg: string) => void,
  env: Readonly<Record<string, string | undefined>> = process.env,
): Record<string, number> {
  const read = (envName: string, fallback: number, bounds: WorkflowKnobBounds): number => {
    const raw = env[envName];
    if (raw === undefined || raw.trim() === "") return fallback;
    const parsed = Number(raw);
    if (!Number.isInteger(parsed)) {
      warn(`${envName}='${raw}' is not an integer — using frozen default ${fallback}`);
      return fallback;
    }
    const clamped = boundedKnob(parsed, fallback, bounds);
    if (clamped !== parsed) {
      warn(`${envName}=${parsed} is outside [${bounds.min}, ${bounds.max}] — using ${clamped}`);
    }
    return clamped;
  };
  const base = {
    run2PoolSearchFallbackThreshold: read(
      DISCOVERY_WORKFLOW_KNOB_ENV.run2PoolSearchFallbackThreshold,
      DISCOVERY_POOL_SEARCH_FALLBACK_THRESHOLD_DEFAULT,
      DISCOVERY_POOL_SEARCH_FALLBACK_THRESHOLD_BOUNDS,
    ),
    deepCompanyConcurrency: read(
      DISCOVERY_WORKFLOW_KNOB_ENV.deepCompanyConcurrency,
      DISCOVERY_DEEP_COMPANY_CONCURRENCY_DEFAULT,
      DISCOVERY_DEEP_COMPANY_CONCURRENCY_BOUNDS,
    ),
    discoveryQueryBatchSize: read(
      DISCOVERY_WORKFLOW_KNOB_ENV.discoveryQueryBatchSize,
      DISCOVERY_QUERY_BATCH_SIZE_DEFAULT,
      DISCOVERY_QUERY_BATCH_SIZE_BOUNDS,
    ),
  };
  if (workflowType !== DISCOVERY_STREAMING_WORKFLOW) return base;
  return {
    ...base,
    streamingL1Concurrency: read(
      STREAMING_WORKFLOW_KNOB_ENV.streamingL1Concurrency,
      STREAMING_RELAY_KNOB_DEFAULTS.streamingL1Concurrency,
      STREAMING_RELAY_KNOB_BOUNDS.streamingL1Concurrency,
    ),
    streamingTopKCap: read(
      STREAMING_WORKFLOW_KNOB_ENV.streamingTopKCap,
      STREAMING_RELAY_KNOB_DEFAULTS.streamingTopKCap,
      STREAMING_RELAY_KNOB_BOUNDS.streamingTopKCap,
    ),
    streamingL2Concurrency: read(
      STREAMING_WORKFLOW_KNOB_ENV.streamingL2Concurrency,
      STREAMING_RELAY_KNOB_DEFAULTS.streamingL2Concurrency,
      STREAMING_RELAY_KNOB_BOUNDS.streamingL2Concurrency,
    ),
  };
}

export class NonRetryableOutboxCommandError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NonRetryableOutboxCommandError";
  }
}

export function readCustomerOutboxPayload(event: {
  eventId: string; schemaVersion: number; workspaceId: string; aggregateId: string; payload: unknown;
}): Record<string, unknown> {
  if (event.schemaVersion !== CUSTOMER_COMMAND_VERSION || !isCommandUuid(event.eventId) ||
      !isCommandUuid(event.workspaceId) || !isCommandUuid(event.aggregateId) ||
      !event.payload || typeof event.payload !== "object" || Array.isArray(event.payload)) {
    throw new NonRetryableOutboxCommandError("CUSTOMER_OUTBOX_COMMAND_INVALID");
  }
  return event.payload as Record<string, unknown>;
}

export async function attestDiscoveryOutboxCommand(
  db: Pick<PrismaClient, "$queryRaw">,
  event: { payload: unknown; eventId: string; workspaceId: string; aggregateId: string; schemaVersion: number },
) {
  const payload = readCustomerOutboxPayload(event);
  const { planId, icpId, workflowType } = payload;
  if (!isCommandUuid(planId) || !isCommandUuid(icpId) ||
      payload.workspaceId !== event.workspaceId || payload.runId !== event.aggregateId ||
      (workflowType !== DISCOVERY_WORKFLOW && workflowType !== DISCOVERY_STREAMING_WORKFLOW)) {
    throw new NonRetryableOutboxCommandError("DISCOVERY_OUTBOX_COMMAND_INVALID");
  }
  const [proof] = await db.$queryRaw<Array<{ admitted: boolean }>>`
    SELECT public.attest_discovery_customer_outbox(${event.eventId}::uuid) AS admitted
  `;
  if (!proof?.admitted) throw new NonRetryableOutboxCommandError("DISCOVERY_OUTBOX_BINDING_MISMATCH");

  try {
    const manufacturerNetworkExecution = readManufacturerNetworkExecutionSnapshot(payload.manufacturerNetworkExecution);
    if (manufacturerNetworkExecution && manufacturerNetworkExecution.planId !== planId) throw new Error("plan mismatch");
    if (payload.deliveryTarget !== undefined && !isDiscoveryDeliveryTarget(payload.deliveryTarget)) throw new Error("invalid delivery target");
    if (payload.resumeRunId !== undefined && !isCommandUuid(payload.resumeRunId)) throw new Error("invalid resume run");
    const knobs = payload.knobs as Record<string, unknown> | null;
    const acceptedKnobs = resolveDiscoveryStartKnobs(workflowType, () => undefined, {});
    for (const key of Object.keys(acceptedKnobs)) {
      const value = knobs?.[key];
      if (typeof value !== "number" || !Number.isSafeInteger(value)) throw new Error("invalid knob");
      acceptedKnobs[key] = value;
    }
    return {
      workflowType,
      input: {
        ...acceptedKnobs,
        workspaceId: event.workspaceId,
        runId: event.aggregateId,
        planId,
        icpId,
        executionContractVersion: CUSTOMER_COMMAND_VERSION,
        commandId: event.eventId,
        run2QuickScan: payload.run2QuickScan === true,
        run2Shadow: payload.run2Shadow === true,
        ...(payload.deliveryTarget !== undefined ? { deliveryTarget: payload.deliveryTarget } : {}),
        ...(payload.resumeRunId !== undefined ? { resumeRunId: payload.resumeRunId } : {}),
        ...(manufacturerNetworkExecution ? { manufacturerNetworkExecution } : {}),
      },
    };
  } catch {
    throw new NonRetryableOutboxCommandError("DISCOVERY_OUTBOX_COMMAND_INVALID");
  }
}
