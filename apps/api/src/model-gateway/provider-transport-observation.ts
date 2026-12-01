import type { NewApiSettlementReadbackProbe } from "./settlement-readback-contract";

export const PROVIDER_TRANSPORT_FINAL_PHASES = [
  "gateway_unavailable",
  "gateway_request_id_observed",
  "upstream_ack_unknown",
  "payload_unavailable",
  "gateway_log_missing",
  "gateway_log_unavailable",
  "gateway_log_invalid",
  "database_ack_unknown",
] as const;

export type ProviderTransportFinalPhase =
  (typeof PROVIDER_TRANSPORT_FINAL_PHASES)[number];
export type ProviderGatewayIdState = "observed" | "missing" | "not_observable";
export type ProviderUpstreamIdState =
  "observed" | "absent" | "not_exposed" | "unknown";
export type ProviderPayloadState = "not_read" | "available" | "unavailable";

export interface SiteBuildProviderTransportObservation {
  schemaVersion: "site-build-provider-transport-observation/v1";
  physicalWireAttempt: 1 | 2;
  finalPhase: ProviderTransportFinalPhase;
  gatewayIdState: ProviderGatewayIdState;
  upstreamIdState: ProviderUpstreamIdState;
  payloadState: ProviderPayloadState;
  readbackProbes: readonly NewApiSettlementReadbackProbe[];
}
