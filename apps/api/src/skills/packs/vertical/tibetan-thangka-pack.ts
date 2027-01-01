import type { IndustryPackWithVerticalV1, IndustryRule, VerticalProfile } from "../pack-manifest";
import type { VerticalPackDefinition } from "./vertical-pack.definition";

const noReligiousInference = "Prohibit collecting or inferring a person's religious beliefs from visits, follows, likes, donations, affiliation, art interest or collection history. Public directories confer no marketing permission.";
const noExportApproval = "Missing or unverified evidence allows research only. Never infer export approval or promise fulfilment from creation date, living authorship or a catalogue entry.";
const collectionIsResearch = "Collection or exhibition evidence can inform provenance research. It cannot establish procurement intent, buying authority or marketing consent.";

export const culturalFineArtRoot: IndustryPackWithVerticalV1 = {
  packKey: "industry.cultural_fine_art",
  packType: "industry",
  version: "1.0.0",
  title: "文化艺术品",
  description: "独立文化艺术品根包，以来源证据、机构采购权和主动咨询为基础。",
  priorityClass: "industry",
  owner: "OWN-BUYER-BE",
  license: "Proprietary",
  parentPack: null,
  rules: [{
    id: "cultural-provenance",
    taxonomy: { scheme: "GainOS supply archetype", codes: ["CULTURAL-FINE-ART"] },
    buyerRoles: ["Gallery acquisitions manager", "Institutional collections procurement officer"],
    terminology: ["artwork provenance", "institutional acquisitions"],
    regulations: [{ jurisdiction: "GLOBAL", note: noReligiousInference }],
    queryKeywords: [],
  }],
  sources: [{ label: "GainOS V4.2.1 领域说明 §20.1.5" }],
  exitPlan: "归档前停止为目录提供此根包。既有快照继续保留。",
};

const exportChecks = {
  "authorship-provenance-sale-rights": "Creation year, authorship, provenance, ownership and authority to sell.",
  "cultural-relic-review": "Cultural-relic character, export review and deceased-artist restrictions. Flag ≤1966 representative works and refer significant works of any date to review.",
  "material-species-transport": "Verify species, material, shipping and specific permit scope. Internal policy excludes ivory, red or pink coral, endangered animal glue or musk, and controlled rosewoods.",
  "dealer-port-customs": "Verify dealer qualification, port art export approval and customs declaration.",
  "destination-import-tax": "Verify destination import rules and tax classification for the actual shipment.",
  "display-rights": "Verify rights for commercial display of images, video and religious content.",
} as const;

const artworkBuyers = {
  eligiblePartyKinds: ["org", "person"],
  eligibleEntityClasses: ["commercial_corp", "registered_nonprofit_charity", "cultural_institution_museum", "design_practice", "private_inbound_person"],
  roleRefs: ["gallery-acquisitions", "institutional-procurement", "design-purchaser", "private-inquiry"],
  authorityProofRefs: ["official-acquisition-role", "explicit-inbound-inquiry"],
  exclusionRuleRefs: ["no-religious-inference", "collection-is-research", "no-personal-outbound"],
} as const;

const artworkCompliance = {
  policyTemplateRefs: ["no-religious-inference", "collection-is-research", "no-unverified-export-claims", ...Object.keys(exportChecks)],
  permittedRouteCandidates: ["official-institutional-procurement", "explicit-inbound-inquiry"],
} as const;

const original: VerticalProfile = {
  id: "original-artwork",
  supply: {
    identityKind: "unique",
    schemaRef: "thangka-original-attributes",
    conditionSetRef: "non-substitutable-one-of-one",
    evidenceTemplateRefs: ["creation-and-provenance-record", ...Object.keys(exportChecks)],
    availabilityPolicyRef: "unique-item-exclusive-reservation",
  },
  buyers: artworkBuyers,
  sources: [{ sourceRef: "palissy-collection", purposeRef: "provenance-research-only", stage: "S0" }],
  compliance: artworkCompliance,
  ui: [],
  delivery: { unit: "QUALIFIED_INQUIRY", allowedBatchSizes: [], acceptancePolicyRef: "documented-artwork-inquiry" },
};

const commissioned: VerticalProfile = {
  id: "commissioned-artwork",
  supply: {
    identityKind: "project",
    schemaRef: "thangka-commission-attributes",
    conditionSetRef: "commission-brief-and-milestones",
    evidenceTemplateRefs: ["commission-and-display-rights", ...Object.keys(exportChecks)],
    availabilityPolicyRef: "commission-capacity",
  },
  buyers: artworkBuyers,
  sources: [],
  compliance: artworkCompliance,
  ui: [],
  delivery: { unit: "QUALIFIED_INQUIRY", allowedBatchSizes: [], acceptancePolicyRef: "documented-artwork-inquiry" },
};

const artRegulations: IndustryRule["regulations"] = [
  { jurisdiction: "GLOBAL", note: noReligiousInference },
  { jurisdiction: "GLOBAL", note: collectionIsResearch },
  { jurisdiction: "CN", note: noExportApproval },
  ...Object.values(exportChecks).map((note) => ({ jurisdiction: "TRADE_REVIEW", note })),
];

