import type { SiteBuildProviderTransportObservation } from "./provider-transport-observation";

export const PAID_MODEL_PROTOCOLS = [
  "openai-chat-completions",
  "openai-responses",
  "anthropic-messages",
] as const;

export type PaidModelProtocol = (typeof PAID_MODEL_PROTOCOLS)[number];

export type GatewaySettlementObservation =
  | {
      status: "settled";
      physicalWireAttempt: 1 | 2;
      resolverId: string;
      alias: string;
      protocol: PaidModelProtocol;
      channelId: number;
      basis: "openox_catalog_token_pricing";
      quota: number;
      costMicrousd: number;
      inputTokens: number;
      outputTokens: number;
      upstreamIdState: "observed" | "absent";
      transportObservation: SiteBuildProviderTransportObservation;
    }
  | {
      status: "unknown";
      physicalWireAttempt: 1 | 2;
      resolverId: string;
      reason:
        | "request_id_missing"
        | "nonce_missing"
        | "gateway_unavailable"
        | "upstream_ack_unknown"
        | "payload_unavailable"
        | "gateway_log_missing"
        | "gateway_log_unavailable"
        | "log_ambiguous"
        | "log_invalid"
        | "model_mismatch"
        | "channel_mismatch"
        | "database_ack_unknown";
      transportObservation: SiteBuildProviderTransportObservation;
    };
