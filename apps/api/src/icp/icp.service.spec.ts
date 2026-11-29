import {
  BadRequestException,
  ConflictException,
  NotFoundException,
} from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { IcpService } from "./icp.service";
import * as BudgetExecution from "./icp-budget-execution";
import * as RuntimeBridge from "../model-runtime/structured-task-runtime-bridge";
import * as Cpv from "../discovery/icp-to-cpv";
import * as Fda from "../discovery/icp-to-fda";
import { DiscoveryProviderRegistry } from "../discovery/provider.registry";
import {
  ProviderOutputError,
  ProviderTransportError,
} from "../model-gateway/providers/provider-output-error";

const ctx = {
  workspaceId: "10000000-0000-4000-8000-000000000001",
  userId: "50000000-0000-4000-8000-000000000001",
  roles: [],
};
const binding = {
  authorityId: "30000000-0000-4000-8000-000000000001",
  replay: false,
  scopeKey: ctx.workspaceId,
  accountKey: "synthetic-account",
  purpose: "icp.design",
  subjectType: "company",
  subjectId: "company",
  requestSha256: "a".repeat(64),
};
function fixture() {
  const icp = {
    id: "icp-1",
    name: "Synthetic ICP",
    status: "HYPOTHESIS",
    companyId: "company",
    version: 2,
    companyAttributes: {} as unknown,
    targetMarkets: [],
    triggerSignals: [],
    exclusions: [],
    rules: [
      {
        id: "rule-1",
        kind: "MUST_HAVE",
        field: "country",
        operator: "eq",
        value: "DE",
        weight: 1,
      },
    ],
  };
  const tx = {
    companyProfile: {
      findUnique: vi
        .fn()
        .mockResolvedValue({
          id: "company",
          name: "Synthetic Seller",
          website: null,
        }),
    },
    claim: {
      findMany: vi
        .fn()
        .mockResolvedValue([{ type: "product", statement: "Produces pumps" }]),
    },
    claimDocumentEvidence: {
      findUnique: vi.fn().mockResolvedValue(null),
      findMany: vi.fn().mockResolvedValue([]),
    },
    offering: { findMany: vi.fn().mockResolvedValue([]) },
    icpDefinition: {
      findUnique: vi.fn().mockResolvedValue(icp),
      findMany: vi.fn().mockResolvedValue([icp]),
      create: vi.fn().mockResolvedValue(icp),
      update: vi.fn().mockResolvedValue(icp),
      updateMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    persona: {
      create: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    buyingCommitteeRole: {
      create: vi.fn().mockResolvedValue({}),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
    },
    qualificationRule: {
      findUnique: vi.fn().mockResolvedValue({ id: "rule-1" }),
      create: vi.fn().mockResolvedValue({ id: "rule-1" }),
      createMany: vi.fn().mockResolvedValue({ count: 1 }),
      update: vi.fn().mockResolvedValue({ id: "rule-1" }),
      delete: vi.fn().mockResolvedValue({}),
    },
    outboxEvent: { create: vi.fn().mockResolvedValue({}) },
    icpBacktest: {
      create: vi.fn(async ({ data }) => data),
      findMany: vi.fn().mockResolvedValue([]),
    },
    discoveryQueryPlan: {
      findUnique: vi.fn().mockResolvedValue({ id: "plan-1", status: "DRAFT" }),
      create: vi.fn(async ({ data }) => ({ id: "plan-1", ...data })),
      update: vi.fn().mockResolvedValue({ id: "plan-1", status: "READY" }),
      findMany: vi.fn().mockResolvedValue([]),
      findUniqueOrThrow: vi.fn(),
    },
    // data_provider kill switch: only public_web is ENABLED, as on the dev host.
    dataProvider: {
      findMany: vi.fn(async () => enabledProviders.map((key) => ({ key }))),
    },
    // trial source counting (raw_source_record distinct runs); no recorded runs by default.
    $queryRaw: vi.fn().mockResolvedValue([]),
  };
  const enabledProviders = ["public_web"];
  const prisma = {
    withWorkspace: vi.fn(async (_workspace, operation) => operation(tx)),
    // 覆盖补齐用的 registry_frame 装载快照（平台表，无 RLS；经 this.prisma 直读）：默认无装载。
    registryFrame: {
      findMany: vi.fn().mockResolvedValue([]),
    },
  };
  const authority = {
    verifyWorkspaceGrant: vi.fn().mockResolvedValue({}),
    consumeVerifiedWorkspaceGrant: vi.fn().mockResolvedValue(binding),
  };
  const gateway = {
    generateStructured: vi.fn(() => {
      throw new Error("unexpected external dispatch");
    }),
  };
  const providers = new DiscoveryProviderRegistry({ gateway: gateway as never });
  const service = new IcpService(
    prisma as never,
    gateway as never,
    {} as never,
    authority as never,
    providers,
  );
  const enable = (...keys: string[]) => enabledProviders.splice(0, enabledProviders.length, ...keys);
  /** Treats `keys` as declaring governed company lineage (fixture override; TED/openFDA declare it natively since lineage v3). */
  const declareLineage = (...keys: string[]) => {
    const registered = providers.companyDiscoverySources.bind(providers);
    vi.spyOn(providers, "companyDiscoverySources").mockImplementation(() =>
      registered().map((source) =>
        keys.includes(source.providerKey) ? { ...source, hasCompanyLineage: true } : source));
  };
  return { icp, tx, prisma, authority, gateway, service, enable, declareLineage };
}

/** One planner query for keyword discovery, the only source ENABLED on the dev host. */
const PUBLIC_WEB_QUERY = Object.freeze({
  source_class: "public_intelligence",
  filters: { industry: "Pumpen", country: "Germany", source_hint: "public_web" },
  keywords: ["Kreiselpumpen"],
  rationale: "keyword discovery",
  priority: 2,
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("ICP human state and workspace boundaries", () => {
  it("reads ICPs and their child records inside the selected workspace", async () => {
    const f = fixture();
    expect(await f.service.list(ctx)).toEqual([f.icp]);
    await f.service.list(ctx, "company");
    expect(await f.service.get(ctx, f.icp.id)).toBe(f.icp);
    await f.service.listBacktests(ctx, f.icp.id);
    await f.service.listQueryPlans(ctx, f.icp.id);
    expect(
      f.tx.icpDefinition.findMany.mock.calls.map(([args]) => args.where),
    ).toEqual([{}, { companyId: "company" }]);
    expect(
      f.prisma.withWorkspace.mock.calls.every(
        ([workspace]) => workspace === ctx.workspaceId,
      ),
    ).toBe(true);
  });
  it.each(["DRAFT", "HYPOTHESIS", "VALIDATING"])(
    "activates %s and supersedes prior active siblings before emitting the command",
    async (status) => {
      const f = fixture();
      f.icp.status = status;
      expect(await f.service.activate(ctx, f.icp.id)).toBe(f.icp);
      expect(f.tx.icpDefinition.updateMany).toHaveBeenCalledWith({
        where: {
          companyId: "company",
          status: "ACTIVE",
          id: { not: f.icp.id },
        },
        data: { status: "SUPERSEDED" },
      });
      expect(f.tx.icpDefinition.update).toHaveBeenCalledWith({
        where: { id: f.icp.id },
        data: { status: "ACTIVE", version: { increment: 1 } },
      });
      expect(f.tx.outboxEvent.create).toHaveBeenCalledWith({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: "ICPActivated",
          aggregateType: "ICP",
          aggregateId: f.icp.id,
          payload: { companyId: "company" },
        },
      });
    },
  );
  it.each(["ACTIVE", "SUPERSEDED", "ARCHIVED"])(
    "refuses activation from %s without another outbox event",
    async (status) => {
      const f = fixture();
      f.icp.status = status;
      await expect(f.service.activate(ctx, f.icp.id)).rejects.toBeInstanceOf(
        ConflictException,
      );
      expect(f.tx.outboxEvent.create).not.toHaveBeenCalled();
    },
  );
  it.each(["get", "activate", "update", "runBacktest"] as const)(
    "returns not found from %s for a workspace-invisible ICP",
    async (operation) => {
      const f = fixture();
      f.tx.icpDefinition.findUnique.mockResolvedValue(null);
      const call =
        operation === "get"
          ? f.service.get(ctx, "other")
          : operation === "activate"
            ? f.service.activate(ctx, "other")
            : operation === "update"
              ? f.service.update(ctx, "other", {})
              : f.service.runBacktest(ctx, "other", []);
      await expect(call).rejects.toBeInstanceOf(NotFoundException);
      expect(f.tx.icpDefinition.update).not.toHaveBeenCalled();
    },
  );
  it.each(["SUPERSEDED", "ARCHIVED"])(
    "does not edit terminal %s records",
    async (status) => {
      const f = fixture();
      f.icp.status = status;
      await expect(
        f.service.update(ctx, f.icp.id, { name: "new" }),
      ).rejects.toBeInstanceOf(ConflictException);
      expect(f.tx.icpDefinition.update).not.toHaveBeenCalled();
    },
  );
  it("rejects stale optimistic version before any mutation", async () => {
    const f = fixture();
    await expect(f.service.update(ctx, f.icp.id, {}, 1)).rejects.toMatchObject({
      response: {
        error: { code: "VERSION_CONFLICT", details: { current: 2 } },
      },
    });
    expect(f.tx.icpDefinition.update).not.toHaveBeenCalled();
  });
  it("preserves explicit empty arrays and updates only supplied fields", async () => {
    const f = fixture();
    const patch = {
      name: "",
      companyAttributes: {},
      painPoints: [],
      triggerSignals: [],
      exclusions: [],
      valueProps: [],
      targetMarkets: [],
    };
    await f.service.update(ctx, f.icp.id, patch, 2);
    expect(f.tx.icpDefinition.update.mock.calls[0][0].data).toEqual({
      ...patch,
      version: { increment: 1 },
    });
    await f.service.update(ctx, f.icp.id, {});
    expect(f.tx.icpDefinition.update.mock.calls[1][0].data).toEqual({
      version: { increment: 1 },
    });
  });
});

describe("ICP qualification-rule editing and deterministic backtest", () => {
  const rule = {
    kind: "must_have",
    field: "country",
    operator: "eq",
    value: "DE",
  };
  it.each([
    { ...rule, kind: "OTHER" },
    { ...rule, operator: "arbitrary-sql" },
  ])(
    "rejects malformed rule proposals before database access",
    async (input) => {
      const f = fixture();
      await expect(f.service.addRule(ctx, "icp", input)).rejects.toBeInstanceOf(
        BadRequestException,
      );
      expect(f.prisma.withWorkspace).not.toHaveBeenCalled();
    },
  );
  it("requires an existing visible ICP before adding a rule", async () => {
    const f = fixture();
    f.tx.icpDefinition.findUnique.mockResolvedValue(null);
    await expect(f.service.addRule(ctx, "icp", rule)).rejects.toBeInstanceOf(
      NotFoundException,
    );
    expect(f.tx.qualificationRule.create).not.toHaveBeenCalled();
  });
  it("normalizes rule kind and preserves explicit weight and rationale", async () => {
    const f = fixture();
    await f.service.addRule(ctx, "icp", { ...rule, value: undefined });
    await f.service.addRule(ctx, "icp", { ...rule, weight: 0, rationale: "" });
    expect(f.tx.qualificationRule.create.mock.calls[0][0].data).toMatchObject({
      kind: "MUST_HAVE",
      value: null,
      weight: 1,
      rationale: null,
    });
    expect(f.tx.qualificationRule.create.mock.calls[1][0].data).toMatchObject({
      value: "DE",
      weight: 0,
      rationale: "",
    });
  });
  it.each(["update", "delete"])(
    "refuses %s of a workspace-invisible rule",
    async (operation) => {
      const f = fixture();
      f.tx.qualificationRule.findUnique.mockResolvedValue(null);
      await expect(
        operation === "update"
          ? f.service.updateRule(ctx, "other", {})
          : f.service.deleteRule(ctx, "other"),
      ).rejects.toBeInstanceOf(NotFoundException);
    },
  );
  it("edits selected rule fields while preserving explicit null, zero and empty rationale", async () => {
    const f = fixture();
    const patch = {
      kind: "nice_to_have",
      field: "size",
      operator: "gte",
      value: null,
      weight: 0,
      rationale: "",
    };
    await f.service.updateRule(ctx, "rule", patch);
    expect(f.tx.qualificationRule.update.mock.calls[0][0].data).toEqual({
      ...patch,
      kind: "NICE_TO_HAVE",
      version: { increment: 1 },
    });
    await f.service.updateRule(ctx, "rule", {});
    await f.service.updateRule(ctx, "rule", { operator: "eq" });
    await f.service.updateRule(ctx, "rule", { kind: "exclusion" });
    expect(f.tx.qualificationRule.update.mock.calls[1][0].data).toEqual({
      version: { increment: 1 },
    });
    expect(await f.service.deleteRule(ctx, "rule")).toEqual({ deleted: true });
  });
  it("requires rules before claiming validation evidence", async () => {
    const f = fixture();
    f.icp.rules = [];
    await expect(
      f.service.runBacktest(ctx, f.icp.id, []),
    ).rejects.toMatchObject({ response: { error: { code: "NO_RULES" } } });
    expect(f.tx.icpBacktest.create).not.toHaveBeenCalled();
  });
  it("records correct match and exclude evidence while moving a hypothesis to validating", async () => {
    const f = fixture();
    const result = await f.service.runBacktest(ctx, f.icp.id, [
      {
        name: "match",
        domain: "example.test",
        attributes: { country: "DE" },
        expected: "match",
      },
      { name: "exclude", attributes: { country: "FR" }, expected: "exclude" },
    ]);
    expect(result.metrics).toMatchObject({
      matchHitRate: 1,
      excludeCatchRate: 1,
      unknownFieldRate: 0,
      recommendation: "promote",
    });
    expect(f.tx.icpDefinition.update).toHaveBeenCalledWith({
      where: { id: f.icp.id },
      data: { status: "VALIDATING" },
    });
  });
  it.each(["match", "exclude"] as const)(
    "recommends revision on failed expected %s samples without auto-activating",
    async (expected) => {
      const f = fixture();
      f.icp.status = "ACTIVE";
      const result = await f.service.runBacktest(ctx, f.icp.id, [
        {
          name: "incorrect",
          attributes: { country: expected === "match" ? "FR" : "DE" },
          expected,
        },
      ]);
      expect(result.metrics).toMatchObject({ recommendation: "revise" });
      expect(f.tx.icpDefinition.update).not.toHaveBeenCalled();
    },
  );
  it("reports unknown and empty sample metrics explicitly", async () => {
    const f = fixture();
    const unknown = await f.service.runBacktest(ctx, f.icp.id, [
      { name: "unknown", attributes: undefined, expected: "match" },
    ] as never);
    expect(unknown.metrics).toMatchObject({ unknownFieldRate: 1 });
    const empty = await f.service.runBacktest(ctx, f.icp.id, []);
    expect(empty.metrics).toEqual({
      matchHitRate: null,
      excludeCatchRate: null,
      unknownFieldRate: null,
      recommendation: "promote",
    });
  });
  it.each(["missing", "READY"])(
    "does not confirm a %s query plan",
    async (state) => {
      const f = fixture();
      f.tx.discoveryQueryPlan.findUnique.mockResolvedValue(
        state === "missing" ? null : { status: state },
      );
      await expect(f.service.confirmQueryPlan(ctx, "plan")).rejects.toThrow();
      expect(f.tx.discoveryQueryPlan.update).not.toHaveBeenCalled();
    },
  );
  it("requires human confirmation to advance a DRAFT query plan", async () => {
    const f = fixture();
    expect(await f.service.confirmQueryPlan(ctx, "plan-1")).toMatchObject({
      status: "READY",
    });
    expect(f.tx.discoveryQueryPlan.update).toHaveBeenCalledWith({
      where: { id: "plan-1" },
      data: { status: "READY", version: { increment: 1 } },
    });
  });
});

function generationFixture() {
  const f = fixture();
  const result: { data: Record<string, unknown> } = { data: {} };
  const runtime = vi
    .spyOn(RuntimeBridge, "executeStructuredTaskWithRuntime")
    .mockImplementation(async () => result as never);
  vi.spyOn(BudgetExecution, "executeIcpBudgetedTask").mockImplementation(
    async (input) => input.execute({} as never),
  );
  const cpv = vi
    .spyOn(Cpv, "resolveIcpToCpv")
    .mockResolvedValue({ cpvCodes: [], buyerCountries: [], warnings: [] });
  const fda = vi
    .spyOn(Fda, "resolveIcpToFda")
    .mockResolvedValue({
      productCodes: [],
      panels: [],
      importerOnly: true,
      establishmentTypes: [],
      warnings: [],
    });
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  return { ...f, result, runtime, cpv, fda };
}
describe("ICP generation authority and controlled enrichment", () => {
  it.each(["company", "claims"])(
    "rejects missing %s evidence without model execution",
    async (missing) => {
      const f = generationFixture();
      if (missing === "company")
        f.tx.companyProfile.findUnique.mockResolvedValue(null);
      else f.tx.claim.findMany.mockResolvedValue([]);
      await expect(
        f.service.generateFromCompany(ctx, "company"),
      ).rejects.toThrow();
      // 前置条件不满足时，一次性 Grant 必须原样保留。
      expect(f.authority.consumeVerifiedWorkspaceGrant).not.toHaveBeenCalled();
      expect(f.runtime).not.toHaveBeenCalled();
    },
  );
  it("refuses a consumed grant without dispatching a model", async () => {
    const f = generationFixture();
    f.authority.consumeVerifiedWorkspaceGrant.mockResolvedValue({
      ...binding,
      replay: true,
    });
    await expect(f.service.generateFromCompany(ctx, "company")).rejects.toThrow(
      "REUSED",
    );
    expect(f.runtime).not.toHaveBeenCalled();
  });
  it("stores missing optional generation fields with stable defaults", async () => {
    const f = generationFixture();
    await f.service.generateFromCompany(ctx, "company");
    expect(f.tx.icpDefinition.create.mock.calls[0][0].data).toMatchObject({
      name: "未命名 ICP",
      status: "HYPOTHESIS",
      // 输入血缘始终落库：模型没给 company_attributes 时也要能看出输入基准。
      companyAttributes: {
        inputBasis: "legacy_all_offerings",
        marketBasis: "legacy_profile_floor",
        inputProducts: [],
      },
      painPoints: [],
    });
    expect(f.tx.persona.create).not.toHaveBeenCalled();
    expect(f.tx.persona.createMany).not.toHaveBeenCalled();
  });
  it("persists a large draft using one write per child relation and one model call", async () => {
    const f = generationFixture();
    const personas = Array.from({ length: 8 }, (_, i) => ({
      title: `Buyer ${i}`, goals: ["Source pumps"], pain_points: [],
    }));
    const committee = Array.from({ length: 32 }, (_, i) => ({
      role: `buyer-${i}`, title: `Officer ${i}`, concerns: [],
    }));
    const rules = Array.from({ length: 64 }, (_, i) => ({
      kind: "NICE_TO_HAVE", field: "keywords", operator: "contains",
      value: `industrial-pump-${i}`, weight: 0, rationale: "",
    }));
    f.result.data = { personas, buying_committee: committee, qualification_rules: rules };
    const expired = Object.assign(new Error("Transaction already closed"), { code: "P2028" });
    f.tx.qualificationRule.create.mockRejectedValue(expired);

    await expect(f.service.generateFromCompany(ctx, "company")).resolves.toBe(f.icp);
    expect(f.runtime).toHaveBeenCalledOnce();
    expect(f.tx.persona.createMany).toHaveBeenCalledExactlyOnceWith({
      data: personas.map((p) => ({
        workspaceId: ctx.workspaceId, icpId: f.icp.id,
        title: p.title, goals: p.goals, painPoints: p.pain_points,
      })),
    });
    expect(f.tx.buyingCommitteeRole.createMany).toHaveBeenCalledExactlyOnceWith({
      data: committee.map((role) => ({ workspaceId: ctx.workspaceId, icpId: f.icp.id, ...role })),
    });
    expect(f.tx.qualificationRule.createMany).toHaveBeenCalledExactlyOnceWith({
      data: rules.map((rule) => ({ workspaceId: ctx.workspaceId, icpId: f.icp.id, ...rule })),
    });
    expect(f.tx.persona.create).not.toHaveBeenCalled();
    expect(f.tx.buyingCommitteeRole.create).not.toHaveBeenCalled();
    expect(f.tx.qualificationRule.create).not.toHaveBeenCalled();
  });
  it("includes approved facts and offerings but discards invalid proposed rules", async () => {
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      name: "Synthetic Seller",
      website: "https://example.test",
    });
    f.tx.offering.findMany.mockResolvedValue([
      { name: "pump", description: "industrial" },
      { name: "valve", description: null },
    ]);
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: [],
      personas: [{ title: "Buyer", goals: [], pain_points: null }],
      buying_committee: [{ role: "buyer", title: "Director", concerns: [] }],
      qualification_rules: [
        { kind: "MUST_HAVE", field: "country", operator: "eq" },
        {
          kind: "nice_to_have",
          field: "country",
          operator: "eq",
          value: "DE",
          weight: 0,
          rationale: "",
        },
        { kind: "unsupported", operator: "eq" },
        { kind: "MUST_HAVE", operator: "unsupported" },
      ],
    };
    await f.service.generateFromCompany(ctx, "company");
    const prompt = f.runtime.mock.calls[0][1].prompt;
    expect(prompt).toContain("https://example.test");
    expect(prompt).toContain("industrial");
    expect(f.tx.qualificationRule.createMany).toHaveBeenCalledExactlyOnceWith({
      data: [
        expect.objectContaining({ kind: "MUST_HAVE", value: Prisma.JsonNull }),
        expect.objectContaining({ kind: "NICE_TO_HAVE", value: "DE", weight: 0, rationale: "" }),
      ],
    });
    expect(f.tx.persona.createMany).toHaveBeenCalledOnce();
    expect(f.tx.buyingCommitteeRole.createMany).toHaveBeenCalledOnce();
  });
  it("injects the seller profile's authoritative target markets and industry into the prompt (P1-B2)", async () => {
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      name: "Synthetic Seller",
      website: null,
      industry: "塑料包装制品制造",
      targetMarkets: ["MY"],
    });
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: ["马来西亚"],
      personas: [],
      buying_committee: [],
      qualification_rules: [],
    };

    await f.service.generateFromCompany(ctx, "company");
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).toContain("MY（马来西亚）");
    expect(prompt).toContain("塑料包装制品制造");
    expect(prompt).toContain("权威");
    expect(f.tx.icpDefinition.create.mock.calls[0][0].data.targetMarkets).toEqual(["马来西亚"]);
  });

  it("completes the ICP's target markets from the profile when the model omits them (P1-B2)", async () => {
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      name: "Synthetic Seller",
      website: null,
      industry: null,
      targetMarkets: ["MY"],
    });
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: ["珠三角电子制造企业"],
      personas: [],
      buying_committee: [],
      qualification_rules: [],
    };

    await f.service.generateFromCompany(ctx, "company");
    expect(f.tx.icpDefinition.create.mock.calls[0][0].data.targetMarkets).toEqual([
      "珠三角电子制造企业",
      "马来西亚",
    ]);
  });

  it("does not duplicate a seller market the model already wrote in another form (P1-B2)", async () => {
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      name: "Synthetic Seller",
      website: null,
      industry: null,
      targetMarkets: ["DE"],
    });
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: ["德国"],
      personas: [],
      buying_committee: [],
      qualification_rules: [],
    };

    await f.service.generateFromCompany(ctx, "company");
    expect(f.tx.icpDefinition.create.mock.calls[0][0].data.targetMarkets).toEqual(["德国"]);
  });

  it("keeps generation unchanged when the profile declares no markets or industry (P1-B2)", async () => {
    const f = generationFixture();
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: ["德国"],
      personas: [],
      buying_committee: [],
      qualification_rules: [],
    };

    await f.service.generateFromCompany(ctx, "company");
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).not.toContain("卖方档案（权威输入）");
    expect(f.tx.icpDefinition.create.mock.calls[0][0].data.targetMarkets).toEqual(["德国"]);
  });

  it("drops a proposed EXCLUSION that mirrors a MUST_HAVE (same field and value, negated operator) and keeps the positive one", async () => {
    // ICP 22202d3c on xin: six EXCLUSION rules mirrored the MUST_HAVEs; the company keywords are an
    // English controlled vocabulary, so `keywords not_contains "泵"` passed for every company.
    const f = generationFixture();
    f.result.data = {
      name: "Generated",
      company_attributes: {},
      pain_points: [],
      trigger_signals: [],
      exclusions: [],
      value_props: [],
      target_markets: [],
      personas: [],
      buying_committee: [],
      qualification_rules: [
        { kind: "MUST_HAVE", field: "keywords", operator: "contains", value: "泵" },
        { kind: "MUST_HAVE", field: "business_model", operator: "in", value: ["分销商", "进口商"] },
        { kind: "EXCLUSION", field: "keywords", operator: "not_contains", value: "泵" },
        { kind: "EXCLUSION", field: "business_model", operator: "not_in", value: ["进口商", "分销商"] },
        { kind: "EXCLUSION", field: "region", operator: "not_contains", value: "DACH" },
        { kind: "EXCLUSION", field: "business_model", operator: "contains", value: "终端工厂" },
      ],
    };
    await f.service.generateFromCompany(ctx, "company");
    const [{ data }] = f.tx.qualificationRule.createMany.mock.calls[0] as
      [{ data: { kind: string; field: string; operator: string }[] }];
    const created = data.map((rule) => [rule.kind, rule.field, rule.operator]);
    expect(created).toEqual([
      ["MUST_HAVE", "keywords", "contains"],
      ["MUST_HAVE", "business_model", "in"],
      ["EXCLUSION", "region", "not_contains"], // no MUST_HAVE on region → not a mirror, kept
      ["EXCLUSION", "business_model", "contains"],
    ]);
  });
  it.each(["missing", "HYPOTHESIS"])(
    "refuses query generation for %s ICP",
    async (status) => {
      const f = generationFixture();
      f.tx.icpDefinition.findUnique.mockResolvedValue(
        status === "missing" ? null : { ...f.icp, status },
      );
      await expect(f.service.generateQueryPlan(ctx, "icp-1")).rejects.toThrow();
      expect(f.runtime).not.toHaveBeenCalled();
    },
  );
  it.each([undefined, 2.6])(
    "stores a draft query plan with bounded estimated-volume representation %s",
    async (volume) => {
      const f = generationFixture();
      f.icp.status = "ACTIVE";
      f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: volume };
      const plan = await f.service.generateQueryPlan(ctx, f.icp.id);
      expect(plan).toMatchObject({
        status: "DRAFT",
        estimatedVolume: volume === undefined ? null : 3,
      });
    },
  );
  it.each([
    ["no provider row", []],
    ["only a non-discovery provider", ["gleif", "decision_maker"]],
    ["only the cold-path sources", ["ted", "openfda"]],
  ])(
    "refuses to plan with %s ENABLED, before any model call (BI-30)",
    async (_label, enabled) => {
      const f = generationFixture();
      f.icp.status = "ACTIVE";
      f.enable(...enabled);

      await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toMatchObject({
        status: 409,
        response: {
          error: {
            code: "NO_ENABLED_DISCOVERY_SOURCE",
            message: "no ENABLED discovery data source with governed company lineage that the query planner can use",
          },
        },
      });
      expect(f.runtime).not.toHaveBeenCalled();
      expect(f.cpv).not.toHaveBeenCalled();
      expect(f.tx.discoveryQueryPlan.create).not.toHaveBeenCalled();
    },
  );
  it("tells the planner which sources it may use and nothing about the others (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };

    await f.service.generateQueryPlan(ctx, f.icp.id);

    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("source_hint=public_web");
    expect(prompt).toContain("不要为表外的数据源出查询");
    for (const disabled of ["wikidata", "openstreetmap", "directory", "trade_fair", "openfda"]) {
      expect(prompt).not.toContain(disabled);
    }
    expect(prompt).not.toMatch(/\bted\b/u);
  });
  it("plans the selected factory scenario using its own terms and compatible sources", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.targetMarkets = ["DE"];
    f.icp.companyAttributes = {
      product: "工业泵", trade_side: "manufacturer", procurement_scenario: "factory_direct",
    };
    f.enable("public_web", "ted");
    f.result.data = {
      queries: [{
        ...PUBLIC_WEB_QUERY, keywords: ["Papierfabrik Projekt Pumpenbeschaffung Leipzig"], filters: { ...PUBLIC_WEB_QUERY.filters, trade_side: "manufacturer" },
      }],
      estimated_volume: 10,
    };

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("工厂直采");
    expect(prompt).toContain("production site");
    expect(prompt).toContain("项目中的实际责任");
    expect(f.cpv).not.toHaveBeenCalled();
    expect(plan.queries).toHaveLength(1);
    expect(plan.queries[0]).toMatchObject({
      filters: { country: "DE", source_hint: "public_web", procurement_scenario: "factory_direct" },
      keywords: ["Papierfabrik Projekt Pumpenbeschaffung Leipzig"],
    });
    expect(plan.queries[0]!.filters).not.toHaveProperty("trade_side");
  });

  it("rejects a German pilot scenario outside its market before consuming the Grant", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.targetMarkets = ["DACH"];
    f.icp.companyAttributes = { product: "工业泵", procurement_scenario: "equipment_integration" };

    await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toMatchObject({
      response: { error: { code: "PROCUREMENT_SCENARIO_NOT_SUPPORTED" } },
    });
    expect(f.authority.consumeVerifiedWorkspaceGrant).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("lists trade_fair for an ICP that matches a registered fair (2026-11-02)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "trade_fair");
    f.icp.companyAttributes = { industry: ["sheet metal working"] };
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };

    await f.service.generateQueryPlan(ctx, f.icp.id);

    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("source_hint=trade_fair");
  });
  it("leaves trade_fair out of the planner prompt when no registered fair matches the ICP", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "trade_fair");
    f.icp.companyAttributes = {
      industry: ["生命科学研究", "生物医药"],
      keywords: ["神经退行性疾病", "听觉发育"],
    };
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("source_hint=public_web");
    expect(prompt).not.toContain("trade_fair");
    expect(plan).toMatchObject({ status: "DRAFT" });
  });
  it("rewrites the planner output once when keywords do not fit the market language (P2)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.targetMarkets = ["马来西亚"];
    const chineseQuery = {
      ...PUBLIC_WEB_QUERY,
      filters: { industry: "泵", country: "马来西亚", source_hint: "public_web" },
      keywords: ["工业泵"],
    };
    const malayQuery = {
      ...PUBLIC_WEB_QUERY,
      filters: { industry: "pam", country: "马来西亚", source_hint: "public_web" },
      keywords: ["pam industri"],
    };
    f.runtime
      .mockResolvedValueOnce({ data: { queries: [chineseQuery], estimated_volume: 10 } } as never)
      .mockResolvedValueOnce({ data: { queries: [malayQuery], estimated_volume: 10 } } as never);

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    expect(f.runtime).toHaveBeenCalledTimes(2);
    const retryPrompt = f.runtime.mock.calls[1]![1].prompt as string;
    expect(retryPrompt).toContain("马来语");
    const queries = plan.queries as Array<{ keywords?: string[] }>;
    expect(queries[0]!.keywords).toEqual(["pam industri"]);
  });

  it("fails with DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH when the rewrite still does not fit (P2)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.targetMarkets = ["马来西亚"];
    const chineseQuery = {
      ...PUBLIC_WEB_QUERY,
      filters: { industry: "泵", country: "马来西亚", source_hint: "public_web" },
      keywords: ["工业泵"],
    };
    f.runtime.mockResolvedValue({ data: { queries: [chineseQuery], estimated_volume: 10 } } as never);

    await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH" } },
    });
    expect(f.runtime).toHaveBeenCalledTimes(2);
    expect(f.tx.discoveryQueryPlan.create).not.toHaveBeenCalled();
  });

  it("keeps a single planner call when the keywords already fit the market language (P2)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.targetMarkets = ["马来西亚"];
    const malayQuery = {
      ...PUBLIC_WEB_QUERY,
      filters: { industry: "pam", country: "马来西亚", source_hint: "public_web" },
      keywords: ["pam industri"],
    };
    f.result.data = { queries: [malayQuery], estimated_volume: 10 };

    await f.service.generateQueryPlan(ctx, f.icp.id);

    expect(f.runtime).toHaveBeenCalledTimes(1);
  });

  it("refuses to plan when trade_fair is the only ENABLED source and the ICP matches no fair", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("trade_fair");
    f.icp.companyAttributes = { industry: ["生命科学研究"] };

    await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "NO_ENABLED_DISCOVERY_SOURCE" } },
    });
    expect(f.runtime).not.toHaveBeenCalled();
    expect(f.authority.consumeVerifiedWorkspaceGrant).not.toHaveBeenCalled();
  });
  it("keeps only queries for ENABLED sources, names each query's source and scales the estimate (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.result.data = {
      estimated_volume: 1_000,
      queries: [
        { ...PUBLIC_WEB_QUERY, filters: { industry: "Pumpen", country: "Germany" } },
        { ...PUBLIC_WEB_QUERY, source_class: "industry_data", filters: { source_hint: "directory" } },
        { ...PUBLIC_WEB_QUERY, source_class: "industry_data", filters: { source_hint: "trade_fair" } },
        { ...PUBLIC_WEB_QUERY, filters: { source_hint: "ted" } },
        { ...PUBLIC_WEB_QUERY, source_class: "trade_data", filters: {} },
      ],
    };

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const queries = plan.queries as Array<{ source_class: string; filters: Record<string, unknown>; rationale: string }>;
    expect(queries).toHaveLength(1);
    expect(queries[0]).toMatchObject({
      source_class: "public_intelligence",
      filters: { industry: "Pumpen", country: "DE", source_hint: "public_web" },
    });
    expect(queries[0]!.rationale).toContain(
      "[source_filter] 已移出 4 条规划查询：SOURCE_DISABLED 2 条、SOURCE_UNKNOWN 1 条、SOURCE_SYSTEM_PLANNED 1 条",
    );
    // One of five planned queries will run: the estimate covers that one only.
    expect(plan).toMatchObject({ status: "DRAFT", estimatedVolume: 200 });
  });
  it("feeds per-source query budgets from trial detection into routing (Q33② PR-2)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "directory");
    // The SQL cannot emit a row for a zero-run provider, so a fresh directory source has
    // no counts row here and must be treated as trial (budget 1), not mature (budget 4).
    f.tx.$queryRaw.mockResolvedValue([{ provider_key: "public_web", runs: 49 }]);
    f.result.data = {
      estimated_volume: 60,
      queries: Array.from({ length: 6 }, (_, index) => ({
        ...PUBLIC_WEB_QUERY,
        source_class: "industry_data",
        filters: { industry: "Pumpen", country: "Germany" },
        rationale: `industry sweep ${index}`,
      })),
    };

    const shadowPlan = await f.service.generateQueryPlan(ctx, f.icp.id);
    // 6 queries × fan-out {public_web, directory} = 12 copies; shadow keeps all 12 and notes 5.
    const shadowQueries = shadowPlan.queries as Array<{ rationale: string }>;
    expect(shadowQueries).toHaveLength(12);
    expect(shadowQueries[0]!.rationale).toContain("按每源查询预算将移出 5 条查询");

    vi.stubEnv("DISCOVERY_CHEAP_FIRST", "enforce");
    const enforcePlan = await f.service.generateQueryPlan(ctx, f.icp.id);
    const queries = enforcePlan.queries as Array<{ filters: { source_hint: string }; rationale: string }>;
    expect(queries).toHaveLength(7);
    expect(queries.filter((query) => query.filters.source_hint === "directory")).toHaveLength(1);
    expect(queries[0]!.rationale).toContain("SOURCE_QUERY_BUDGET 5 条");
    // 2 trial-detection queries (shadow + enforce) plus Wave 4 adaptive Bandit & coverage history reads (v3 + v2 streaming fallback)
    const trialSqlCalls = f.tx.$queryRaw.mock.calls.filter((call) =>
      JSON.stringify(call).includes("raw_source_record") && JSON.stringify(call).includes("count(DISTINCT run_id)"),
    );
    expect(trialSqlCalls).toHaveLength(2);
    expect(f.tx.$queryRaw).toHaveBeenCalledTimes(10);
  });
  it("neither resolves nor injects TED or openFDA queries while those sources are DISABLED (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.icp.companyAttributes = { industry: "devices", product: "pump", trade_side: "importer" };
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };
    f.cpv.mockResolvedValue({ cpvCodes: ["42120000"], buyerCountries: ["DEU"], warnings: [] });
    f.fda.mockResolvedValue({
      productCodes: ["ABC"], panels: ["CV"], importerOnly: true, establishmentTypes: [], warnings: [],
    });

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    expect(f.cpv).not.toHaveBeenCalled();
    expect(f.fda).not.toHaveBeenCalled();
    expect((plan.queries as Array<{ filters: { source_hint: string } }>).map((q) => q.filters.source_hint))
      .toEqual(["public_web"]);
  });
  it("resolves and injects TED and openFDA cold-path queries once they carry governed lineage (lineage v3)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted", "openfda");
    f.icp.companyAttributes = { industry: "devices", product: "pump", trade_side: "importer" };
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };
    f.cpv.mockResolvedValue({ cpvCodes: ["42120000"], buyerCountries: ["DEU"], warnings: [] });
    f.fda.mockResolvedValue({
      productCodes: ["ABC"], panels: ["CV"], importerOnly: true, establishmentTypes: [], warnings: [],
    });

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    expect(f.cpv).toHaveBeenCalled();
    expect(f.fda).toHaveBeenCalled();
    const queries = plan.queries as Array<{ filters: { source_hint: string }; rationale: string }>;
    const hints = queries.map((q) => q.filters.source_hint);
    expect(hints).toHaveLength(3);
    expect(new Set(hints)).toEqual(new Set(["ted", "openfda", "public_web"]));
    expect(queries.some((q) => q.rationale.includes("[source_filter] SOURCE_LINEAGE_UNAVAILABLE")))
      .toBe(false);
  });
  it("lists ENABLED structured sources in the prompt and keeps the model's queries for them (lineage v3)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "wikidata", "openstreetmap");
    f.result.data = {
      estimated_volume: 10,
      queries: [
        PUBLIC_WEB_QUERY,
        { ...PUBLIC_WEB_QUERY, source_class: "company_registry", filters: { source_hint: "wikidata" } },
      ],
    };

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("wikidata");
    expect(prompt).toContain("openstreetmap");
    const queries = plan.queries as Array<{ filters: Record<string, unknown>; rationale: string }>;
    // 模型漏排的已启用结构化源 openstreetmap 由覆盖补齐垫底（vNext W4）。
    expect(queries.map((q) => q.filters.source_hint)).toEqual(["public_web", "wikidata", "openstreetmap"]);
    expect(queries[0]!.rationale).not.toContain("SOURCE_LINEAGE_UNAVAILABLE");
    expect(queries[2]!.rationale).toContain("覆盖补齐");
  });
  it("fills a registry_frame query only when the target country already has a loaded frame (vNext W4)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "registry_frame");
    f.declareLineage("registry_frame");
    Object.assign(f.icp, { targetMarkets: ["DE"] });
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };

    // 平台表里德国有 PARSED 快照 → 补一条 registry_frame 兜底查询（国家用 ISO2）。
    f.prisma.registryFrame.findMany.mockResolvedValue([{ country: "DE" }]);
    const loadedPlan = await f.service.generateQueryPlan(ctx, f.icp.id);
    const loaded = loadedPlan.queries as Array<{ source_class: string; filters: Record<string, unknown>; keywords: unknown[] }>;
    expect(loaded.map((q) => q.filters.source_hint)).toEqual(["public_web", "registry_frame"]);
    expect(loaded[1]).toMatchObject({
      source_class: "company_registry",
      filters: { source_hint: "registry_frame", country: "DE" },
      // 补齐查询借用规划查询里市场语言可用的关键词（规划器已完成翻译）。
      keywords: ["Kreiselpumpen"],
    });

    // 没有装载 → 不补（补了只会空跑）。
    f.prisma.registryFrame.findMany.mockResolvedValue([{ country: "FR" }]);
    const emptyPlan = await f.service.generateQueryPlan(ctx, f.icp.id);
    expect(
      (emptyPlan.queries as Array<{ filters: { source_hint: string } }>).map((q) => q.filters.source_hint),
    ).toEqual(["public_web"]);
  });
  it("notes the left-out planner queries on the first planner query, not on an injected one (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted");
    f.declareLineage("ted");
    f.result.data = {
      estimated_volume: 10,
      queries: [
        PUBLIC_WEB_QUERY,
        { ...PUBLIC_WEB_QUERY, source_class: "industry_data", filters: { source_hint: "directory" } },
      ],
    };
    f.cpv.mockResolvedValue({ cpvCodes: ["42120000"], buyerCountries: ["DEU"], warnings: [] });

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const queries = plan.queries as Array<{ filters: Record<string, unknown>; rationale: string }>;
    expect(queries.map((q) => q.filters.source_hint)).toEqual(["ted", "public_web"]);
    expect(queries[0]!.rationale).not.toContain("[source_filter]");
    expect(queries[1]!.rationale).toBe(
      "keyword discovery\n[source_filter] 已移出 1 条规划查询：SOURCE_DISABLED 1 条",
    );
  });
  it("keeps an injected TED query as the whole plan, with the note, when no planner query can run (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted");
    f.declareLineage("ted");
    f.result.data = {
      estimated_volume: 10,
      queries: [{ ...PUBLIC_WEB_QUERY, source_class: "trade_data", filters: {} }],
    };
    f.cpv.mockResolvedValue({ cpvCodes: ["42120000"], buyerCountries: ["DEU"], warnings: [] });

    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);

    const queries = plan.queries as Array<{ filters: Record<string, unknown>; rationale: string }>;
    // TED 注入在前；已启用却一条查询都没有的 public_web 由覆盖补齐垫底（vNext W4）。
    expect(queries).toHaveLength(2);
    expect(queries[0]!.filters).toMatchObject({ source_hint: "ted", cpv: "42120000" });
    expect(queries[0]!.rationale).toContain("[source_filter] 已移出 1 条规划查询：SOURCE_UNKNOWN 1 条");
    expect(queries[1]!.filters).toMatchObject({ source_hint: "public_web" });
    expect(queries[1]!.rationale).toContain("覆盖补齐");
    // The model's estimate covered only queries that will not run: the scale is unknown.
    expect(plan).toMatchObject({ estimatedVolume: null });
  });
  it("fails with NO_RUNNABLE_QUERIES and stores no plan when no planned query can run (BI-30)", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.result.data = {
      estimated_volume: 50,
      queries: [{ ...PUBLIC_WEB_QUERY, source_class: "company_registry", filters: { source_hint: "wikidata" } }],
    };

    await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toMatchObject({
      status: 409,
      response: { error: { code: "NO_RUNNABLE_QUERIES" } },
    });
    expect(f.runtime).toHaveBeenCalledOnce();
    expect(f.tx.discoveryQueryPlan.create).not.toHaveBeenCalled();
  });
  it("asks the planner for keywords in the target market's language instead of Chinese", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    Object.assign(f.icp, { targetMarkets: ["德国", "奥地利", "瑞士（德语区优先）"] });
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 1 };
    await f.service.generateQueryPlan(ctx, f.icp.id);
    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("keywords");
    expect(prompt).toContain("必须全部用德语书写");
    expect(prompt).toContain("不得出现中文");
    expect(prompt).toContain("输出中文 rationale");
  });
  it("ties each query's keywords to its own country when the ICP spans several languages", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    Object.assign(f.icp, { targetMarkets: ["德国", "法国"] });
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 1 };
    await f.service.generateQueryPlan(ctx, f.icp.id);
    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("每条查询的 keywords 必须用该查询 filters.country 所在国家的语言书写");
    expect(prompt).toContain("德语、法语");
    expect(prompt).toContain("不得出现中文");
  });
  it("names the local language generically when no target market is recognised", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    Object.assign(f.icp, { targetMarkets: ["火星"] });
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 1 };
    await f.service.generateQueryPlan(ctx, f.icp.id);
    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("必须全部用目标市场的当地语言书写");
    expect(prompt).toContain("无法确定时用英语");
    expect(prompt).toContain("不得出现中文");
  });
  it("expands a DACH target market to Germany, Austria and Switzerland for the planner and its cold paths", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted", "openfda");
    f.declareLineage("ted", "openfda");
    Object.assign(f.icp, { targetMarkets: ["DACH区域"] });
    f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 1 };
    await f.service.generateQueryPlan(ctx, f.icp.id);
    const prompt = f.runtime.mock.calls[0]![1].prompt as string;
    expect(prompt).toContain("必须全部用德语书写");
    expect(prompt).not.toContain("无法确定时用英语");
    expect(f.cpv.mock.calls[0]![1]).toMatchObject({ targetCountries: ["DE", "AT", "CH"] });
    expect(f.fda.mock.calls[0]![1]).toMatchObject({ targetCountries: ["DE", "AT", "CH"] });
  });
  it("injects deterministic TED/FDA facts from the taxonomy mapping, preserving seller filters", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted", "openfda");
    f.declareLineage("ted", "openfda");
    f.icp.companyAttributes = {
      industry: "devices",
      product: "pump",
      trade_side: "importer",
    };
    f.cpv.mockResolvedValue({
      cpvCodes: ["42120000"],
      buyerCountries: ["DEU"],
      warnings: [],
    });
    f.fda.mockResolvedValue({
      productCodes: ["ABC"],
      panels: ["CV"],
      importerOnly: true,
      establishmentTypes: [],
      warnings: [],
    });
    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);
    // 两条冷路径注入 + 覆盖补齐给已启用却无查询的 public_web 垫底一条（vNext W4）。
    const hints = (plan.queries as Array<{ filters: { source_hint: string } }>)
      .map((q) => q.filters.source_hint);
    expect(hints).toHaveLength(3);
    expect(new Set(hints)).toEqual(new Set(["openfda", "ted", "public_web"]));
    expect(f.cpv.mock.calls[0][1]).toMatchObject({ product: "pump" });
    expect(f.fda.mock.calls[0][1]).toMatchObject({ tradeSide: "importer" });
  });
  it("carries the ICP trade role into planner queries before the cold-path injections", async () => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.enable("public_web", "ted");
    f.declareLineage("ted");
    f.icp.companyAttributes = { industry: "Pumpen", business_model: "Großhandel" };
    f.result.data = {
      estimated_volume: 20,
      queries: [
        {
          source_class: "public_intelligence",
          filters: { industry: "Pumpen", country: "Germany" },
          keywords: ["Kreiselpumpen"],
          rationale: "keyword discovery",
          priority: 2,
        },
      ],
    };
    f.cpv.mockResolvedValue({
      cpvCodes: ["42120000"],
      buyerCountries: ["DEU"],
      warnings: [],
    });
    const plan = await f.service.generateQueryPlan(ctx, f.icp.id);
    const queries = plan.queries as Array<{ filters: Record<string, unknown> }>;
    expect(queries).toHaveLength(2);
    expect(queries[0]!.filters).toMatchObject({ source_hint: "ted" });
    expect(queries[0]!.filters).not.toHaveProperty("trade_side");
    expect(queries[1]!.filters).toMatchObject({
      industry: "Pumpen",
      trade_side: "distributor",
    });
  });
  it.each(["cpv", "fda"] as const)(
    "preserves a plan after ordinary %s resolver failure",
    async (resolver) => {
      const f = generationFixture();
      f.icp.status = "ACTIVE";
      f.enable("public_web", "ted", "openfda");
      f.declareLineage("ted", "openfda");
      f.icp.companyAttributes = null;
      f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };
      f[resolver].mockRejectedValue(new Error("synthetic unavailable"));
      expect(await f.service.generateQueryPlan(ctx, f.icp.id)).toMatchObject({
        status: "DRAFT",
      });
      expect(f[resolver]).toHaveBeenCalledOnce();
    },
  );
  it.each([{ code: "BUDGET_EXCEEDED" }, { code: "EXECUTION_BUDGET_EXPIRED" }])(
    "propagates budget control errors instead of converting to partial success",
    async (failure) => {
      const f = generationFixture();
      f.icp.status = "ACTIVE";
      f.enable("public_web", "ted", "openfda");
      f.declareLineage("ted", "openfda");
      f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };
      f.cpv.mockRejectedValue(failure);
      await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toBe(
        failure,
      );
      expect(f.tx.discoveryQueryPlan.create).not.toHaveBeenCalled();
      f.cpv.mockResolvedValue({
        cpvCodes: [],
        buyerCountries: [],
        warnings: [],
      });
      f.fda.mockRejectedValue(failure);
      await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toBe(
        failure,
      );
    },
  );
  it.each([
    null,
    "synthetic failure",
    { code: 123 },
    { code: "ORDINARY_FAILURE" },
  ])(
    "keeps non-control resolver failures distinct from budget denial",
    async (failure) => {
      const f = generationFixture();
      f.icp.status = "ACTIVE";
      f.enable("public_web", "ted");
      f.declareLineage("ted");
      f.result.data = { queries: [PUBLIC_WEB_QUERY], estimated_volume: 10 };
      f.cpv.mockRejectedValue(failure);
      expect(await f.service.generateQueryPlan(ctx, f.icp.id)).toMatchObject({
        status: "DRAFT",
      });
    },
  );
});

