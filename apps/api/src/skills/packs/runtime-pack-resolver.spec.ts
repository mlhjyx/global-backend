import { beforeEach, describe, expect, it } from "vitest";
import { validatePackManifest } from "./pack-manifest";
import { BUILTIN_INDUSTRY_PACKS } from "./industries/builtin-industry-packs";
import {
  ColdIndustrySynthesisError,
  SynthesizedIndustryPackStore,
  assertZeroPiiInObject,
  promoteSynthesizedIndustryPack,
  synthesizeColdIndustryDraftPack,
} from "./cold-industry-synthesizer";
import { resolveRuntimePacks } from "./runtime-pack-resolver";
import { buildIcpPackContextPromptBlock } from "../../icp/icp-input-guardrails";
import { plannerKeywordLanguage } from "../../icp/icp-planner-language";
import { buildFitV3RubricBlock } from "../../discovery/streaming/fit-v3";
import { fixedPathsForCompany } from "../../discovery/providers/decision-maker-paths";
import {
  buildBuyingCommitteeQueries,
  classifyBuyingCommitteeTrack,
  classifyContactBuyingRole,
} from "../../enrichment/buying-committee";
import { evaluateMultiChannelOutreachPolicy } from "../../outreach/multi-channel-playbook";
import { outreachDraftLanguage } from "../../lead/outreach-draft";

describe("Builtin Industry Packs validation & tree inheritance", () => {
  it("validates every built-in industry pack against industry.schema.json", () => {
    for (const entry of BUILTIN_INDUSTRY_PACKS) {
      const issues = validatePackManifest(entry.manifest, {
        packType: "industry",
        directory: entry.slug,
      });
      expect(issues.filter((i) => i.severity === "error"), entry.packKey).toEqual([]);
    }
  });

  it("inherits parent industry rules cleanly across solar, machinery, packaging, and medical tracks", () => {
    const packaging = resolveRuntimePacks({
      industries: ["packaging_equipment"],
      markets: ["CZ", "MX"],
      motions: ["distributor_discovery"],
    });
    expect(packaging.matchedCatalogIndustry).toBe(true);
    expect(packaging.packRefs.map((ref) => ref.packKey)).toEqual(
      expect.arrayContaining([
        "market.cz",
        "market.mx",
        "industry.general_b2b",
        "industry.industrial_manufacturing",
        "industry.packaging_equipment",
      ]),
    );
    expect(packaging.l1FitHints.certifications).toEqual(expect.arrayContaining(["BRCGS", "CE", "ISO 9001"]));
    expect(packaging.l2RoleHints.legalPagePaths).toContain("/kontakty");
    expect(packaging.outreachHints.d3Posture.requiresArticle14Notice).toBe(true);
  });
});

