/**
 * Shared, versioned contracts consumed across apps/packages:
 *   - OpenAPI-generated request/response types (REST surface, PRD 11.12)
 *   - AsyncAPI event envelopes + domain event payloads (PRD 11.10 / 11.11)
 *   - JSON Schemas for AI Task input/output (PRD 9.4 / 9.6)
 *
 * The domain layer depends only on these contracts — never on a provider
 * SDK or a provider's raw JSON (ADR-017). Populated contracts-first in P1+.
 */
export const CONTRACTS_PACKAGE = "@global/contracts";

export * from "./execution-budget";

/**
 * 渠道资源池（GainOS v3.0 第 6 章）：channel-manifest/v1 的 JSON Schema 与字段白名单。
 * 服务端校验器与集成方共用这一份文档。
 */
export * from "./channels/channel-manifest";

export * from "./manufacturer-network-evidence";

export * from './communication';

export * from './discovery-followup';
