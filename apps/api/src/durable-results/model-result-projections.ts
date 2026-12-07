import { queryPlanSearchCategoriesSchema } from '../ai-tasks/query-plan-search-categories.schema';
import { cleanDirectoryListingLocation } from '../discovery/directory-record-cleaner';
import { isContactFreeText } from '../discovery/raw-source-provider-normalizer';
import { projectionInvalid, ownDataRecord, denseArray, field, hasField, readModelResult, stringSchema, numberSchema, arraySchema, objectSchema, optionalObjectSchema, modelResultSchema, restoreModelResult, projectModelResultEnvelope, type JsonSchema, type UnknownRecord } from "./model-result-projection-helpers";
import { marketCandidateGenerationProjection } from "./market-candidate-generation.projection";
import { MAX_CONTACTS_PER_DISCOVERY_ADAPTER } from "../discovery/execution-envelope";
import type { TypedProjectionSchema } from "./durable-result-strategy";
import { TypedProjectionRegistry } from "./typed-projection.registry";
import type { TypedProjectionDefinition } from "./typed-projection.types";
export const MODEL_RESULT_TASK_IDS = Object.freeze([
  "company_understanding.extract_claims",
  "company_understanding.extract_profile",
  "company_understanding.extract_offerings",
  "seller_document.analyze",
  "icp.design",
  "discovery.query_plan",
  "taxonomy.normalize",
  "discovery.qualify_fit",
  "discovery.quick_judge",
  "discovery.extract_company",
  "discovery.extract_list",
  "discovery.extract_directory_members",
  "contact.find_decision_makers",
  "discovery.classify_trade_role",
  "discovery.web_search_candidates",
  "outreach.first_contact_draft",
  "campaign.plan",
  "market.candidates.generate",
] as const);
export type ModelResultTaskId = (typeof MODEL_RESULT_TASK_IDS)[number];
export const MODEL_RESULT_PROJECTION_SCHEMAS = Object.freeze({
  "company_understanding.extract_claims": "understanding-claims/v1",
  "company_understanding.extract_profile": "understanding-profile/v1",
  "company_understanding.extract_offerings": "understanding-offerings/v1",
  "seller_document.analyze": "seller-document-analyze/v1",
  "icp.design": "icp-design/v1",
  "discovery.query_plan": "icp-query-plan/v1",
  "taxonomy.normalize": "taxonomy-code/v1",
  "discovery.qualify_fit": "fit-judgment/v1",
  "discovery.quick_judge": "quick-judgment/v1",
  "discovery.extract_company": "discovery-extract-company/v1",
  "discovery.extract_list": "discovery-extract-list/v1",
  "discovery.extract_directory_members": "discovery-extract-directory-members/v1",
  "contact.find_decision_makers": "contact-decision-makers/v1",
  "discovery.classify_trade_role": "discovery-classify-trade-role/v1",
  "discovery.web_search_candidates": "discovery-web-search-candidates/v1",
  "outreach.first_contact_draft": "outreach-first-contact-draft/v1",
  "campaign.plan": "campaign-plan/v1",
  "market.candidates.generate": "market-candidates-generation/v1",
} satisfies Readonly<Record<ModelResultTaskId, TypedProjectionSchema>>);
const ICP_ATTRIBUTE_KEYS = [
  "direct_product_synonyms",
  "adjacent_applications",
  "industry",
  "sub_industry",
  "region",
  "country",
  "employee_count",
  "revenue",
  "certifications",
  "keywords",
  "tech",
  "business_model",
  "end_markets",
  "product",
  "trade_side",
  "installation_delivery",
] as const;
const QUERY_FILTER_KEYS = [
  "industry",
  "sub_industry",
  "country",
  "region",
  "source_hint",
  "area_name",
  "hs_code",
  "cpv",
  "buyer_country",
  "product",
  "product_code",
  "trade_side",
  "establishment_type",
  "iso_country",
  "since_days",
] as const;
const OFFERING_ATTRIBUTE_KEYS = [
  "moq",
  "lead_time",
  "materials",
  "params",
  "certifications",
] as const;
function projectStringArray(value: unknown): unknown[] {
  return denseArray(value).map((entry) => entry);
}
function projectFactValue(value: unknown): unknown {
  if (
    value === null ||
    typeof value === "string" ||
    typeof value === "number" ||
    typeof value === "boolean"
  )
    return value;
  if (Array.isArray(value)) {
    return denseArray(value).map((entry) => {
      if (
        typeof entry !== "string" &&
        typeof entry !== "number" &&
        typeof entry !== "boolean" &&
        entry !== null
      )
        projectionInvalid();
      return entry;
    });
  }
  projectionInvalid();
}
function projectFactEntries(
  value: unknown,
  allowedKeys: readonly string[],
): unknown[] {
  const record = ownDataRecord(value, allowedKeys, []);
  return Object.keys(record)
    .sort()
    .map((key) => ({
      key,
      value: projectFactValue(field(record, key)),
    }));
}
function restoreFactValue(value: unknown): unknown {
  return Array.isArray(value) ? value.map((entry) => entry) : value;
}
function restoreFactEntries(value: unknown): UnknownRecord {
  const restored: UnknownRecord = {};
  let previousKey: string | undefined;
  for (const entry of value as readonly { key: string; value: unknown }[]) {
    if (previousKey !== undefined && entry.key <= previousKey)
      projectionInvalid();
    previousKey = entry.key;
    Object.defineProperty(restored, entry.key, {
      configurable: true,
      enumerable: true,
      value: restoreFactValue(entry.value),
      writable: true,
    });
  }
  return restored;
}
const FACT_SCALAR_SCHEMA: JsonSchema = {
  oneOf: [
    stringSchema(2000),
    numberSchema(-1_000_000_000_000_000, 1_000_000_000_000_000),
    { type: "boolean" },
    { type: "null" },
  ],
};
const FACT_VALUE_SCHEMA: JsonSchema = {
  oneOf: [
    ...(FACT_SCALAR_SCHEMA.oneOf as JsonSchema[]),
    arraySchema(32, FACT_SCALAR_SCHEMA),
  ],
};
const RULE_SCALAR_SCHEMA: JsonSchema = {
  oneOf: [
    stringSchema(1000),
    numberSchema(-1_000_000_000_000_000, 1_000_000_000_000_000),
    { type: "boolean" },
    { type: "null" },
  ],
};
const RULE_VALUE_SCHEMA: JsonSchema = {
  oneOf: [
    ...(RULE_SCALAR_SCHEMA.oneOf as JsonSchema[]),
    arraySchema(32, RULE_SCALAR_SCHEMA),
  ],
};
const factEntriesSchema = (
  keys: readonly string[],
  value: JsonSchema,
): JsonSchema =>
  arraySchema(
    32,
    objectSchema({ key: stringSchema(120, { enum: [...keys] }), value }, [
      "key",
      "value",
    ]),
  );
const claimsDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "understanding-claims/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        claims: arraySchema(
          64,
          objectSchema(
            {
              type: stringSchema(80),
              statement: stringSchema(4000),
              evidence: stringSchema(2000),
              confidence: numberSchema(0, 1),
            },
            ["type", "statement", "confidence"],
          ),
        ),
      },
      ["claims"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["claims"], ["claims"]);
    return projectModelResultEnvelope(result, {
      claims: denseArray(field(result.data, "claims")).map((claim) => {
        const source = ownDataRecord(
          claim,
          ["type", "statement", "evidence", "confidence"],
          ["type", "statement", "confidence"],
        );
        return {
          type: field(source, "type"),
          statement: field(source, "statement"),
          ...(hasField(source, "evidence")
            ? { evidence: field(source, "evidence") }
            : {}),
          confidence: field(source, "confidence"),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { claims: readonly UnknownRecord[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      claims: result.data.claims.map((claim) => ({
        type: claim.type,
        statement: claim.statement,
        ...(hasField(claim, "evidence") ? { evidence: claim.evidence } : {}),
        confidence: claim.confidence,
      })),
    });
  },
};
const profileDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "understanding-profile/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        industry: stringSchema(500),
        summary: stringSchema(8000),
        businessActivity: stringSchema(16, { enum: ["manufacturing", "service", "distribution", "utility", "unknown"] }),
      },
      ["industry", "summary"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["industry", "summary", "businessActivity"],
      ["industry", "summary"],
    );
    return projectModelResultEnvelope(result, {
      industry: field(result.data, "industry"),
      summary: field(result.data, "summary"),
      ...(hasField(result.data, "businessActivity") ? { businessActivity: field(result.data, "businessActivity") } : {}),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { industry: string; summary: string; businessActivity?: string };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      industry: result.data.industry,
      summary: result.data.summary,
      ...(result.data.businessActivity ? { businessActivity: result.data.businessActivity } : {}),
    });
  },
};
const offeringSchema = objectSchema(
  {
    name: stringSchema(500),
    description: stringSchema(4000),
    factEntries: factEntriesSchema(OFFERING_ATTRIBUTE_KEYS, RULE_VALUE_SCHEMA),
    evidence: stringSchema(2000),
    confidence: numberSchema(0, 1),
  },
  ["name", "confidence"],
);
const offeringsDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "understanding-offerings/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        offerings: arraySchema(128, offeringSchema),
      },
      ["offerings"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["offerings"], ["offerings"]);
    return projectModelResultEnvelope(result, {
      offerings: denseArray(field(result.data, "offerings")).map((offering) => {
        const source = ownDataRecord(
          offering,
          ["name", "description", "attributes", "evidence", "confidence"],
          ["name", "confidence"],
        );
        return {
          name: field(source, "name"),
          ...(hasField(source, "description")
            ? { description: field(source, "description") }
            : {}),
          ...(hasField(source, "attributes")
            ? {
                factEntries: projectFactEntries(
                  field(source, "attributes"),
                  OFFERING_ATTRIBUTE_KEYS,
                ),
              }
            : {}),
          ...(hasField(source, "evidence")
            ? { evidence: field(source, "evidence") }
            : {}),
          confidence: field(source, "confidence"),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { offerings: readonly UnknownRecord[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      offerings: result.data.offerings.map((offering) => ({
        name: offering.name,
        ...(hasField(offering, "description")
          ? { description: offering.description }
          : {}),
        ...(hasField(offering, "factEntries")
          ? { attributes: restoreFactEntries(offering.factEntries) }
          : {}),
        ...(hasField(offering, "evidence")
          ? { evidence: offering.evidence }
          : {}),
        confidence: offering.confidence,
      })),
    });
  },
};
const icpDesignDataSchema = objectSchema(
  {
    name: stringSchema(200),
    companyAttributeEntries: factEntriesSchema(
      ICP_ATTRIBUTE_KEYS,
      FACT_VALUE_SCHEMA,
    ),
    painPoints: arraySchema(8, stringSchema(2000)),
    triggerSignals: arraySchema(8, stringSchema(2000)),
    exclusions: arraySchema(8, stringSchema(2000)),
    valueProps: arraySchema(8, stringSchema(2000)),
    targetMarkets: arraySchema(8, stringSchema(300)),
    personas: arraySchema(
      8,
      objectSchema(
        {
          title: stringSchema(200),
          goals: arraySchema(4, stringSchema(500)),
          painPoints: arraySchema(4, stringSchema(500)),
        },
        ["title", "goals", "painPoints"],
      ),
    ),
    buyingCommittee: arraySchema(
      32,
      objectSchema(
        {
          role: stringSchema(80),
          title: stringSchema(200),
          concerns: arraySchema(4, stringSchema(500)),
        },
        ["role", "title", "concerns"],
      ),
    ),
    qualificationRules: arraySchema(
      64,
      objectSchema(
        {
          kind: stringSchema(20, {
            enum: ["MUST_HAVE", "NICE_TO_HAVE", "EXCLUSION"],
          }),
          field: stringSchema(200),
          operator: stringSchema(80, {
            enum: [
              "eq",
              "neq",
              "in",
              "not_in",
              "contains",
              "not_contains",
              "gte",
              "lte",
              "matches",
            ],
          }),
          value: RULE_VALUE_SCHEMA,
          weight: numberSchema(0, 100),
          rationale: stringSchema(2000),
        },
        ["kind", "field", "operator", "value"],
      ),
    ),
  },
  [
    "name",
    "companyAttributeEntries",
    "painPoints",
    "triggerSignals",
    "exclusions",
    "valueProps",
    "targetMarkets",
    "personas",
    "buyingCommittee",
    "qualificationRules",
  ],
);
const icpDesignDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "icp-design/v1",
  jsonSchema: modelResultSchema(icpDesignDataSchema),
  project(raw) {
    const dataKeys = [
      "name",
      "company_attributes",
      "pain_points",
      "trigger_signals",
      "exclusions",
      "value_props",
      "target_markets",
      "personas",
      "buying_committee",
      "qualification_rules",
    ];
    const result = readModelResult(raw, dataKeys, dataKeys);
    return projectModelResultEnvelope(result, {
      name: field(result.data, "name"),
      companyAttributeEntries: projectFactEntries(
        field(result.data, "company_attributes"),
        ICP_ATTRIBUTE_KEYS,
      ),
      painPoints: projectStringArray(field(result.data, "pain_points")),
      triggerSignals: projectStringArray(field(result.data, "trigger_signals")),
      exclusions: projectStringArray(field(result.data, "exclusions")),
      valueProps: projectStringArray(field(result.data, "value_props")),
      targetMarkets: projectStringArray(field(result.data, "target_markets")),
      personas: denseArray(field(result.data, "personas")).map((persona) => {
        const source = ownDataRecord(
          persona,
          ["title", "goals", "pain_points"],
          ["title", "goals", "pain_points"],
        );
        return {
          title: field(source, "title"),
          goals: projectStringArray(field(source, "goals")),
          painPoints: projectStringArray(field(source, "pain_points")),
        };
      }),
      buyingCommittee: denseArray(field(result.data, "buying_committee")).map(
        (buyer) => {
          const source = ownDataRecord(
            buyer,
            ["role", "title", "concerns"],
            ["role", "title", "concerns"],
          );
          return {
            role: field(source, "role"),
            title: field(source, "title"),
            concerns: projectStringArray(field(source, "concerns")),
          };
        },
      ),
      qualificationRules: denseArray(
        field(result.data, "qualification_rules"),
      ).map((rule) => {
        const source = ownDataRecord(
          rule,
          ["kind", "field", "operator", "value", "weight", "rationale"],
          ["kind", "field", "operator", "value"],
        );
        return {
          kind: field(source, "kind"),
          field: field(source, "field"),
          operator: field(source, "operator"),
          value: projectFactValue(field(source, "value")),
          ...(hasField(source, "weight")
            ? { weight: field(source, "weight") }
            : {}),
          ...(hasField(source, "rationale")
            ? { rationale: field(source, "rationale") }
            : {}),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord & {
        companyAttributeEntries: unknown;
        painPoints: readonly string[];
        triggerSignals: readonly string[];
        exclusions: readonly string[];
        valueProps: readonly string[];
        targetMarkets: readonly string[];
        personas: readonly UnknownRecord[];
        buyingCommittee: readonly UnknownRecord[];
        qualificationRules: readonly UnknownRecord[];
      };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      name: result.data.name,
      company_attributes: restoreFactEntries(
        result.data.companyAttributeEntries,
      ),
      pain_points: [...result.data.painPoints],
      trigger_signals: [...result.data.triggerSignals],
      exclusions: [...result.data.exclusions],
      value_props: [...result.data.valueProps],
      target_markets: [...result.data.targetMarkets],
      personas: result.data.personas.map((persona) => ({
        title: persona.title,
        goals: [...(persona.goals as string[])],
        pain_points: [...(persona.painPoints as string[])],
      })),
      buying_committee: result.data.buyingCommittee.map((buyer) => ({
        role: buyer.role,
        title: buyer.title,
        concerns: [...(buyer.concerns as string[])],
      })),
      qualification_rules: result.data.qualificationRules.map((rule) => ({
        kind: rule.kind,
        field: rule.field,
        operator: rule.operator,
        value: restoreFactValue(rule.value),
        ...(hasField(rule, "weight") ? { weight: rule.weight } : {}),
        ...(hasField(rule, "rationale") ? { rationale: rule.rationale } : {}),
      })),
    });
  },
};
const queryPlanDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "icp-query-plan/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        queries: arraySchema(
          64,
          objectSchema(
            {
              sourceClass: stringSchema(80, {
                enum: [
                  "trade_data",
                  "b2b_company_person",
                  "company_registry",
                  "public_intelligence",
                  "industry_data",
                ],
              }),
              filterEntries: factEntriesSchema(
                QUERY_FILTER_KEYS,
                RULE_VALUE_SCHEMA,
              ),
              keywords: arraySchema(32, stringSchema(200)),
              rationale: stringSchema(4000),
              priority: numberSchema(1, 10_000, true),
            },
            [
              "sourceClass",
              "filterEntries",
              "keywords",
              "rationale",
              "priority",
            ],
          ),
        ),
        searchProductCategories: queryPlanSearchCategoriesSchema,
        estimatedVolume: numberSchema(0, 1_000_000_000, true),
      },
      ["queries", "estimatedVolume"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["queries", "estimated_volume", "search_product_categories"],
      ["queries", "estimated_volume"],
    );
    return projectModelResultEnvelope(result, {
      queries: denseArray(field(result.data, "queries")).map((query) => {
        const source = ownDataRecord(
          query,
          ["source_class", "filters", "keywords", "rationale", "priority"],
          ["source_class", "filters", "keywords", "rationale", "priority"],
        );
        return {
          sourceClass: field(source, "source_class"),
          filterEntries: projectFactEntries(
            field(source, "filters"),
            QUERY_FILTER_KEYS,
          ),
          keywords: projectStringArray(field(source, "keywords")),
          rationale: field(source, "rationale"),
          priority: field(source, "priority"),
        };
      }),
      estimatedVolume: field(result.data, "estimated_volume"),
      ...(hasField(result.data, "search_product_categories") ? {
        searchProductCategories: denseArray(field(result.data, "search_product_categories")).map((entry) => {
          const group = ownDataRecord(entry, ["language", "terms"], ["language", "terms"]);
          const keys = ["term", "confirmedProduct", "reason"];
          return {
            language: field(group, "language"),
            terms: denseArray(field(group, "terms")).map((term) => ownDataRecord(term, keys, keys)),
          };
        }),
      } : {}),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { queries: readonly UnknownRecord[]; estimatedVolume: number; searchProductCategories?: unknown };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      queries: result.data.queries.map((query) => ({
        source_class: query.sourceClass,
        filters: restoreFactEntries(query.filterEntries),
        keywords: [...(query.keywords as string[])],
        rationale: query.rationale,
        priority: query.priority,
      })),
      estimated_volume: result.data.estimatedVolume,
      ...(hasField(result.data, "searchProductCategories") ? {
        search_product_categories: result.data.searchProductCategories,
      } : {}),
    });
  },
};
const taxonomyDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "taxonomy-code/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        code: { type: ["string", "null"], maxLength: 80 },
      },
      ["code"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["code"], ["code"]);
    return projectModelResultEnvelope(result, {
      code: field(result.data, "code"),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { code: string | null };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, { code: result.data.code });
  },
};
const fitDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "fit-judgment/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        verdict: stringSchema(8, { enum: ["match", "weak", "mismatch"] }),
        materialGate: stringSchema(1000),
        roleGate: stringSchema(1000),
        processGate: stringSchema(1000),
        businessModelGate: stringSchema(1000),
        reasons: arraySchema(16, stringSchema(1000)),
      },
      [
        "verdict",
        "materialGate",
        "roleGate",
        "processGate",
        "businessModelGate",
        "reasons",
      ],
    ),
  ),
  project(raw) {
    const dataKeys = [
      "verdict",
      "material_gate",
      "role_gate",
      "process_gate",
      "business_model_gate",
      "reasons",
    ];
    const result = readModelResult(raw, dataKeys, dataKeys);
    return projectModelResultEnvelope(result, {
      verdict: field(result.data, "verdict"),
      materialGate: field(result.data, "material_gate"),
      roleGate: field(result.data, "role_gate"),
      processGate: field(result.data, "process_gate"),
      businessModelGate: field(result.data, "business_model_gate"),
      reasons: projectStringArray(field(result.data, "reasons")),
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord & { reasons: readonly string[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      verdict: result.data.verdict,
      material_gate: result.data.materialGate,
      role_gate: result.data.roleGate,
      process_gate: result.data.processGate,
      business_model_gate: result.data.businessModelGate,
      reasons: [...result.data.reasons],
    });
  },
};
const quickJudgeDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "quick-judgment/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        judgments: arraySchema(
          8,
          objectSchema(
            {
              index: numberSchema(0, 7, true),
              verdict: stringSchema(8, { enum: ["match", "weak", "mismatch"] }),
              reason: stringSchema(1000),
            },
            ["index", "verdict", "reason"],
          ),
        ),
      },
      ["judgments"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["judgments"], ["judgments"]);
    return projectModelResultEnvelope(result, {
      judgments: denseArray(field(result.data, "judgments")).map((item) => {
        const source = ownDataRecord(
          item,
          ["index", "verdict", "reason"],
          ["index", "verdict", "reason"],
        );
        return {
          index: field(source, "index"),
          verdict: field(source, "verdict"),
          reason: field(source, "reason"),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { judgments: readonly UnknownRecord[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      judgments: result.data.judgments.map((judgment) => ({
        index: judgment.index,
        verdict: judgment.verdict,
        reason: judgment.reason,
      })),
    });
  },
};
const companyDataProperties: Readonly<Record<string, JsonSchema>> = {
  isCompanySite: { type: "boolean" },
  name: stringSchema(500),
  country: stringSchema(300),
  industry: stringSchema(300),
  employeeCount: {
    type: ["integer", "null"],
    minimum: 0,
    maximum: 1_000_000_000,
  },
  products: arraySchema(32, stringSchema(500)),
  keywords: arraySchema(32, stringSchema(300)),
  evidence: stringSchema(2000),
  confidence: numberSchema(0, 1),
};
const companyDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "discovery-extract-company/v1",
  jsonSchema: modelResultSchema(
    optionalObjectSchema(companyDataProperties, ["isCompanySite"]),
  ),
  project(raw) {
    const rawKeys = [
      "is_company_site",
      "name",
      "country",
      "industry",
      "employee_count",
      "products",
      "keywords",
      "evidence",
      "confidence",
    ];
    const result = readModelResult(raw, rawKeys, ["is_company_site"]);
    return projectModelResultEnvelope(result, {
      isCompanySite: field(result.data, "is_company_site"),
      ...(hasField(result.data, "name")
        ? { name: field(result.data, "name") }
        : {}),
      ...(hasField(result.data, "country")
        ? { country: field(result.data, "country") }
        : {}),
      ...(hasField(result.data, "industry")
        ? { industry: field(result.data, "industry") }
        : {}),
      ...(hasField(result.data, "employee_count")
        ? { employeeCount: field(result.data, "employee_count") }
        : {}),
      ...(hasField(result.data, "products")
        ? { products: projectStringArray(field(result.data, "products")) }
        : {}),
      ...(hasField(result.data, "keywords")
        ? { keywords: projectStringArray(field(result.data, "keywords")) }
        : {}),
      ...(hasField(result.data, "evidence")
        ? { evidence: field(result.data, "evidence") }
        : {}),
      ...(hasField(result.data, "confidence")
        ? { confidence: field(result.data, "confidence") }
        : {}),
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord;
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      is_company_site: result.data.isCompanySite,
      ...(hasField(result.data, "name") ? { name: result.data.name } : {}),
      ...(hasField(result.data, "country")
        ? { country: result.data.country }
        : {}),
      ...(hasField(result.data, "industry")
        ? { industry: result.data.industry }
        : {}),
      ...(hasField(result.data, "employeeCount")
        ? { employee_count: result.data.employeeCount }
        : {}),
      ...(hasField(result.data, "products")
        ? { products: [...(result.data.products as string[])] }
        : {}),
      ...(hasField(result.data, "keywords")
        ? { keywords: [...(result.data.keywords as string[])] }
        : {}),
      ...(hasField(result.data, "evidence")
        ? { evidence: result.data.evidence }
        : {}),
      ...(hasField(result.data, "confidence")
        ? { confidence: result.data.confidence }
        : {}),
    });
  },
};
const listDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "discovery-extract-list/v1",
  jsonSchema: modelResultSchema(
    optionalObjectSchema(
      {
        isDirectory: { type: "boolean" },
        listKind: stringSchema(80, {
          enum: [
            "association_members",
            "trade_fair_exhibitors",
            "industry_directory",
            "other",
          ],
        }),
        companies: arraySchema(
          128,
          objectSchema(
            {
              name: stringSchema(500),
              website: stringSchema(2048),
              location: stringSchema(500),
              detailUrl: stringSchema(2048),
              productEvidence: stringSchema(300),
              salesRoleEvidence: stringSchema(300),
              productMismatchEvidence: stringSchema(300),
              salesRoleMismatchEvidence: stringSchema(300),
            },
            ["name"],
          ),
        ),
        hasNextPage: { type: "boolean" },
      },
      ["isDirectory", "companies"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["is_directory", "list_kind", "companies", "has_next_page"],
      ["is_directory", "companies"],
    );
    return projectModelResultEnvelope(result, {
      isDirectory: field(result.data, "is_directory"),
      ...(hasField(result.data, "list_kind")
        ? { listKind: field(result.data, "list_kind") }
        : {}),
      companies: denseArray(field(result.data, "companies")).map((company) => {
        const source = ownDataRecord(
          company,
          [
            "name", "website", "location", "detail_url", "product_evidence", "sales_role_evidence",
            "product_mismatch_evidence", "sales_role_mismatch_evidence",
          ],
          ["name"],
        );
        const productEvidence = field(source, "product_evidence");
        const salesRoleEvidence = field(source, "sales_role_evidence");
        const productMismatchEvidence = field(source, "product_mismatch_evidence");
        const salesRoleMismatchEvidence = field(source, "sales_role_mismatch_evidence");
        const location = cleanDirectoryListingLocation(field(source, "location"));
        return {
          name: field(source, "name"),
          ...(isContactFreeText(productEvidence) ? { productEvidence } : {}),
          ...(isContactFreeText(salesRoleEvidence) ? { salesRoleEvidence } : {}),
          ...(isContactFreeText(productMismatchEvidence) ? { productMismatchEvidence } : {}),
          ...(isContactFreeText(salesRoleMismatchEvidence) ? { salesRoleMismatchEvidence } : {}),
          ...(hasField(source, "website")
            ? { website: field(source, "website") }
            : {}),
          ...(location ? { location } : {}),
          ...(hasField(source, "detail_url")
            ? { detailUrl: field(source, "detail_url") }
            : {}),
        };
      }),
      ...(hasField(result.data, "has_next_page")
        ? { hasNextPage: field(result.data, "has_next_page") }
        : {}),
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord & { companies: readonly UnknownRecord[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      is_directory: result.data.isDirectory,
      ...(hasField(result.data, "listKind")
        ? { list_kind: result.data.listKind }
        : {}),
      companies: result.data.companies.map((company) => ({
        name: company.name,
        ...(hasField(company, "productEvidence") ? { product_evidence: company.productEvidence } : {}),
        ...(hasField(company, "salesRoleEvidence") ? { sales_role_evidence: company.salesRoleEvidence } : {}),
        ...(hasField(company, "productMismatchEvidence") ? { product_mismatch_evidence: company.productMismatchEvidence } : {}),
        ...(hasField(company, "salesRoleMismatchEvidence") ? { sales_role_mismatch_evidence: company.salesRoleMismatchEvidence } : {}),
        ...(hasField(company, "website") ? { website: company.website } : {}),
        ...(hasField(company, "location")
          ? { location: company.location }
          : {}),
        ...(hasField(company, "detailUrl")
          ? { detail_url: company.detailUrl }
          : {}),
      })),
      ...(hasField(result.data, "hasNextPage")
        ? { has_next_page: result.data.hasNextPage }
        : {}),
    });
  },
};
const VERIFIED_DIRECTORY_REASON_CODE_RE = /^[a-z][A-Za-z0-9_.]{1,63}$/u;

const directoryMemberContactSchema = optionalObjectSchema(
  {
    fullName: stringSchema(200),
    title: stringSchema(200),
    email: stringSchema(320),
    phone: stringSchema(80),
  },
  ["fullName"],
);
const directoryMemberChannelSchema = objectSchema(
  {
    channel: stringSchema(16, { enum: ["email", "phone"] }),
    value: stringSchema(320),
  },
  ["channel", "value"],
);
const directoryMemberAddressSchema = optionalObjectSchema(
  {
    raw: stringSchema(1000),
    street: stringSchema(300),
    streetNumber: stringSchema(300),
    postalCode: stringSchema(32),
    city: stringSchema(300),
    region: stringSchema(300),
    country: stringSchema(8),
  },
  ["raw"],
);
const directoryDroppedFieldCountSchema = objectSchema(
  {
    reason: stringSchema(64),
    count: numberSchema(1, 100_000, true),
  },
  ["reason", "count"],
);
const directoryCardRejectionSchema = objectSchema(
  {
    ordinal: numberSchema(1, 256, true),
    clause: stringSchema(64),
  },
  ["ordinal", "clause"],
);
const directoryVerificationSummarySchema = objectSchema(
  {
    rawMembers: numberSchema(0, 256, true),
    verifiedMembers: numberSchema(0, 256, true),
    droppedFields: arraySchema(64, directoryDroppedFieldCountSchema),
  },
  ["rawMembers", "verifiedMembers", "droppedFields"],
);
/**
 * Fail-closed verified-only projection for `discovery.extract_directory_members`:
 * physically rejects raw unverified model output (missing `verification_status: 'verified'`
 * or containing unverified `*_anchor` snippets) so dropped/cross-bound PII is never persisted.
 */
const directoryMembersDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "discovery-extract-directory-members/v1",
  jsonSchema: modelResultSchema(
    optionalObjectSchema(
      {
        verificationStatus: stringSchema(16, { enum: ["verified"] }),
        isDirectory: { type: "boolean" },
        listKind: stringSchema(80, {
          enum: [
            "association_members",
            "trade_fair_exhibitors",
            "industry_directory",
            "other",
          ],
        }),
        hasNextPage: { type: "boolean" },
        members: arraySchema(
          64,
          optionalObjectSchema(
            {
              ordinal: numberSchema(1, 256, true),
              name: stringSchema(300),
              websiteUrl: stringSchema(1024),
              websiteDomain: stringSchema(255),
              detailUrl: stringSchema(1024),
              contacts: arraySchema(20, directoryMemberContactSchema),
              channels: arraySchema(20, directoryMemberChannelSchema),
              address: directoryMemberAddressSchema,
              businessEvidence: stringSchema(300),
              rawSpanStart: numberSchema(0, 500_000, true),
              rawSpanEnd: numberSchema(0, 500_000, true),
              phoneCountryHint: stringSchema(8),
              truncatedBySentinel: stringSchema(32, {
                enum: [
                  "card_boundary",
                  "heading",
                  "external_domain",
                  "pagination",
                  "rejected_member",
                ],
              }),
            },
            ["ordinal", "name", "contacts", "channels", "rawSpanStart", "rawSpanEnd"],
          ),
        ),
        summary: directoryVerificationSummarySchema,
        cardRejections: arraySchema(256, directoryCardRejectionSchema),
      },
      ["verificationStatus", "isDirectory", "members", "summary", "cardRejections"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      [
        "verification_status",
        "is_directory",
        "list_kind",
        "has_next_page",
        "members",
        "summary",
        "card_rejections",
      ],
      ["verification_status", "is_directory", "members", "summary", "card_rejections"],
    );
    if (field(result.data, "verification_status") !== "verified") {
      throw new Error("MODEL_RESULT_REPLAY_INVALID");
    }
    const summarySrc = ownDataRecord(
      field(result.data, "summary"),
      ["raw_members", "verified_members", "dropped_fields"],
      ["raw_members", "verified_members", "dropped_fields"],
    );
    const droppedFields = denseArray(field(summarySrc, "dropped_fields")).map((entry) => {
      const rec = ownDataRecord(entry, ["reason", "count"], ["reason", "count"]);
      const reason = field(rec, "reason");
      if (typeof reason !== "string" || !VERIFIED_DIRECTORY_REASON_CODE_RE.test(reason)) {
        throw new Error("MODEL_RESULT_REPLAY_INVALID");
      }
      return {
        reason,
        count: field(rec, "count"),
      };
    });
    const cardRejections = denseArray(field(result.data, "card_rejections")).map((entry) => {
      const rec = ownDataRecord(entry, ["ordinal", "clause"], ["ordinal", "clause"]);
      const clause = field(rec, "clause");
      if (typeof clause !== "string" || !VERIFIED_DIRECTORY_REASON_CODE_RE.test(clause)) {
        throw new Error("MODEL_RESULT_REPLAY_INVALID");
      }
      return {
        ordinal: field(rec, "ordinal"),
        clause,
      };
    });
    return projectModelResultEnvelope(result, {
      verificationStatus: "verified",
      isDirectory: field(result.data, "is_directory"),
      ...(hasField(result.data, "list_kind")
        ? { listKind: field(result.data, "list_kind") }
        : {}),
      ...(hasField(result.data, "has_next_page")
        ? { hasNextPage: field(result.data, "has_next_page") }
        : {}),
      members: denseArray(field(result.data, "members")).map((member) => {
        const source = ownDataRecord(
          member,
          [
            "ordinal",
            "name",
            "website_url",
            "website_domain",
            "detail_url",
            "contacts",
            "channels",
            "address",
            "business_evidence",
            "raw_span_start",
            "raw_span_end",
            "phone_country_hint",
            "truncated_by_sentinel",
          ],
          ["ordinal", "name", "contacts", "channels", "raw_span_start", "raw_span_end"],
        );
        const businessEvidence = hasField(source, "business_evidence")
          ? field(source, "business_evidence")
          : undefined;
        return {
          ordinal: field(source, "ordinal"),
          name: field(source, "name"),
          ...(hasField(source, "website_url")
            ? { websiteUrl: field(source, "website_url") }
            : {}),
          ...(hasField(source, "website_domain")
            ? { websiteDomain: field(source, "website_domain") }
            : {}),
          ...(hasField(source, "detail_url")
            ? { detailUrl: field(source, "detail_url") }
            : {}),
          contacts: denseArray(field(source, "contacts")).map((contact) => {
            const rec = ownDataRecord(
              contact,
              ["fullName", "title", "email", "phone"],
              ["fullName"],
            );
            return {
              fullName: field(rec, "fullName"),
              ...(hasField(rec, "title") ? { title: field(rec, "title") } : {}),
              ...(hasField(rec, "email") ? { email: field(rec, "email") } : {}),
              ...(hasField(rec, "phone") ? { phone: field(rec, "phone") } : {}),
            };
          }),
          channels: denseArray(field(source, "channels")).map((channel) => {
            const rec = ownDataRecord(
              channel,
              ["channel", "value"],
              ["channel", "value"],
            );
            return {
              channel: field(rec, "channel"),
              value: field(rec, "value"),
            };
          }),
          ...(hasField(source, "address")
            ? (() => {
                const rec = ownDataRecord(
                  field(source, "address"),
                  ["raw", "street", "streetNumber", "postalCode", "city", "region", "country"],
                  ["raw"],
                );
                return {
                  address: {
                    raw: field(rec, "raw"),
                    ...(hasField(rec, "street") ? { street: field(rec, "street") } : {}),
                    ...(hasField(rec, "streetNumber")
                      ? { streetNumber: field(rec, "streetNumber") }
                      : {}),
                    ...(hasField(rec, "postalCode")
                      ? { postalCode: field(rec, "postalCode") }
                      : {}),
                    ...(hasField(rec, "city") ? { city: field(rec, "city") } : {}),
                    ...(hasField(rec, "region") ? { region: field(rec, "region") } : {}),
                    ...(hasField(rec, "country") ? { country: field(rec, "country") } : {}),
                  },
                };
              })()
            : {}),
          ...(businessEvidence !== undefined && isContactFreeText(businessEvidence)
            ? { businessEvidence }
            : {}),
          rawSpanStart: field(source, "raw_span_start"),
          rawSpanEnd: field(source, "raw_span_end"),
          ...(hasField(source, "phone_country_hint")
            ? { phoneCountryHint: field(source, "phone_country_hint") }
            : {}),
          ...(hasField(source, "truncated_by_sentinel")
            ? { truncatedBySentinel: field(source, "truncated_by_sentinel") }
            : {}),
        };
      }),
      summary: {
        rawMembers: field(summarySrc, "raw_members"),
        verifiedMembers: field(summarySrc, "verified_members"),
        droppedFields,
      },
      cardRejections,
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord & {
        members: readonly UnknownRecord[];
        summary: UnknownRecord & { droppedFields: readonly UnknownRecord[] };
        cardRejections: readonly UnknownRecord[];
      };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      verification_status: result.data.verificationStatus,
      is_directory: result.data.isDirectory,
      ...(hasField(result.data, "listKind")
        ? { list_kind: result.data.listKind }
        : {}),
      ...(hasField(result.data, "hasNextPage")
        ? { has_next_page: result.data.hasNextPage }
        : {}),
      members: result.data.members.map((member) => ({
        ordinal: member.ordinal,
        name: member.name,
        ...(hasField(member, "websiteUrl")
          ? { website_url: member.websiteUrl }
          : {}),
        ...(hasField(member, "websiteDomain")
          ? { website_domain: member.websiteDomain }
          : {}),
        ...(hasField(member, "detailUrl")
          ? { detail_url: member.detailUrl }
          : {}),
        contacts: (member.contacts as readonly UnknownRecord[]).map((contact) => ({
          fullName: contact.fullName,
          ...(hasField(contact, "title") ? { title: contact.title } : {}),
          ...(hasField(contact, "email") ? { email: contact.email } : {}),
          ...(hasField(contact, "phone") ? { phone: contact.phone } : {}),
        })),
        channels: (member.channels as readonly UnknownRecord[]).map((channel) => ({
          channel: channel.channel,
          value: channel.value,
        })),
        ...(hasField(member, "address")
          ? (() => {
              const addr = member.address as UnknownRecord;
              return {
                address: {
                  raw: addr.raw,
                  ...(hasField(addr, "street") ? { street: addr.street } : {}),
                  ...(hasField(addr, "streetNumber")
                    ? { streetNumber: addr.streetNumber }
                    : {}),
                  ...(hasField(addr, "postalCode")
                    ? { postalCode: addr.postalCode }
                    : {}),
                  ...(hasField(addr, "city") ? { city: addr.city } : {}),
                  ...(hasField(addr, "region") ? { region: addr.region } : {}),
                  ...(hasField(addr, "country") ? { country: addr.country } : {}),
                },
              };
            })()
          : {}),
        ...(hasField(member, "businessEvidence")
          ? { business_evidence: member.businessEvidence }
          : {}),
        raw_span_start: member.rawSpanStart,
        raw_span_end: member.rawSpanEnd,
        ...(hasField(member, "phoneCountryHint")
          ? { phone_country_hint: member.phoneCountryHint }
          : {}),
        ...(hasField(member, "truncatedBySentinel")
          ? { truncated_by_sentinel: member.truncatedBySentinel }
          : {}),
      })),
      summary: {
        raw_members: result.data.summary.rawMembers,
        verified_members: result.data.summary.verifiedMembers,
        dropped_fields: result.data.summary.droppedFields.map((entry) => ({
          reason: entry.reason,
          count: entry.count,
        })),
      },
      card_rejections: result.data.cardRejections.map((entry) => ({
        ordinal: entry.ordinal,
        clause: entry.clause,
      })),
    });
  },
};
const peopleDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "contact-decision-makers/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        people: arraySchema(
          MAX_CONTACTS_PER_DISCOVERY_ADAPTER,
          optionalObjectSchema(
            {
              fullName: stringSchema(500),
              title: stringSchema(500),
              email: stringSchema(320),
              phone: stringSchema(80),
              department: stringSchema(80),
              seniority: stringSchema(80),
              buyingRole: stringSchema(80),
              isTargetRole: { type: "boolean" },
              evidence: stringSchema(2000),
            },
            ["fullName"],
          ),
        ),
      },
      ["people"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["people"], ["people"]);
    return projectModelResultEnvelope(result, {
      people: denseArray(field(result.data, "people")).map((person) => {
        const source = ownDataRecord(
          person,
          [
            "full_name",
            "title",
            "email",
            "phone",
            "department",
            "seniority",
            "buying_role",
            "is_target_role",
            "evidence",
          ],
          ["full_name"],
        );
        return {
          fullName: field(source, "full_name"),
          ...(hasField(source, "title")
            ? { title: field(source, "title") }
            : {}),
          ...(hasField(source, "email")
            ? { email: field(source, "email") }
            : {}),
          ...(hasField(source, "phone")
            ? { phone: field(source, "phone") }
            : {}),
          ...(hasField(source, "department")
            ? { department: field(source, "department") }
            : {}),
          ...(hasField(source, "seniority")
            ? { seniority: field(source, "seniority") }
            : {}),
          ...(hasField(source, "buying_role")
            ? { buyingRole: field(source, "buying_role") }
            : {}),
          ...(hasField(source, "is_target_role")
            ? { isTargetRole: field(source, "is_target_role") }
            : {}),
          ...(hasField(source, "evidence")
            ? { evidence: field(source, "evidence") }
            : {}),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { people: readonly UnknownRecord[] };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      people: result.data.people.map((person) => ({
        full_name: person.fullName,
        ...(hasField(person, "title") ? { title: person.title } : {}),
        ...(hasField(person, "email") ? { email: person.email } : {}),
        ...(hasField(person, "phone") ? { phone: person.phone } : {}),
        ...(hasField(person, "department")
          ? { department: person.department }
          : {}),
        ...(hasField(person, "seniority")
          ? { seniority: person.seniority }
          : {}),
        ...(hasField(person, "buyingRole")
          ? { buying_role: person.buyingRole }
          : {}),
        ...(hasField(person, "isTargetRole")
          ? { is_target_role: person.isTargetRole }
          : {}),
        ...(hasField(person, "evidence") ? { evidence: person.evidence } : {}),
      })),
    });
  },
};
const TRADE_ROLES = [
  "distributor",
  "wholesaler",
  "manufacturer",
  "mixed",
  "service",
  "other",
] as const;
const tradeRoleDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "discovery-classify-trade-role/v1",
  jsonSchema: modelResultSchema(
    optionalObjectSchema(
      {
        tradeRole: stringSchema(40, { enum: [...TRADE_ROLES] }),
        confidence: numberSchema(0, 1),
        ownManufacturing: { type: "boolean" },
        carriedBrands: arraySchema(30, stringSchema(80)),
        evidence: arraySchema(3, stringSchema(300)),
      },
      ["tradeRole"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["trade_role", "confidence", "own_manufacturing", "carried_brands", "evidence"],
      ["trade_role"],
    );
    return projectModelResultEnvelope(result, {
      tradeRole: field(result.data, "trade_role"),
      ...(hasField(result.data, "confidence")
        ? { confidence: field(result.data, "confidence") }
        : {}),
      ...(hasField(result.data, "own_manufacturing")
        ? { ownManufacturing: field(result.data, "own_manufacturing") }
        : {}),
      ...(hasField(result.data, "carried_brands")
        ? { carriedBrands: projectStringArray(field(result.data, "carried_brands")) }
        : {}),
      ...(hasField(result.data, "evidence")
        ? { evidence: projectStringArray(field(result.data, "evidence")) }
        : {}),
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord;
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      trade_role: result.data.tradeRole,
      ...(hasField(result.data, "confidence")
        ? { confidence: result.data.confidence }
        : {}),
      ...(hasField(result.data, "ownManufacturing")
        ? { own_manufacturing: result.data.ownManufacturing }
        : {}),
      ...(hasField(result.data, "carriedBrands")
        ? { carried_brands: [...(result.data.carriedBrands as string[])] }
        : {}),
      ...(hasField(result.data, "evidence")
        ? { evidence: [...(result.data.evidence as string[])] }
        : {}),
    });
  },
};
const outreachDraftDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "outreach-first-contact-draft/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        subject: stringSchema(200),
        message: stringSchema(1200),
        messageZh: stringSchema(1200),
        usedFacts: arraySchema(40, stringSchema(120)),
      },
      ["subject", "message", "messageZh", "usedFacts"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["subject", "body", "body_zh", "used_facts"],
      ["subject", "body", "body_zh", "used_facts"],
    );
    return projectModelResultEnvelope(result, {
      subject: field(result.data, "subject"),
      // The projected form avoids the substring "body": projection keys are screened for
      // payload/prompt field names and the model's raw body lives under this rename.
      message: field(result.data, "body"),
      messageZh: field(result.data, "body_zh"),
      usedFacts: projectStringArray(field(result.data, "used_facts")),
    });
  },
  restore(projected) {
    const result = projected as {
      data: {
        subject: string;
        message: string;
        messageZh: string;
        usedFacts: readonly string[];
      };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      subject: result.data.subject,
      body: result.data.message,
      body_zh: result.data.messageZh,
      used_facts: [...result.data.usedFacts],
    });
  },
};
/**
 * M2.1 受限 Campaign 规划器：CampaignPlan v0（与 gain-saas M2.0 契约逐字段一致）。
 * 计划只是 propose-only 数据；plan_hash 由 gain-saas 单一权威计算（D-M2.1-b），
 * 引擎侧投影只保证结构封闭、可回放。
 */
const campaignPlanDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "campaign-plan/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        schemaVersion: stringSchema(20, { enum: ["campaign-plan/v0"] }),
        goal: objectSchema(
          {
            objective: stringSchema(500),
            successMetric: stringSchema(200),
          },
          ["objective"],
        ),
        audience: objectSchema(
          {
            icpIds: { ...arraySchema(20, stringSchema(36)), minItems: 1 },
            sizeCap: numberSchema(1, 1000, true),
          },
          ["icpIds", "sizeCap"],
        ),
        motions: {
          ...arraySchema(
            5,
            objectSchema(
              {
                type: stringSchema(20, { enum: ["discovery"] }),
                icpIds: { ...arraySchema(20, stringSchema(36)), minItems: 1 },
              },
              ["type", "icpIds"],
            ),
          ),
          minItems: 1,
        },
        budget: objectSchema(
          {
            capMicros: numberSchema(0, 9_000_000_000_000_000, true),
            currency: stringSchema(3, { enum: ["USD"] }),
          },
          ["currency"],
        ),
        approvalPolicy: objectSchema(
          { required: { type: "boolean", enum: [true] } },
          ["required"],
        ),
        decisionPolicy: objectSchema(
          // M2.2：CampaignPlan v0 的 maxReplans 已放宽到 {0,1,2}（gain-saas #84）。
          // 投影门若继续钉 0，会把 maxReplans≥1 的计划整体拒绝（decline→replan 联调
          // 的 ModelDurableResultProjectionError 根因，2026-11-08）。
          { maxReplans: { ...numberSchema(0, 2, true), enum: [0, 1, 2] } },
          ["maxReplans"],
        ),
      },
      [
        "schemaVersion",
        "goal",
        "audience",
        "motions",
        "budget",
        "approvalPolicy",
        "decisionPolicy",
      ],
    ),
  ),
  project(raw) {
    const dataKeys = [
      "schemaVersion",
      "goal",
      "audience",
      "motions",
      "budget",
      "approvalPolicy",
      "decisionPolicy",
    ];
    const result = readModelResult(raw, dataKeys, dataKeys);
    const goal = ownDataRecord(
      field(result.data, "goal"),
      ["objective", "successMetric"],
      ["objective"],
    );
    const audience = ownDataRecord(
      field(result.data, "audience"),
      ["icpIds", "sizeCap"],
      ["icpIds", "sizeCap"],
    );
    const budget = ownDataRecord(
      field(result.data, "budget"),
      ["capMicros", "currency"],
      ["currency"],
    );
    const approval = ownDataRecord(
      field(result.data, "approvalPolicy"),
      ["required"],
      ["required"],
    );
    const decision = ownDataRecord(
      field(result.data, "decisionPolicy"),
      ["maxReplans"],
      ["maxReplans"],
    );
    return projectModelResultEnvelope(result, {
      schemaVersion: field(result.data, "schemaVersion"),
      goal: {
        objective: field(goal, "objective"),
        ...(hasField(goal, "successMetric")
          ? { successMetric: field(goal, "successMetric") }
          : {}),
      },
      audience: {
        icpIds: projectStringArray(field(audience, "icpIds")),
        sizeCap: field(audience, "sizeCap"),
      },
      motions: denseArray(field(result.data, "motions")).map((motion) => {
        const source = ownDataRecord(
          motion,
          ["type", "icpIds"],
          ["type", "icpIds"],
        );
        return {
          type: field(source, "type"),
          icpIds: projectStringArray(field(source, "icpIds")),
        };
      }),
      budget: {
        ...(hasField(budget, "capMicros")
          ? { capMicros: field(budget, "capMicros") }
          : {}),
        currency: field(budget, "currency"),
      },
      approvalPolicy: { required: field(approval, "required") },
      decisionPolicy: { maxReplans: field(decision, "maxReplans") },
    });
  },
  restore(projected) {
    const result = projected as {
      data: UnknownRecord & {
        goal: UnknownRecord;
        audience: UnknownRecord;
        motions: readonly UnknownRecord[];
        budget: UnknownRecord;
        approvalPolicy: UnknownRecord;
        decisionPolicy: UnknownRecord;
      };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      schemaVersion: result.data.schemaVersion,
      goal: {
        objective: result.data.goal.objective,
        ...(hasField(result.data.goal, "successMetric")
          ? { successMetric: result.data.goal.successMetric }
          : {}),
      },
      audience: {
        icpIds: [...(result.data.audience.icpIds as string[])],
        sizeCap: result.data.audience.sizeCap,
      },
      motions: result.data.motions.map((motion) => ({
        type: motion.type,
        icpIds: [...(motion.icpIds as string[])],
      })),
      budget: {
        ...(hasField(result.data.budget, "capMicros")
          ? { capMicros: result.data.budget.capMicros }
          : {}),
        currency: result.data.budget.currency,
      },
      approvalPolicy: { required: result.data.approvalPolicy.required },
      decisionPolicy: { maxReplans: result.data.decisionPolicy.maxReplans },
    });
  },
};
const webSearchCandidatesDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "discovery-web-search-candidates/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        candidates: arraySchema(
          50,
          objectSchema(
            {
              companyName: stringSchema(500),
              domain: stringSchema(253),
              countryCode: { type: ["string", "null"], maxLength: 2 },
              evidenceUrls: arraySchema(3, stringSchema(2048)),
              query: { type: ["string", "null"], maxLength: 300 },
            },
            ["companyName", "domain", "countryCode", "evidenceUrls", "query"],
          ),
        ),
      },
      ["candidates"],
    ),
  ),
  project(raw) {
    const result = readModelResult(raw, ["candidates"], ["candidates"]);
    return projectModelResultEnvelope(result, {
      candidates: field(result.data, "candidates"),
    });
  },
  restore(projected) {
    const result = projected as {
      data: { candidates: unknown };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, { candidates: result.data.candidates });
  },
};
const sellerDocumentAnalyzeDefinition: TypedProjectionDefinition<unknown, unknown> = {
  schema: "seller-document-analyze/v1",
  jsonSchema: modelResultSchema(
    objectSchema(
      {
        industry: stringSchema(200),
        summary: stringSchema(2000),
        transcribedMarkdown: stringSchema(20000),
        products: arraySchema(40, offeringSchema),
        claims: arraySchema(
          40,
          objectSchema(
            {
              chunkSeq: numberSchema(0, 10000),
              type: stringSchema(80),
              statement: stringSchema(4000),
              quote: stringSchema(2000),
              confidence: numberSchema(0, 1),
            },
            ["chunkSeq", "type", "statement", "quote", "confidence"],
          ),
        ),
      },
      ["products", "claims"],
    ),
  ),
  project(raw) {
    const result = readModelResult(
      raw,
      ["industry", "summary", "transcribedMarkdown", "products", "claims"],
      ["products", "claims"],
    );
    return projectModelResultEnvelope(result, {
      ...(hasField(result.data, "industry")
        ? { industry: field(result.data, "industry") }
        : {}),
      ...(hasField(result.data, "summary")
        ? { summary: field(result.data, "summary") }
        : {}),
      ...(hasField(result.data, "transcribedMarkdown")
        ? { transcribedMarkdown: field(result.data, "transcribedMarkdown") }
        : {}),
      products: denseArray(field(result.data, "products")).map((product) => {
        const source = ownDataRecord(
          product,
          ["name", "description", "attributes", "evidence", "confidence"],
          ["name", "confidence"],
        );
        return {
          name: field(source, "name"),
          ...(hasField(source, "description")
            ? { description: field(source, "description") }
            : {}),
          ...(hasField(source, "attributes")
            ? {
                factEntries: projectFactEntries(
                  field(source, "attributes"),
                  OFFERING_ATTRIBUTE_KEYS,
                ),
              }
            : {}),
          ...(hasField(source, "evidence")
            ? { evidence: field(source, "evidence") }
            : {}),
          confidence: field(source, "confidence"),
        };
      }),
      claims: denseArray(field(result.data, "claims")).map((claim) => {
        const source = ownDataRecord(
          claim,
          ["chunkSeq", "type", "statement", "quote", "confidence"],
          ["chunkSeq", "type", "statement", "quote", "confidence"],
        );
        return {
          chunkSeq: field(source, "chunkSeq"),
          type: field(source, "type"),
          statement: field(source, "statement"),
          quote: field(source, "quote"),
          confidence: field(source, "confidence"),
        };
      }),
    });
  },
  restore(projected) {
    const result = projected as {
      data: {
        industry?: string;
        summary?: string;
        transcribedMarkdown?: string;
        products: readonly UnknownRecord[];
        claims: readonly UnknownRecord[];
      };
      provider: string;
      model: string;
    };
    return restoreModelResult(result, {
      ...(hasField(result.data, "industry") ? { industry: result.data.industry } : {}),
      ...(hasField(result.data, "summary") ? { summary: result.data.summary } : {}),
      ...(hasField(result.data, "transcribedMarkdown")
        ? { transcribedMarkdown: result.data.transcribedMarkdown }
        : {}),
      products: result.data.products.map((product) => ({
        name: product.name,
        ...(hasField(product, "description") ? { description: product.description } : {}),
        ...(hasField(product, "factEntries")
          ? { attributes: restoreFactEntries(product.factEntries) }
          : {}),
        ...(hasField(product, "evidence") ? { evidence: product.evidence } : {}),
        confidence: product.confidence,
      })),
      claims: result.data.claims.map((claim) => ({
        chunkSeq: claim.chunkSeq,
        type: claim.type,
        statement: claim.statement,
        quote: claim.quote,
        confidence: claim.confidence,
      })),
    });
  },
};
export const MODEL_RESULT_PROJECTION_DEFINITIONS = Object.freeze([
  claimsDefinition,
  profileDefinition,
  offeringsDefinition,
  sellerDocumentAnalyzeDefinition,
  icpDesignDefinition,
  queryPlanDefinition,
  taxonomyDefinition,
  fitDefinition,
  quickJudgeDefinition,
  companyDefinition,
  listDefinition,
  directoryMembersDefinition,
  peopleDefinition,
  tradeRoleDefinition,
  outreachDraftDefinition,
  campaignPlanDefinition,
  webSearchCandidatesDefinition,
  marketCandidateGenerationProjection,
] as const);
export function getModelResultProjectionSchema(
  taskId: string,
): TypedProjectionSchema {
  if (!Object.hasOwn(MODEL_RESULT_PROJECTION_SCHEMAS, taskId)) {
    throw new Error("MODEL_RESULT_PROJECTION_TASK_UNKNOWN");
  }
  return MODEL_RESULT_PROJECTION_SCHEMAS[taskId as ModelResultTaskId];
}
export function registerModelResultProjections(
  registry: TypedProjectionRegistry,
): TypedProjectionRegistry {
  for (const definition of MODEL_RESULT_PROJECTION_DEFINITIONS)
    registry.register(definition);
  return registry;
}
