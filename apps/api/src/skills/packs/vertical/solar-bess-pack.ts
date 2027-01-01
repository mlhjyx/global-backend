import type { IndustryRule, VerticalProfile } from "../pack-manifest";
import type { VerticalPackDefinition } from "./vertical-pack.definition";

const industrialBuyers = {
  eligiblePartyKinds: ["org"],
  eligibleEntityClasses: ["commercial_corp"],
  roleRefs: ["uk-installer", "uk-epc"],
  authorityProofRefs: ["official-procurement-route", "documented-project-responsibility"],
  exclusionRuleRefs: ["directory-listing-is-not-demand"],
} as const;

const engineeringDelivery = {
  unit: "PROJECT",
  allowedBatchSizes: [],
  acceptancePolicyRef: "verified-engineering-project",
} as const;

const solar: VerticalProfile = {
  id: "solar-pv",
  supply: {
    identityKind: "sku",
    schemaRef: "uk-pv-bos-spec",
    conditionSetRef: "roof-and-load-envelope",
    evidenceTemplateRefs: ["wind-load-calculation", "roof-interface-spec", "en50618-scope"],
    availabilityPolicyRef: "multi-unit-sku",
  },
  buyers: industrialBuyers,
  sources: [{ sourceRef: "mcs-installer", purposeRef: "public-org-qualification-research", stage: "S0" }],
  compliance: {
    policyTemplateRefs: ["gb-installation-scope", "no-module-certification-transfer"],
    permittedRouteCandidates: ["official-procurement-route"],
  },
  ui: [],
  delivery: engineeringDelivery,
};

const bess: VerticalProfile = {
  id: "bess",
  supply: {
    identityKind: "sku",
    schemaRef: "gb-bess-spec",
    conditionSetRef: "same-operating-condition",
    evidenceTemplateRefs: ["rated-output-and-capacity", "grid-connection-scope", "transport-readiness"],
    availabilityPolicyRef: "multi-unit-sku",
  },
  buyers: industrialBuyers,
  sources: [
    { sourceRef: "mcs-installer", purposeRef: "public-org-qualification-research", stage: "S0" },
    { sourceRef: "ena-connect-direct", purposeRef: "equipment-scope-research", stage: "S2" },
  ],
  compliance: {
    policyTemplateRefs: ["gb-grid-connection-scope", "verify-transport-and-destination-scope"],
    permittedRouteCandidates: ["official-procurement-route"],
  },
  ui: [],
  delivery: engineeringDelivery,
};

const solarRule: IndustryRule = {
  id: solar.id,
  taxonomy: { scheme: "GainOS supply archetype", codes: ["PV-BOS"] },
  buyerRoles: ["Commercial solar installer", "Solar EPC project procurement manager"],
  terminology: ["commercial rooftop solar mounting", "PV racking", "PV DC cable harness", "solar combiner box"],
  regulations: [
    { jurisdiction: "GB", note: "Verify project and installation scope. Module certification does not establish BOS component or installation compliance." },
  ],
  peerExclusionHints: ["A standalone PV module manufacturer is not a BOS buyer without independent project evidence."],
  queryKeywords: ["UK commercial solar EPC procurement", "UK rooftop solar mounting installer", "UK PV BOS project procurement"],
};

const bessRule: IndustryRule = {
  id: bess.id,
  taxonomy: { scheme: "GainOS supply archetype", codes: ["BESS"] },
  buyerRoles: ["Battery storage installer", "BESS project procurement manager"],
  terminology: ["commercial battery energy storage system", "behind-the-meter energy storage", "BESS integration"],
  regulations: [
    { jurisdiction: "GB", note: "Verify equipment model and project-specific G98/G99 scope. Equipment listing alone does not establish project progress or purchasing intent." },
    { jurisdiction: "GLOBAL", note: "Verify storage transport readiness and destination-specific obligations separately from grid connection evidence." },
  ],
  queryKeywords: ["UK commercial BESS installer", "UK battery storage EPC procurement", "UK behind-the-meter BESS project"],
};