describe("Cold-Industry DRAFT Auto-Synthesis & VERIFIED Promotion", () => {
  let store: SynthesizedIndustryPackStore;

  beforeEach(() => {
    store = new SynthesizedIndustryPackStore();
  });

  it("auto-synthesizes a schema-validated zero-PII DRAFT pack for an uncataloged niche industry and promotes to VERIFIED", async () => {
    const draft = store.upsertDraft({
      industryName: "Cryogenic LNG Valves",
      targetMarkets: ["KR", "AE", "CZ"],
      motions: ["distributor_discovery"],
      sellerOfferings: ["Cryogenic Ball Valves", "LNG Check Valves"],
      terminology: ["cryogenic valve distributor", "LNG terminal EPC"],
      requestedBy: "icp-runtime",
    });

    expect(draft.lifecycle).toBe("DRAFT");
    expect(draft.packKey).toBe("industry.cryogenic_lng_valves");
    expect(draft.parentPackKey).toBe("industry.industrial_machinery");
    expect(draft.manifest.version).toBe("0.1.0");
    expect(
      validatePackManifest(draft.manifest, { packType: "industry", directory: draft.slug }).filter(
        (i) => i.severity === "error",
      ),
    ).toEqual([]);

    // Active immediately in RuntimePackResolver as DRAFT
    const beforePromote = resolveRuntimePacks({
      industries: ["Cryogenic LNG Valves"],
      markets: ["KR"],
      synthesizedStore: store,
    });
    expect(beforePromote.packRefs).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ packKey: "industry.cryogenic_lng_valves", lifecycle: "DRAFT" }),
      ]),
    );

    // Ops promotion gate: runs schema + PII + 5 deterministic evals -> VERIFIED (1.0.0)
    const verified = await store.promote(draft.packKey, {
      operatorId: "ops-admin-1",
      reason: "Pilot match rate 78%",
    });
    expect(verified.lifecycle).toBe("VERIFIED");
    expect(verified.manifest.version).toBe("1.0.0");
    expect(verified.promotionEvalReceipt).toMatchObject({
      passed: true,
      casesTotal: 5,
      casesPassed: 5,
    });

    // Verified pack is never overwritten by subsequent auto-draft calls
    const afterUpsert = store.upsertDraft({ industryName: "Cryogenic LNG Valves", targetMarkets: ["DE"] });
    expect(afterUpsert.lifecycle).toBe("VERIFIED");
    expect(afterUpsert.manifest.version).toBe("1.0.0");
  });

  it("rejects any natural-person PII (email, phone, LinkedIn /in/, wa.me) fail-closed", () => {
    expect(() =>
      synthesizeColdIndustryDraftPack({
        industryName: "Cryogenic Pumps",
        terminology: ["contact hans.mueller@valve-company.de for specs"],
      }),
    ).toThrow(ColdIndustrySynthesisError);

    expect(() =>
      synthesizeColdIndustryDraftPack({
        industryName: "Cryogenic Pumps",
        peerExclusionHints: ["call +49 89 12345678"],
      }),
    ).toThrow(/COLD_INDUSTRY_PII_REJECTED/u);

    expect(() =>
      synthesizeColdIndustryDraftPack({
        industryName: "Cryogenic Pumps",
        buyerRoles: ["https://www.linkedin.com/in/hans-mueller"],
      }),
    ).toThrow(/COLD_INDUSTRY_PII_REJECTED/u);

    expect(() =>
      synthesizeColdIndustryDraftPack({
        industryName: "Cryogenic Pumps",
        terminology: ["https://wa.me/498912345678"],
      }),
    ).toThrow(/COLD_INDUSTRY_PII_REJECTED/u);
  });

  it("blocks promotion when deterministic evals fail (fail-closed)", async () => {
    const draft = synthesizeColdIndustryDraftPack({
      industryName: "Acoustic Metamaterial Panels",
      targetMarkets: ["DE"],
    });
    const brokenDraft = {
      ...draft,
      evals: {
        ...draft.evals,
        evals: draft.evals.evals.map((c, idx) =>
          idx === 0
            ? { ...c, assertions: [{ kind: "contains" as const, path: "brief", value: "IMPOSSIBLE_ANCHOR_XYZ" }] }
            : c,
        ),
      },
    };
    await expect(
      promoteSynthesizedIndustryPack(brokenDraft, { operatorId: "ops-1" }),
    ).rejects.toThrow(/COLD_INDUSTRY_PROMOTION_BLOCKED/u);
  });
});