describe("ICP input guardrails (PR-09)", () => {
  const modelOutput = (markets: string[]) => ({
    name: "Generated",
    company_attributes: {},
    pain_points: [],
    trigger_signals: [],
    exclusions: [],
    value_props: [],
    target_markets: markets,
    personas: [],
    buying_committee: [],
    qualification_rules: [],
  });

  it("rejects an explicit empty confirmedTargetMarkets before touching the grant", async () => {
    const f = generationFixture();
    await expect(
      f.service.generateFromCompany(ctx, "company", undefined, undefined, []),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(f.authority.verifyWorkspaceGrant).not.toHaveBeenCalled();
    expect(f.authority.consumeVerifiedWorkspaceGrant).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("treats JSON null confirmedTargetMarkets as not provided instead of crashing", async () => {
    const f = generationFixture();
    f.result.data = modelOutput(["德国"]);
    await expect(
      f.service.generateFromCompany(ctx, "company", undefined, undefined, null as never),
    ).resolves.toBeDefined();
    expect(f.tx.icpDefinition.create).toHaveBeenCalled();
  });

  it("rejects a confirmed market that is not ISO 3166-1 alpha-2 before touching the grant", async () => {
    const f = generationFixture();
    await expect(
      f.service.generateFromCompany(ctx, "company", undefined, undefined, ["ZZZ"]),
    ).rejects.toBeInstanceOf(BadRequestException);
    expect(f.authority.verifyWorkspaceGrant).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("stays off by default: profile markets remain the floor and offering markers are ignored", async () => {
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      id: "company",
      name: "Synthetic Seller",
      website: null,
      targetMarkets: ["MY"],
    });
    f.tx.offering.findMany.mockResolvedValue([
      { name: "A", description: null, attributes: { selectedByUser: false } },
    ]);
    f.result.data = modelOutput(["德国"]);

    await f.service.generateFromCompany(ctx, "company");
    const create = f.tx.icpDefinition.create.mock.calls[0][0].data;
    expect(create.targetMarkets).toEqual(["德国", "马来西亚"]);
    expect(create.companyAttributes).toMatchObject({
      inputBasis: "legacy_all_offerings",
      marketBasis: "legacy_profile_floor",
      inputProducts: ["A"],
    });
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    // 关闭时不做选择语义：带 selectedByUser:false 的旧数据仍按档案产品送进提示，
    // 且提示词与旧实现逐字节一致（不出现新标签）。
    expect(prompt).toContain("- A");
    expect(prompt).toContain("产品/服务（官网抽取）");
    expect(prompt).not.toContain("用户本次勾选");
    expect(prompt).not.toContain("未经用户确认选择");
  });

  it("uses user-confirmed markets as the only hard target and keeps AI suggestions separate", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      id: "company",
      name: "Synthetic Seller",
      website: null,
      targetMarkets: ["MY"],
    });
    f.result.data = modelOutput(["德国", "法国"]);

    await f.service.generateFromCompany(ctx, "company", undefined, undefined, ["de", "FR"]);
    const create = f.tx.icpDefinition.create.mock.calls[0][0].data;
    expect(create.targetMarkets).toEqual(["DE", "FR"]);
    expect(create.companyAttributes).toMatchObject({
      marketBasis: "user_confirmed",
      modelSuggestedMarkets: ["德国", "法国"],
    });
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).toContain("目标市场（ISO 3166-1，用户确认）：DE（德国）、FR（法国）");
    expect(prompt).toContain("档案记录的市场（未确认，仅供建议）：MY（马来西亚）");
    expect(prompt).toContain("目标市场以用户确认为权威");
  });

  it("never promotes AI-prefilled or legacy profile markets to confirmation", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.companyProfile.findUnique.mockResolvedValue({
      id: "company",
      name: "Synthetic Seller",
      website: null,
      targetMarkets: ["MY"],
    });
    f.result.data = modelOutput(["德国"]);

    await f.service.generateFromCompany(ctx, "company");
    const create = f.tx.icpDefinition.create.mock.calls[0][0].data;
    expect(create.targetMarkets).toEqual(["德国"]);
    expect(create.targetMarkets).not.toContain("马来西亚");
    expect(create.companyAttributes).toMatchObject({
      marketBasis: "model_unconfirmed",
      modelSuggestedMarkets: ["德国"],
    });
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).toContain("档案记录的市场（未确认，仅供建议）：MY（马来西亚）");
    expect(prompt).not.toContain("目标市场以用户确认为权威");
    // 新守护不回头改写已存在的 ICP。
    expect(f.tx.icpDefinition.updateMany).not.toHaveBeenCalled();
  });

  it("feeds only explicitly selected products into a guarded generation", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.offering.findMany.mockResolvedValue([
      { name: "A", description: null, attributes: { selectedByUser: true } },
      { name: "B", description: null, attributes: { selectedByUser: false } },
      { name: "C", description: null, attributes: null },
      { name: "D", description: null, attributes: {} },
    ]);
    f.result.data = modelOutput(["德国"]);

    await f.service.generateFromCompany(ctx, "company");
    const create = f.tx.icpDefinition.create.mock.calls[0][0].data;
    expect(create.companyAttributes).toMatchObject({
      inputBasis: "selected_products",
      inputProducts: ["A"],
    });
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).toContain("产品/服务（用户本次勾选）：\n- A");
    expect(prompt).not.toContain("- B");
    // 跨租户：产品读取按 companyId 且发生在调用者 workspace 事务内。
    expect(f.tx.offering.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { companyId: "company" } }),
    );
    expect(
      f.prisma.withWorkspace.mock.calls.every(([workspace]) => workspace === ctx.workspaceId),
    ).toBe(true);
  });

  it("drafts German pump procurement scenarios from one confirmed offering without selecting one", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.offering.findMany.mockResolvedValue([
      { id: "offer-1", name: "工业泵", description: null, attributes: { selectedByUser: true } },
    ]);
    f.result.data = modelOutput(["德国"]);

    await f.service.generateFromCompany(ctx, "company", undefined, undefined, ["DE"]);
    const attrs = f.tx.icpDefinition.create.mock.calls[0][0].data.companyAttributes;
    expect(attrs.procurement_scenario_drafts.map((item: { id: string }) => item.id))
      .toEqual(["distribution", "factory_direct", "equipment_integration"]);
    expect(attrs).not.toHaveProperty("procurement_scenario");
  });

  it("refuses to generate after the user canceled every product selection", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.offering.findMany.mockResolvedValue([
      { name: "A", description: null, attributes: { selectedByUser: false } },
      { name: "B", description: null, attributes: { selectedByUser: false } },
    ]);
    await expect(
      f.service.generateFromCompany(ctx, "company"),
    ).rejects.toMatchObject({
      response: { error: { code: "NO_SELECTED_PRODUCTS" } },
    });
    expect(f.authority.consumeVerifiedWorkspaceGrant).not.toHaveBeenCalled();
    expect(f.runtime).not.toHaveBeenCalled();
  });

  it("labels marker-less legacy offerings as unconfirmed instead of treating them as selection", async () => {
    vi.stubEnv("ICP_INPUT_GUARDRAILS", "on");
    const f = generationFixture();
    f.tx.offering.findMany.mockResolvedValue([
      { name: "A", description: null, attributes: null },
      { name: "B", description: null, attributes: {} },
    ]);
    f.result.data = modelOutput(["德国"]);

    await f.service.generateFromCompany(ctx, "company");
    const create = f.tx.icpDefinition.create.mock.calls[0][0].data;
    expect(create.companyAttributes).toMatchObject({
      inputBasis: "legacy_all_offerings",
      inputProducts: ["A", "B"],
    });
    const prompt = f.runtime.mock.calls[0][1].prompt as string;
    expect(prompt).toContain("来自档案/抽取，未经用户确认选择");
    expect(prompt).toContain("- A");
    expect(prompt).toContain("- B");
  });
});

