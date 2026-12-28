import type { SchemaObject } from "@nestjs/swagger/dist/interfaces/open-api-spec.interface";

const COMPONENT_STATUS_VARIANTS: SchemaObject[] = [
  {
    type: "object",
    additionalProperties: false,
    required: ["status"],
    properties: {
      status: { type: "string", enum: ["ok"] },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["status", "code"],
    properties: {
      status: { type: "string", enum: ["failed"] },
      code: {
        type: "string",
        minLength: 2,
        maxLength: 128,
        pattern: "^[A-Z][A-Z0-9_]{1,127}$",
      },
    },
  },
  {
    type: "object",
    additionalProperties: false,
    required: ["status", "code"],
    properties: {
      status: { type: "string", enum: ["not_proven"] },
      code: {
        type: "string",
        minLength: 2,
        maxLength: 128,
        pattern: "^[A-Z][A-Z0-9_]{1,127}$",
      },
    },
  },
];

const COMPONENT_SCHEMA: SchemaObject = { oneOf: COMPONENT_STATUS_VARIANTS };

const PLATFORM_AUTOMATION_READINESS_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["schemaVersion", "rows"],
  properties: {
    schemaVersion: {
      type: "string",
      enum: ["platform-automation-readiness/v1"],
    },
    rows: {
      type: "array",
      minItems: 4,
      maxItems: 4,
      items: {
        type: "object",
        additionalProperties: false,
        required: ["identity", "desiredMode", "state", "code"],
        properties: {
          identity: {
            type: "object",
            additionalProperties: false,
            required: [
              "temporalNamespace",
              "scheduleId",
              "purpose",
              "workflowType",
              "taskQueue",
            ],
            properties: {
              temporalNamespace: {
                type: "string",
                enum: ["platform-automation"],
              },
              scheduleId: {
                type: "string",
                enum: [
                  "acq-sweep",
                  "patents-cache-refresh",
                  "intent-sweep",
                  "sanctions-refresh",
                ],
              },
              purpose: {
                type: "string",
                enum: [
                  "platform.acquisition",
                  "platform.intent_watch",
                  "platform.sanctions",
                ],
              },
              workflowType: {
                type: "string",
                enum: [
                  "acquisitionSweepWorkflow",
                  "patentsCacheRefreshWorkflow",
                  "intentSweepWorkflow",
                  "sanctionsRefreshWorkflow",
                ],
              },
              taskQueue: { type: "string", enum: ["understanding"] },
            },
          },
          desiredMode: {
            type: "string",
            enum: ["ENABLED", "INTENTIONALLY_DISABLED_NO_EGRESS"],
          },
          state: {
            type: "string",
            enum: [
              "ISSUABLE",
              "INTENTIONALLY_DISABLED_NO_EGRESS",
              "QUOTE_UNAVAILABLE",
              "TEMPORAL_PROOF_UNAVAILABLE",
              "ISSUER_UNAVAILABLE",
              "WRITER_UNAVAILABLE",
              "REVOCATION_DELIVERY_UNAVAILABLE",
              "POLICY_DRIFT",
              "BLOCKED",
            ],
          },
          code: {
            type: "string",
            minLength: 2,
            maxLength: 128,
            pattern: "^PLATFORM_AUTOMATION_[A-Z0-9_]{1,107}$",
          },
        },
      },
    },
  },
};

export const LIVE_HEALTH_RESPONSE_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["status", "service", "ts"],
  properties: {
    status: { type: "string", enum: ["ok"] },
    service: { type: "string", enum: ["global-api"] },
    ts: { type: "string", format: "date-time" },
  },
};