describe("5-Runtime PackResolver End-to-End Wiring (non-solar + non-13-country)", () => {
  it("wires Runtime 1 (ICP) & Runtime 2 (QueryPlan) with Market + Industry + Cold-Industry packs", () => {
    const icpBlock = buildIcpPackContextPromptBlock({
      industry: "Packaging Equipment",
      markets: ["CZ", "AE"],
      offerings: [{ name: "Automatic Cartoning Line", description: null, attributes: {} }],
    });
    expect(icpBlock).toContain("market.cz");
    expect(icpBlock).toContain("market.ae");
    expect(icpBlock).toContain("industry.packaging_equipment");

    const qpPrompt = plannerKeywordLanguage(["CZ", "KR"], {
      industry: "industrial_machinery",
    });
    expect(qpPrompt).toContain("捷克语");
    expect(qpPrompt).toContain("韩语");
    expect(qpPrompt).toContain("Pack 策略提示");
    expect(qpPrompt).toContain("CZ(Česko/cs)");
  });

  it("wires Runtime 3 (L1 Fit) with prefix-stable pack_guidance for non-solar markets", () => {
    const rubric = buildFitV3RubricBlock({
      name: "捷克与墨西哥工业包装机械分销商",
      targetMarkets: ["CZ", "MX"],
      exclusions: ["包装机上游同质制造厂"],
      companyAttributes: {
        buyer_spec: {
          trade_side: "distributor",
          industries: ["packaging_equipment"],
          target_markets: ["CZ", "MX"],
        },
      },
    });
    expect(rubric).toContain("pack_guidance");
    expect(rubric).toContain("industry.packaging_equipment");
    expect(rubric).toContain("market.cz");
    expect(rubric).toContain("BRCGS");
  });

  it("wires Runtime 4 (L2 Legal Paths & Buying Committee Roles) across CZ, KR, JP, AE, SE", () => {
    expect(fixedPathsForCompany("brnostroje.cz", "CZ")).toContain("/kontakty");
    expect(fixedPathsForCompany("hanbit.co.kr", "KR")).toContain("/company");
    expect(fixedPathsForCompany("nippon-pump.co.jp", "JP")).toContain("/tokushoho");

    const czQueries = buildBuyingCommitteeQueries({
      companyName: "Brno Stroje s.r.o.",
      country: "CZ",
      industry: "industrial_machinery",
    });
    expect(czQueries.exaPeopleQuery).toContain("Ředitel nákupu");
    expect(czQueries.serperTriggerQuery).toContain("Hannover Messe");

    const krQueries = buildBuyingCommitteeQueries({
      companyName: "Hanbit MedTech",
      country: "KR",
      industry: "medical_devices",
    });
    expect(krQueries.exaPeopleQuery).toContain("구매팀장");
    expect(classifyBuyingCommitteeTrack("구매팀장", { country: "KR" }).track).toBe("sourcing");
    expect(classifyBuyingCommitteeTrack("대표이사", { country: "KR" }).track).toBe("executive");
    expect(classifyBuyingCommitteeTrack("Ředitel nákupu", { country: "CZ" }).track).toBe("sourcing");
    expect(classifyBuyingCommitteeTrack("Inköpschef", { country: "SE" }).track).toBe("sourcing");
    expect(classifyBuyingCommitteeTrack("مدير المشتريات", { country: "AE" }).track).toBe("sourcing");

    // Word-boundary & non-ambiguous title regression: "Sales Director" must stay sales/influencer
    // (never matched by "CTO" inside "dire[cto]r" or bare "Director").
    expect(classifyBuyingCommitteeTrack("Sales Director & Business Development", { country: "DE" }).track).toBe("other");
    expect(classifyBuyingCommitteeTrack("Sales Director & Business Development", { country: "IN" }).track).toBe("other");
    expect(classifyContactBuyingRole("Sales Director & Business Development")).toMatchObject({
      department: "sales",
      seniority: "director",
      buyingRole: "influencer",
    });

    // Zero-PII contact URL guard: rejects personal LinkedIn / WhatsApp URLs, allows company LinkedIn pages.
    expect(() => assertZeroPiiInObject({ note: "https://de.linkedin.com/in/max-mustermann" })).toThrow(
      ColdIndustrySynthesisError,
    );
    expect(() => assertZeroPiiInObject({ note: "linkedin.com/in/max-mustermann" })).toThrow(
      ColdIndustrySynthesisError,
    );
    expect(() => assertZeroPiiInObject({ note: "https://wa.me/491701234567" })).toThrow(
      ColdIndustrySynthesisError,
    );
    expect(() => assertZeroPiiInObject({ note: "https://api.whatsapp.com/send?phone=491701234567" })).toThrow(
      ColdIndustrySynthesisError,
    );
    expect(() =>
      assertZeroPiiInObject({ companyPage: "https://www.linkedin.com/company/acme-gmbh" }),
    ).not.toThrow();
  });

  it("wires Runtime 5 (Outreach D3 Jurisdiction & Draft Language) declaratively via Market Packs", () => {
    const cz = evaluateMultiChannelOutreachPolicy({
      country: "CZ",
      companyName: "Brno Stroje s.r.o.",
      isPersonalEmail: true,
    });
    expect(cz.emailPolicy).toBe("LEGITIMATE_INTEREST_STRICT");
    expect(cz.requiresArticle14Notice).toBe(true);
    expect(cz.manualOutboundWhatsappAllowed).toBe(false);

    const mx = evaluateMultiChannelOutreachPolicy({
      country: "MX",
      companyName: "Envases del Norte S.A. de C.V.",
      isPersonalEmail: true,
      publicBusinessWhatsappUrl: "https://wa.me/525512345678",
    });
    expect(mx.emailPolicy).toBe("ALLOWED_WITH_FOOTER");
    expect(mx.manualOutboundWhatsappAllowed).toBe(true);

    const ae = evaluateMultiChannelOutreachPolicy({
      country: "AE",
      companyName: "Gulf Packaging FZCO",
      isPersonalEmail: true,
      publicBusinessWhatsappUrl: "https://wa.me/971501234567",
    });
    expect(ae.emailPolicy).toBe("CONSENT_REQUIRED");
    expect(ae.manualOutboundWhatsappAllowed).toBe(false);

    expect(outreachDraftLanguage("CZ")).toBe("cs");
    expect(outreachDraftLanguage("KR")).toBe("ko");
    expect(outreachDraftLanguage("JP")).toBe("ja");
    expect(outreachDraftLanguage("KE")).toBe("en");
  });
});