export const solarBessPack: VerticalPackDefinition = {
  lifecycle: "ACTIVE",
  manifest: {
    packKey: "industry.solar_bess",
    packType: "industry",
    version: "1.0.0",
    title: "英国光伏 BOS 与储能",
    description: "英国商业光伏系统平衡部件（BOS）与电池储能（BESS）的工程规格、买方和证据边界。",
    priorityClass: "industry",
    owner: "OWN-BUYER-BE",
    license: "Proprietary",
    tags: { markets: ["GB"], industries: ["solar_bess"] },
    parentPack: "industry.clean_energy",
    rules: [solarRule, bessRule],
    sources: [
      { label: "GainOS V4.2.1 领域说明 §20.1.1–1.2" },
      { label: "MCS Find an Installer（研究候选，使用前审查条款）", url: "https://mcscertified.com/find-an-installer/" },
      { label: "ENA Connect Direct（研究候选，使用前审查条款）", url: "https://connect-direct.energynetworks.org/" },
    ],
    exitPlan: "停用后从目录移除并阻止新确认，历史快照保留用于展示。",
    vertical: {
      schemaVersion: "vertical-pack/v1",
      archetypeMode: "engineering_spec",
      profiles: [solar, bess],
      ontologyRef: "solar-bess-ontology-v1",
      translationsRef: "solar-bess-translations-v1",
      evaluationSuiteRef: "solar-bess-evaluation-v1",
    },
  },
  translations: {
    "solar-bess-translations-v1": {
      "solar-pv": { "zh-CN": "英国光伏 BOS", en: "UK Solar BOS" },
      bess: { "zh-CN": "英国电池储能", en: "UK Battery Storage" },
    },
  },
  ontologies: {
    "solar-bess-ontology-v1": {
      "uk-installer": "UK commercial solar or battery installer",
      "uk-epc": "UK engineering, procurement and construction contractor",
      "official-procurement-route": "Explicit official purchasing channel tied to the company",
      "documented-project-responsibility": "Evidence the party has buying responsibility for this project",
      "directory-listing-is-not-demand": "A directory entry or equipment listing is research only",
    },
  },
  evaluationSuites: {
    "solar-bess-evaluation-v1": [
      { id: "roof-racking", profileId: solar.id, attributes: { componentKind: "mounting", modelCode: "RACK-1" }, valid: true },
      { id: "standalone-module", profileId: solar.id, attributes: { componentKind: "pv-module", modelCode: "PV-1" }, valid: false },
      { id: "same-condition-bess-ratings", profileId: bess.id, attributes: { modelCode: "ST-1", powerKw: 50, usableCapacityKwh: 100, operatingCondition: "specified at 25 °C" }, valid: true },
      { id: "capacity-alone", profileId: bess.id, attributes: { modelCode: "ST-1", usableCapacityKwh: 100 }, valid: false },
    ],
  },
  supplySchemas: {
    [solar.supply.schemaRef]: {
      type: "object",
      additionalProperties: false,
      required: ["componentKind", "modelCode"],
      properties: {
        componentKind: { enum: ["mounting", "tracker", "inverter", "rapid-shutdown", "dc-harness", "combiner"] },
        modelCode: { type: "string", minLength: 1, maxLength: 160 },
      },
    },
    [bess.supply.schemaRef]: {
      type: "object",
      additionalProperties: false,
      required: ["modelCode", "powerKw", "usableCapacityKwh", "operatingCondition"],
      properties: {
        modelCode: { type: "string", minLength: 1, maxLength: 160 },
        powerKw: { type: "number", exclusiveMinimum: 0 },
        usableCapacityKwh: { type: "number", exclusiveMinimum: 0 },
        operatingCondition: { type: "string", minLength: 1, maxLength: 500 },
      },
    },
  },
};