export const BUILD_HEALTH_RESPONSE_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["status", "service", "build"],
  properties: {
    status: { type: "string", enum: ["ok"] },
    service: { type: "string", enum: ["global-api"] },
    build: {
      oneOf: [
        {
          type: "object",
          additionalProperties: false,
          required: [
            "attested",
            "schema_version",
            "build_sha",
            "built_at",
            "artifact_digest",
            "artifact_manifest_digest",
            "sbom_digest",
            "source_tree_digest",
            "migration_revision",
            "schema_digest",
            "image_digest",
          ],
          properties: {
            attested: { type: "boolean", enum: [true] },
            schema_version: {
              type: "string",
              enum: ["global-runtime-release-identity/v2"],
            },
            build_sha: { type: "string", pattern: "^[0-9a-f]{40}$" },
            built_at: { type: "string", format: "date-time" },
            artifact_digest: {
              type: "string",
              pattern: "^sha256:[0-9a-f]{64}$",
            },
            artifact_manifest_digest: {
              type: "string",
              pattern: "^sha256:[0-9a-f]{64}$",
            },
            sbom_digest: {
              type: "string",
              pattern: "^sha256:[0-9a-f]{64}$",
            },
            source_tree_digest: {
              type: "string",
              pattern: "^sha256:[0-9a-f]{64}$",
            },
            image_digest: {
              type: "string",
              pattern: "^sha256:[0-9a-f]{64}$",
            },
            migration_revision: { type: "string" },
            schema_digest: { type: "string", pattern: "^sha256:[0-9a-f]{64}$" },
          },
        },
        {
          type: "object",
          additionalProperties: false,
          required: ["attested", "schema_version", "code"],
          properties: {
            attested: { type: "boolean", enum: [false] },
            schema_version: {
              type: "string",
              enum: ["global-runtime-release-identity/v2"],
            },
            code: { type: "string" },
          },
        },
      ],
    },
  },
};

const RETIRED_COMPONENT_SCHEMA: SchemaObject = {
  oneOf: [
    ...COMPONENT_STATUS_VARIANTS,
    {
      type: "object",
      additionalProperties: false,
      required: ["status", "code"],
      properties: {
        status: { type: "string", enum: ["retired"] },
        code: {
          type: "string",
          minLength: 2,
          maxLength: 128,
          pattern: "^[A-Z][A-Z0-9_]{1,127}$",
        },
      },
    },
  ],
  deprecated: true,
  description: "Compatibility field for existing clients. This dependency is no longer probed.",
};

export const RUNTIME_READINESS_RESPONSE_SCHEMA: SchemaObject = {
  type: "object",
  additionalProperties: false,
  required: ["status", "service", "ts", "components", "capabilities"],
  properties: {
    status: { type: "string", enum: ["ready", "not_ready"] },
    service: { type: "string", enum: ["global-api"] },
    ts: { type: "string", format: "date-time" },
    capabilities: {
      type: "object",
      additionalProperties: false,
      required: [
        "execution_budget_jwks",
        "workspace_budget_authority",
        "platform_budget_authority",
        "platform_automation",
        "site_builder_model_settlement_readback",
        "platform_technical_quote_authentication",
      ],
      properties: {
        execution_budget_jwks: RETIRED_COMPONENT_SCHEMA,
        workspace_budget_authority: RETIRED_COMPONENT_SCHEMA,
        platform_budget_authority: RETIRED_COMPONENT_SCHEMA,
        platform_automation: PLATFORM_AUTOMATION_READINESS_SCHEMA,
        site_builder_model_settlement_readback: RETIRED_COMPONENT_SCHEMA,
        platform_technical_quote_authentication: RETIRED_COMPONENT_SCHEMA,
        platform_target_lookup: RETIRED_COMPONENT_SCHEMA,
        // Development fast lane only; present (never ok) while one workspace's
        // acquisition commands route to an unattested source worker.
        dev_fast_lane: COMPONENT_SCHEMA,
      },
    },
    components: {
      type: "object",
      additionalProperties: false,
      required: [
        "database",
        "migration",
        "temporal_control_plane",
        "worker",
        "platform_worker",
        "outbox_relay",
        "api_runtime",
        "storage",
        "generic_artifact_storage",
        "redis",
        "model_gateway",
        "renderer",
        "browser",
        "budget_grant_verification",
        "auth_jwks",
        "admission",
      ],
      properties: {
        database: COMPONENT_SCHEMA,
        migration: COMPONENT_SCHEMA,
        temporal_control_plane: COMPONENT_SCHEMA,
        worker: COMPONENT_SCHEMA,
        platform_worker: RETIRED_COMPONENT_SCHEMA,
        outbox_relay: COMPONENT_SCHEMA,
        api_runtime: COMPONENT_SCHEMA,
        storage: RETIRED_COMPONENT_SCHEMA,
        generic_artifact_storage: COMPONENT_SCHEMA,
        redis: COMPONENT_SCHEMA,
        model_gateway: COMPONENT_SCHEMA,
        renderer: RETIRED_COMPONENT_SCHEMA,
        browser: RETIRED_COMPONENT_SCHEMA,
        budget_grant_verification: RETIRED_COMPONENT_SCHEMA,
        auth_jwks: COMPONENT_SCHEMA,
        admission: COMPONENT_SCHEMA,
      },
    },
  },
};