/**
 * Grant semantics of a generation whose model answer the gateway settled as
 * unusable: the grant was consumed (its jti durably, in its own transaction)
 * before the model call, the gateway charged the real usage to it, and the
 * service writes no ICP or plan. The error leaves the service as the gateway
 * raised it; the controller boundary turns it into 502 MODEL_UPSTREAM_UNUSABLE.
 */
describe("a generation whose model answer the gateway settled as unusable", () => {
  it.each([
    ["an unusable answer", new ProviderOutputError("CHAT_COMPLETIONS_CONTENT_FILTERED")],
    ["a cut stream", new ProviderTransportError("CHAT_COMPLETIONS_STREAM_TRUNCATED")],
  ])("consumes the grant once, stores no plan and rethrows %s untouched", async (_case, failure) => {
    const f = generationFixture();
    f.icp.status = "ACTIVE";
    f.runtime.mockRejectedValue(failure);

    await expect(f.service.generateQueryPlan(ctx, f.icp.id)).rejects.toBe(failure);

    expect(f.authority.consumeVerifiedWorkspaceGrant).toHaveBeenCalledOnce();
    expect(f.runtime).toHaveBeenCalledOnce();
    expect(f.authority.consumeVerifiedWorkspaceGrant.mock.invocationCallOrder[0]).toBeLessThan(
      f.runtime.mock.invocationCallOrder[0],
    );
    expect(f.tx.discoveryQueryPlan.create).not.toHaveBeenCalled();
    expect(f.cpv).not.toHaveBeenCalled();
    expect(f.fda).not.toHaveBeenCalled();
  });

  it("consumes the grant once, stores no ICP and rethrows the failure untouched", async () => {
    const f = generationFixture();
    const failure = new ProviderOutputError("STRUCTURED_OUTPUT_TRUNCATED");
    f.runtime.mockRejectedValue(failure);

    await expect(f.service.generateFromCompany(ctx, "company")).rejects.toBe(failure);

    expect(f.authority.consumeVerifiedWorkspaceGrant).toHaveBeenCalledOnce();
    expect(f.runtime).toHaveBeenCalledOnce();
    expect(f.tx.icpDefinition.create).not.toHaveBeenCalled();
    expect(f.tx.persona.create).not.toHaveBeenCalled();
    expect(f.tx.persona.createMany).not.toHaveBeenCalled();
  });
});