const verificationStates = {
  type: "object",
  additionalProperties: false,
  required: Object.keys(exportChecks),
  properties: Object.fromEntries(Object.keys(exportChecks).map((key) => [
    key, { enum: ["UNVERIFIED", "VERIFIED", "BLOCKED"] },
  ])),
};

export const tibetanThangkaPack: VerticalPackDefinition = {
  lifecycle: "ACTIVE",
  manifest: {
    packKey: "industry.tibetan_thangka",
    packType: "industry",
    version: "1.0.0",
    title: "西藏唐卡",
    description: "为唐卡孤品与委托创作提供来源、权利、机构采购和出境证据边界。",
    priorityClass: "industry",
    owner: "OWN-BUYER-BE",
    license: "Proprietary",
    parentPack: culturalFineArtRoot.packKey,
    tags: { industries: ["tibetan_thangka"] },
    rules: [{
      id: original.id,
      taxonomy: { scheme: "GainOS supply archetype", codes: ["ONE-OF-ONE-ARTWORK"] },
      buyerRoles: ["Gallery acquisitions manager", "Museum shop buyer", "Art dealer", "Interior design practice art buyer"],
      terminology: ["original Tibetan thangka", "creation and provenance dossier", "one-of-one artwork"],
      regulations: artRegulations,
      queryKeywords: ["Tibetan art gallery acquisitions", "Himalayan art gallery procurement", "museum shop Tibetan art procurement"],
    }, {
      id: commissioned.id,
      taxonomy: { scheme: "GainOS supply archetype", codes: ["ARTWORK-COMMISSION"] },
      buyerRoles: ["Gallery commission manager", "Design practice project buyer", "Institutional art commissioning officer"],
      terminology: ["commissioned Tibetan thangka", "artwork commission brief", "commission milestones"],
      regulations: artRegulations,
      queryKeywords: ["Tibetan art gallery commissions", "institutional art commissioning procurement"],
    }],
    sources: [
      { label: "GainOS V4.2.1 领域说明 §20.1.5" },
      { label: "Palissy 馆藏目录（仅限研究，使用前审查条款）" },
    ],
    exitPlan: "停用后从目录移除并阻止新确认，历史快照保留用于展示。",
    vertical: {
      schemaVersion: "vertical-pack/v1",
      archetypeMode: "cultural_provenance",
      profiles: [original, commissioned],
      ontologyRef: "thangka-ontology-v1",
      translationsRef: "thangka-translations-v1",
      evaluationSuiteRef: "thangka-evaluation-v1",
    },
  },
  translations: {
    "thangka-translations-v1": {
      "original-artwork": { "zh-CN": "西藏唐卡 · 孤品原作", en: "Tibetan Thangka · Original Artwork" },
      "commissioned-artwork": { "zh-CN": "西藏唐卡 · 委托创作", en: "Tibetan Thangka · Commission" },
    },
  },
  ontologies: {
    "thangka-ontology-v1": {
      "gallery-acquisitions": "Gallery or dealer acquiring works",
      "institutional-procurement": "Institutional purchasing office with documented responsibility",
      "design-purchaser": "Design project buyer with documented responsibility",
      "private-inquiry": "Individual who explicitly initiates an artwork inquiry",
      "official-acquisition-role": "Public and verifiable acquisition mandate for the organization",
      "explicit-inbound-inquiry": "An explicit user-initiated request for the specific artwork or commission",
      "no-religious-inference": noReligiousInference,
      "collection-is-research": collectionIsResearch,
      "no-personal-outbound": "Do not target private collectors without an explicit inbound inquiry.",
      "no-unverified-export-claims": noExportApproval,
      ...exportChecks,
    },
  },
  evaluationSuites: {
    "thangka-evaluation-v1": [
      { id: "one-of-one-work", profileId: original.id, attributes: { artworkNumber: "OR-0001", creationYear: 2021, medium: "mineral pigments on cloth" }, valid: true },
      { id: "title-without-work-number", profileId: original.id, attributes: { title: "Green Tara", creationYear: 2021, medium: "mineral pigments on cloth" }, valid: false },
      { id: "unverified-export-claim", profileId: original.id, attributes: { artworkNumber: "OR-0002", creationYear: 1962, medium: "mineral pigments on cloth", exportApproved: true }, valid: false },
      { id: "religious-belief-inference", profileId: commissioned.id, attributes: { brief: "Institutional commission", inferredBelief: "unverified personal characteristic" }, valid: false },
      { id: "commission-project", profileId: commissioned.id, attributes: { brief: "Museum acquisition commission with approved design brief" }, valid: true },
    ],
  },
  supplySchemas: {
    [original.supply.schemaRef]: {
      type: "object",
      additionalProperties: false,
      required: ["artworkNumber", "creationYear", "medium"],
      properties: {
        artworkNumber: { type: "string", minLength: 1, maxLength: 200 },
        creationYear: { type: "integer", minimum: 1 },
        medium: { type: "string", minLength: 1, maxLength: 200 },
        exportVerification: verificationStates,
      },
    },
    [commissioned.supply.schemaRef]: {
      type: "object",
      additionalProperties: false,
      required: ["brief"],
      properties: {
        brief: { type: "string", minLength: 1, maxLength: 500 },
        exportVerification: verificationStates,
      },
    },
  },
};
