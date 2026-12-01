import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import test from "node:test";

import "./governance-ci-history.spec.mjs";
import "./governance-consumer-contract.spec.mjs";
import "./release-authorization.spec.mjs";
import "./governance-document-drift.spec.mjs";
import "./governance-main-worktree-sync.spec.mjs";
import "./governance-main-worktree-sync-filesystem.spec.mjs";
import "./worktree-inventory.spec.mjs";
import "./supply-chain-gates.spec.mjs";
import "./dependency-security-remediation.spec.mjs";
import "./runtime-deployment-contract.spec.mjs";
import "./runtime-artifact-contract.spec.mjs";
import "./ghcr-runtime-publication.spec.mjs";
import "./docker-image-config-path.spec.mjs";
import "./temporal-platform-infrastructure-contract.spec.mjs";
import "./temporal-native-publication.spec.mjs";
import "./platform-egress-fence-migration.spec.mjs";
import "./verify-platform-authority-policy-import.spec.mjs";
import "./frames/recall-audit.spec.mjs";
import "./metrics/capture-recapture.test.mjs";
import "./metrics/frame-registry.test.mjs";
import "./metrics/golden-sampling.test.mjs";
import "./metrics/metrics-lint.test.mjs";
import "./metrics/metrics-snapshot.test.mjs";
import "./metrics/report.test.mjs";
import "./metrics/source-scorecard.test.mjs";
import "./metrics/golden-run.test.mjs";
import "./metrics/annotation-tools.test.mjs";
import "./metrics/golden-ci-smoke.test.mjs";
import "./metrics/reply-rate.test.mjs";
import "./metrics/lib/psql.test.mjs";

import {
  renderProviderRegistry,
  renderReleaseBundle,
  parseSeedProviders,
  validateDecisionGateSeparation,
  validateMergeEvidence,
  validateProviderRegistry,
  validateReleaseBundle,
  validateRuntimeEvidence,
  validateTraceability,
} from "./governance-contracts.mjs";

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const SHA_D = "d".repeat(40);
const DIGEST = `sha256:${"e".repeat(64)}`;
const NOW = new Date("2026-08-07T12:00:00.000Z");

test("the stable roadmap and ADR registry reject live-status and superseded product drift", () => {
  const releasePlan = readFileSync(
    new URL("../docs/status/release-plan.md", import.meta.url),
    "utf8",
  );
  const decisions = readFileSync(
    new URL("../docs/adr/registry.md", import.meta.url),
    "utf8",
  );

  const parseMarkdownRow = (line) => {
    if (!/^\|.*\|$/.test(line)) return null;
    return line
      .slice(1, -1)
      .split("|")
      .map((cell) => cell.trim());
  };
  const assertStableRoadmap = (document) => {
    const lines = document.split("\n");
    assert.match(
      document,
      /Live gate verdicts and time-bound execution facts are maintained only in \[current status\]\(\.\.\/status\/current\.md\)\./,
    );
    assert.deepEqual(
      lines.filter((line) => line.startsWith("## ")),
      ["## Stable product sequence", "## Historical supersession index"],
    );
    assert.deepEqual(
      lines.filter((line) => line.startsWith("### ")),
      [
        "### Program boundaries",
        "### Stable G0-G7 definitions",
        "### Ordered delivery",
        "### Concurrency and authorization boundaries",
        "### Final service acceptance",
      ],
    );
    const historyStart = document.indexOf("## Historical supersession index");
    assert.ok(historyStart > 0);
    const activeSection = document.slice(0, historyStart);
    assert.doesNotMatch(
      document,
      /\b(?:origin\/main|main)@[0-9a-f]{7,40}\b|\bPR\s*#\d+\b|\bREADY_FOR_[A-Z_]+\b|\bNOT_AUTHORIZED\b|\bcurrentRoute\b|\bcurrent-source\b|下一门/i,
    );
    assert.doesNotMatch(
      document,
      /\b(?:current|live)\s+(?:G[0-7]\s+)?(?:gate\s+)?(?:verdict|status)\b[\s\S]{0,80}\b(?:PASS|AMBER|RED|GREEN|DONE|BLOCKED|READY|NOT_AUTHORIZED|AUTHORIZED|COMPLETED?|FAILED?)\b/i,
    );
    assert.doesNotMatch(
      activeSection,
      /\bG[0-7]\b[^\n.]{0,40}(?:=|:|\bis\b)[^\n.]{0,20}\b(?:PASS|AMBER|RED|GREEN|DONE|BLOCKED|READY|NOT_AUTHORIZED|AUTHORIZED|FAILED?|COMPLETE(?:D)?|RELEASE_CANDIDATE)\b/i,
    );
    assert.doesNotMatch(
      activeSection,
      /\bPhase\s+\d+(?:-[A-Z])?\b[^\n.]{0,100}(?:\bis\b|=|:)[^\n.]{0,20}\b(?:PASS|AMBER|RED|GREEN|DONE|BLOCKED|READY|FAILED?|COMPLETE(?:D)?)\b/i,
    );
    assert.doesNotMatch(
      activeSection,
      /\b(?:SOURCE_INTEGRATED_ALPHA|CROSS_REPO_PRODUCT_ASSEMBLY|USER_JOURNEY_[A-Z0-9_]+|COMMERCIAL_LOOP_[A-Z0-9_]+|PRODUCTION_READINESS_[A-Z0-9_]+|RELEASE_[A-Z0-9_]+|RUNTIME_[A-Z0-9_]+|PILOT_[A-Z0-9_]+|GA_[A-Z0-9_]+)\b/,
    );

    const markdownRows = lines.map(parseMarkdownRow).filter(Boolean);
    assert.equal(markdownRows.length, 10);
    const tableHeaders = markdownRows.filter(
      (cells) => cells?.[0]?.toLowerCase() === "gate",
    );
    assert.deepEqual(tableHeaders, [["Gate", "Stable proof"]]);
    const gateRows = markdownRows.filter((cells) =>
      /^G[0-7] —/.test(cells?.[0] ?? ""),
    );
    assert.equal(gateRows.length, 8);
    assert.deepEqual(
      gateRows.map(([gate]) => gate.slice(0, 2)),
      ["G0", "G1", "G2", "G3", "G4", "G5", "G6", "G7"],
    );
    for (const cells of gateRows) {
      assert.equal(cells.length, 2);
      const proofWithoutTddTerms = cells[1].replace(
        "RED/GREEN evidence",
        "TDD evidence",
      );
      assert.doesNotMatch(
        proofWithoutTddTerms,
        /\b(?:PASS|AMBER|RED|GREEN|DONE|BLOCKED|READY|NOT_AUTHORIZED|AUTHORIZED|COMPLETED?|FAILED?)\b/i,
      );
    }

    const spine = /The stable product spine is `([^`]+)`/.exec(document)?.[1];
    assert.deepEqual(spine?.split(" → "), [
      "Onboarding",
      "ICP",
      "LeadQualifiedPackage",
      "Opportunity",
      "Human QGO",
      "Feedback",
    ]);
    const orderedStart = document.indexOf("### Ordered delivery");
    const boundaryStart = document.indexOf(
      "### Concurrency and authorization boundaries",
    );
    assert.ok(orderedStart >= 0 && boundaryStart > orderedStart);
    const orderedSteps = document
      .slice(orderedStart, boundaryStart)
      .split("\n")
      .filter((line) => /^\d+\. \*\*/.test(line));
    assert.equal(orderedSteps.length, 7);
    for (const [index, label] of [
      "Phase 0",
      "MVP-0",
      "MVP-1",
      "Pilot 3-A",
      "Site 3-B",
      "MVP-2",
      "Later",
    ].entries()) {
      assert.match(
        orderedSteps[index],
        new RegExp(`^${index + 1}\\. \\*\\*${label}`),
      );
    }
    assert.match(orderedSteps[2], /Opportunity[^\n]*Human QGO/);
    for (const preMvp2Step of orderedSteps.slice(0, 5)) {
      assert.doesNotMatch(preMvp2Step, /\bCampaign\b|\bemail\b|邮件/i);
    }
    assert.match(orderedSteps[5], /Campaign[^\n]*email/);

    assert.ok(historyStart > boundaryStart);
    const historicalSection = document.slice(historyStart);
    const historicalEntries = historicalSection
      .split("\n")
      .slice(1)
      .filter((line) => line.length > 0);
    assert.equal(historicalEntries.length, 2);
    for (const entry of historicalEntries) {
      assert.match(entry, /^- /);
    }
    assert.match(historicalSection, /HISTORICAL \/ SUPERSEDED/);
    assert.match(historicalSection, /MVP-1[^\n]*Opportunity[^\n]*human QGO/);
    assert.match(historicalSection, /MVP-2[^\n]*email/);
    const campaignFirstLines = lines.filter((line) =>
      /Campaign[^\n]*email[^\n]*QGO/i.test(line),
    );
    assert.ok(campaignFirstLines.length >= 1);
    for (const line of campaignFirstLines) {
      assert.match(line, /HISTORICAL \/ SUPERSEDED/);
    }
    const unmarkedCampaignContent = lines
      .filter((line) => !line.includes("HISTORICAL / SUPERSEDED"))
      .join("\n");
    assert.doesNotMatch(
      unmarkedCampaignContent,
      /Campaign[\s\S]{0,160}(?:email|邮件)[\s\S]{0,160}QGO/i,
    );
  };

  assertStableRoadmap(releasePlan);
  for (const mutation of [
    `${releasePlan}\n| Gate                     | Current verdict |\n| ------------------------ | --------------- |\n| G0 — Truth & Ownership   | \`PASS\`          |\n`,
    releasePlan.replace(
      "Binding plans, current authority",
      "`PASS / DONE` — Binding plans, current authority",
    ),
    releasePlan.replace(
      "4. **Pilot 3-A:**",
      "4. **Campaign/email:** Campaign → email → QGO.\n4. **Pilot 3-A:**",
    ),
    `${releasePlan}\nCampaign → email → QGO.\n`,
    `${releasePlan}\n### Active fast follow\nCampaign\n→ email\n→ QGO\n`,
    `${releasePlan}\nG4 current verdict is PASS.\n`,
    releasePlan.replace(
      "Disposable-database/RLS proof",
      "`Pass / Done` — Disposable-database/RLS proof",
    ),
    `${releasePlan}\n| Capability | Current status |\n| ---------- | -------------- |\n| Runtime    | BLOCKED        |\n`,
    releasePlan.replace(
      "## Historical supersession index",
      "G4 = PASS / RELEASE_CANDIDATE.\n\n## Historical supersession index",
    ),
    releasePlan.replace(
      "## Historical supersession index",
      "Phase 0 is complete; G0=`PASS / OWNERSHIP_CLOSED`.\n\n## Historical supersession index",
    ),
    releasePlan.replace(
      "## Historical supersession index",
      "Product stage: `SOURCE_INTEGRATED_ALPHA / PRODUCTION_READINESS_BLOCKED`.\n\n## Historical supersession index",
    ),
  ]) {
    assert.throws(() => assertStableRoadmap(mutation));
  }

  for (const document of [releasePlan, decisions]) {
    assert.doesNotMatch(document, /QualifiedLeadHandoff/);
    assert.match(document, /LeadQualifiedPackage/);
  }
  assert.doesNotMatch(decisions, /以下均 ACCEPTED/);
  assert.match(decisions, /\| PDR-003 \|[^\n]+\| SUPERSEDED BY PDR-004\s+\|/);
  assert.match(
    decisions,
    /\| PDR-004 \|[^\n]*LeadQualifiedPackage[^\n]*Opportunity[^\n]*Human QGO[^\n]*MVP-2[^\n]*email[^\n]*\| ACCEPTED\s+\|/,
  );
  assert.match(
    decisions,
    /`LeadQualified` only names the integration event; it is not a second canonical product object\./,
  );
  for (const preservedQualifier of ["| PDR-001 |", "| PDR-002 |"]) {
    const row = decisions
      .split("\n")
      .find((line) => line.startsWith(preservedQualifier));
    assert.match(row ?? "", /ACCEPTED ⚠待 A\/B 会签/);
  }
});

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

function runtimeEvidence(overrides = {}) {
  return {
    schema_version: "runtime-evidence/v1",
    evidence_id: "runtime-api-development-20260807",
    commit: SHA_A,
    environment: "development",
    verified_at: "2026-08-07T01:00:00.000Z",
    valid_until: "2026-08-08T01:00:00.000Z",
    evidence_kind: "runtime_probe",
    result: "PASS",
    artifact_digest: DIGEST,
    ...overrides,
  };
}

function releaseEvidence(overrides = {}) {
  return runtimeEvidence({
    commit: SHA_D,
    environment: "pilot",
    verified_at: "2026-08-07T10:26:00.000Z",
    valid_until: "2026-08-08T10:26:00.000Z",
    ...overrides,
  });
}

function provider(overrides = {}) {
  return {
    key: "public_web",
    status: "IMPLEMENTED",
    source_classes: ["public_intelligence"],
    purpose: "Discover public company facts from bounded web search and crawl.",
    taxonomy: ["ICP industry and product terms"],
    license: {
      classification: "SOURCE_SPECIFIC",
      note: "Preserve source provenance and terms; no blanket content licence.",
    },
    personal_data_class: "RESTRICTED_POSSIBLE",
    default_enablement: "ENABLED",
    call_gates: ["source_policy", "egress_guard", "tool_broker"],
    test_paths: [
      "apps/api/src/discovery/providers/public-web.provider.spec.ts",
    ],
    evidence_refs: [
      {
        kind: "TEST_ANCHOR",
        path: "apps/api/src/discovery/providers/public-web.provider.spec.ts",
      },
    ],
    ...overrides,
  };
}

function providerRegistry(overrides = {}) {
  return {
    schema_version: "provider-registry/v1",
    generated_document: "docs/backend/provider-registry.md",
    providers: [provider()],
    ...overrides,
  };
}

function releaseBundle(overrides = {}) {
  return {
    schema_version: "release-bundle/v1",
    release_id: "buyer-pilot-20260807",
    release_status: "PILOT",
    environment: "pilot",
    release_owner: "OWN-BUYER-BE",
    implementation_commit: SHA_D,
    released_at: "2026-08-07T10:30:00.000Z",
    capability_ids: ["CAP-BUYER-001"],
    external_provenance: {
      status: "EXTERNAL_UNVERIFIED",
      verifier: "NONE",
      verification_ref: "NONE",
    },
    traceability_bindings: [
      {
        chain_id: "buyer-discovery-pilot",
        capability_id: "CAP-BUYER-001",
        evidence_ids: ["runtime-api-development-20260807"],
      },
    ],
    scope: {
      included: ["bounded buyer discovery"],
      excluded: ["campaigns and outreach"],
    },
    promise: {
      user_outcome: "A reviewer can inspect explainable buyer candidates.",
      non_guarantees: ["No automated outreach."],
    },
    source: {
      repository: "mlhjyx/global-backend",
      base_commit: SHA_A,
      source_head: SHA_B,
    },
    evidence_ids: ["runtime-api-development-20260807"],
    operations: {
      runbook: "docs/backend/runbook.md",
      observability: "runtime evidence is digest-bound",
    },
    data: {
      classification: "company facts plus restricted contact data",
      retention: "source-specific",
    },
    rollback_and_exit: {
      trigger: "quality or policy gate fails",
      procedure: "disable the pilot route and preserve receipts",
    },
    guides: ["docs/README.md"],
    approval: {
      machine: {
        status: "PASS",
        provenance: "CHECK_RUN",
        evidence_ref: "https://github.example/checks/1",
        verified_at: "2026-08-07T10:00:00.000Z",
      },
      reviewer: {
        status: "APPROVED",
        provenance: "GITHUB_REVIEW",
        evidence_ref: "https://github.example/reviews/2",
        actor: "independent-reviewer",
        reviewed_at: "2026-08-07T10:10:00.000Z",
      },
      user_authorization: {
        status: "AUTHORIZED",
        provenance: "SIGNED_AUTHORIZATION",
        evidence_ref: "https://github.example/authorizations/3",
        actor: "product-owner",
        authorized_at: "2026-08-07T10:20:00.000Z",
      },
    },
    merge_evidence: {
      method: "MERGE_COMMIT",
      base_commit: SHA_A,
      source_head: SHA_B,
      result_commit: SHA_D,
      parent_commits: [SHA_A, SHA_B],
      merged_at: "2026-08-07T10:25:00.000Z",
    },
    learning: {
      owner: "OWN-BUYER-BE",
      review_at: "2026-08-14T10:30:00.000Z",
      success_measure: "reviewer acceptance and zero policy bypasses",
    },
    ...overrides,
  };
}

function traceability(overrides = {}) {
  return {
    schema_version: "delivery-traceability/v1",
    chains: [
      {
        chain_id: "buyer-discovery-pilot",
        capability_id: "CAP-BUYER-001",
        object_ids: ["OBJ-FE-009", "OBJ-FE-010"],
        operation_ids: ["DiscoveryController_execute_v1"],
        code_paths: ["apps/api/src/discovery/discovery.controller.ts"],
        test_paths: ["apps/api/src/discovery/discovery.service.spec.ts"],
        scenario_ids: ["SCN-FE-BUYER-001"],
        delivery_state: "PILOT",
        evidence_ids: ["runtime-api-development-20260807"],
        required_evidence_kinds: ["runtime_probe"],
      },
    ],
    ...overrides,
  };
}

function releaseValidationContext(overrides = {}) {
  const chain = traceability().chains[0];
  return {
    evidence_by_id: new Map([
      ["runtime-api-development-20260807", releaseEvidence()],
    ]),
    traceability_by_id: new Map([[chain.chain_id, chain]]),
    now: NOW,
    ...overrides,
  };
}

function traceabilityContext(overrides = {}) {
  return {
    capability_ids: new Set(["CAP-BUYER-001"]),
    object_ids: new Set(["OBJ-FE-009", "OBJ-FE-010"]),
    operation_ids: new Set(["DiscoveryController_execute_v1"]),
    scenario_ids: new Set(["SCN-FE-BUYER-001"]),
    existing_paths: new Set([
      "apps/api/src/discovery/discovery.controller.ts",
      "apps/api/src/discovery/discovery.service.spec.ts",
    ]),
    evidence_by_id: new Map([
      ["runtime-api-development-20260807", runtimeEvidence()],
    ]),
    release_bundles_by_capability: new Map([
      ["CAP-BUYER-001", [releaseBundle()]],
    ]),
    now: NOW,
    ...overrides,
  };
}

test("runtime evidence is current only inside its explicit validity window", () => {
  const current = validateRuntimeEvidence(runtimeEvidence(), { now: NOW });
  assert.deepEqual(current.issues, []);
  assert.equal(current.classification, "CURRENT");

  const expired = validateRuntimeEvidence(runtimeEvidence(), {
    now: new Date("2026-08-08T01:00:00.000Z"),
  });
  assert.deepEqual(expired.issues, []);
  assert.equal(expired.classification, "HISTORICAL");
  assert.equal(expired.eligible_for_promotion, false);
});

test("runtime evidence rejects missing identity and non-SHA-256 artifacts", () => {
  const result = validateRuntimeEvidence(
    runtimeEvidence({ commit: undefined, artifact_digest: "latest" }),
    { now: NOW },
  );
  assert.deepEqual(
    new Set(issueCodes(result)),
    new Set(["EVIDENCE_COMMIT_INVALID", "EVIDENCE_DIGEST_INVALID"]),
  );
});

test("runtime evidence rejects artifact paths outside the repository", () => {
  for (const artifactPath of [
    "/etc/passwd",
    "../outside.json",
    "docs/evidence/../../outside.json",
  ]) {
    const result = validateRuntimeEvidence(
      runtimeEvidence({ artifact_path: artifactPath }),
      { now: NOW },
    );
    assert.ok(
      issueCodes(result).includes("EVIDENCE_ARTIFACT_PATH_INVALID"),
      artifactPath,
    );
    assert.equal(result.classification, "INVALID");
  }
});

test("runtime evidence cannot self-authorize an unbounded freshness window", () => {
  const result = validateRuntimeEvidence(
    runtimeEvidence({ valid_until: "2026-08-08T01:00:00.001Z" }),
    { now: NOW },
  );
  assert.ok(issueCodes(result).includes("EVIDENCE_WINDOW_TOO_LONG"));
  assert.equal(result.eligible_for_promotion, false);
});

test("development fast-lane evidence stays in development and never becomes a release-chain kind", () => {
  const pilotLane = validateRuntimeEvidence(
    runtimeEvidence({
      evidence_kind: "dev-fast-lane-discovery-run",
      environment: "pilot",
    }),
    { now: NOW },
  );
  assert.ok(
    issueCodes(pilotLane).includes("EVIDENCE_FAST_LANE_ENVIRONMENT_INVALID"),
  );
  assert.equal(pilotLane.eligible_for_promotion, false);

  const developmentLane = validateRuntimeEvidence(
    runtimeEvidence({ evidence_kind: "dev-fast-lane-discovery-run" }),
    { now: NOW },
  );
  assert.deepEqual(developmentLane.issues, []);

  const chain = traceability().chains[0];
  const laneChain = validateTraceability(
    {
      ...traceability(),
      chains: [
        {
          ...chain,
          required_evidence_kinds: [
            "runtime_probe",
            "dev-fast-lane-discovery-run",
          ],
        },
      ],
    },
    traceabilityContext(),
  );
  assert.ok(
    issueCodes(laneChain).includes("TRACE_FAST_LANE_EVIDENCE_KIND_FORBIDDEN"),
  );
});

test("provider registry is bound to code-seeded key, SourceClass, and enablement", () => {
  const context = {
    seed_providers: [
      {
        key: "public_web",
        source_class: "public_intelligence",
        default_enablement: "ENABLED",
      },
    ],
    source_class_manifest: {
      public_web: ["public_intelligence"],
    },
    existing_paths: new Set([
      "apps/api/src/discovery/providers/public-web.provider.spec.ts",
    ]),
  };
  assert.deepEqual(
    validateProviderRegistry(providerRegistry(), context).issues,
    [],
  );

  const mutant = providerRegistry({
    providers: [provider({ source_classes: ["company_registry"] })],
  });
  assert.ok(
    issueCodes(validateProviderRegistry(mutant, context)).includes(
      "PROVIDER_SOURCE_CLASS_DRIFT",
    ),
  );
  const extraClassMutant = providerRegistry({
    providers: [
      provider({
        source_classes: ["public_intelligence", "bogus_unrouted_class"],
      }),
    ],
  });
  assert.ok(
    issueCodes(validateProviderRegistry(extraClassMutant, context)).includes(
      "PROVIDER_SOURCE_CLASS_DRIFT",
    ),
  );
  const missingClassMutant = providerRegistry({
    providers: [provider({ source_classes: ["public_intelligence"] })],
  });
  assert.ok(
    issueCodes(
      validateProviderRegistry(missingClassMutant, {
        ...context,
        source_class_manifest: {
          public_web: ["public_intelligence", "industry_data"],
        },
      }),
    ).includes("PROVIDER_SOURCE_CLASS_DRIFT"),
  );
  const disabledMutant = providerRegistry({
    providers: [provider({ default_enablement: "DISABLED" })],
  });
  assert.ok(
    issueCodes(validateProviderRegistry(disabledMutant, context)).includes(
      "PROVIDER_ENABLEMENT_DRIFT",
    ),
  );
  const missingEvidenceMutant = providerRegistry({
    providers: [
      provider({
        evidence_refs: [
          { kind: "TEST_ANCHOR", path: "apps/api/src/missing.spec.ts" },
        ],
      }),
    ],
  });
  assert.ok(
    issueCodes(
      validateProviderRegistry(missingEvidenceMutant, context),
    ).includes("PROVIDER_EVIDENCE_MISSING"),
  );
});

test("provider seed parsing tolerates formatting but fails closed when no seed can be read", () => {
  const source = `
    create: {
      status: "ENABLED",
      costPerCallCents: 0,
      class: "industry_data",
      key: "directory"
    }
  `;
  assert.deepEqual(parseSeedProviders(source), [
    {
      key: "directory",
      source_class: "industry_data",
      default_enablement: "ENABLED",
    },
  ]);
  const validation = validateProviderRegistry(providerRegistry(), {
    seed_providers: [],
    source_class_manifest: {
      public_web: ["public_intelligence"],
    },
    existing_paths: new Set([
      "apps/api/src/discovery/providers/public-web.provider.spec.ts",
    ]),
  });
  assert.ok(issueCodes(validation).includes("PROVIDER_SEED_PARSE_EMPTY"));
});

test("provider human documentation is deterministic and exposes every governance field", () => {
  const rendered = renderProviderRegistry(providerRegistry());
  assert.match(rendered, /# Provider Registry/);
  assert.match(rendered, /public_web/);
  assert.match(rendered, /public_intelligence/);
  assert.match(rendered, /Personal data class/);
  assert.match(rendered, /Call gates/);
  assert.equal(rendered, renderProviderRegistry(providerRegistry()));
});

test("traceability requires every registry, contract, code, test, scenario, evidence, and bundle link", () => {
  assert.deepEqual(
    validateTraceability(traceability(), traceabilityContext()).issues,
    [],
  );

  const chain = traceability().chains[0];
  const mutants = [
    [
      { ...chain, capability_id: "CAP-MISSING-001" },
      "TRACE_CAPABILITY_MISSING",
    ],
    [{ ...chain, object_ids: ["OBJ-FE-999"] }, "TRACE_OBJECT_MISSING"],
    [
      { ...chain, operation_ids: ["Missing_operation"] },
      "TRACE_OPERATION_MISSING",
    ],
    [
      { ...chain, code_paths: ["apps/api/src/missing.ts"] },
      "TRACE_CODE_MISSING",
    ],
    [
      { ...chain, test_paths: ["apps/api/src/missing.spec.ts"] },
      "TRACE_TEST_MISSING",
    ],
    [
      { ...chain, scenario_ids: ["SCN-FE-MISSING-001"] },
      "TRACE_SCENARIO_MISSING",
    ],
  ];
  for (const [mutant, expected] of mutants) {
    const result = validateTraceability(
      { ...traceability(), chains: [mutant] },
      traceabilityContext(),
    );
    assert.ok(issueCodes(result).includes(expected), expected);
  }
});

test("pilot traceability fails closed on expired evidence or an absent Release Bundle", () => {
  const staleEvidence = runtimeEvidence({
    valid_until: "2026-08-07T11:59:59.000Z",
  });
  const stale = validateTraceability(
    traceability(),
    traceabilityContext({
      evidence_by_id: new Map([[staleEvidence.evidence_id, staleEvidence]]),
    }),
  );
  assert.ok(issueCodes(stale).includes("TRACE_FRESH_EVIDENCE_REQUIRED"));

  const noBundle = validateTraceability(
    traceability(),
    traceabilityContext({ release_bundles_by_capability: new Map() }),
  );
  assert.ok(issueCodes(noBundle).includes("TRACE_RELEASE_BUNDLE_REQUIRED"));
});

test("pilot traceability binds the required evidence kind and exact Release Bundle chain", () => {
  const wrongKind = runtimeEvidence({ evidence_kind: "generic_smoke" });
  const wrongKindResult = validateTraceability(
    traceability(),
    traceabilityContext({
      evidence_by_id: new Map([[wrongKind.evidence_id, wrongKind]]),
    }),
  );
  assert.ok(
    issueCodes(wrongKindResult).includes("TRACE_EVIDENCE_KIND_UNEXPECTED"),
  );
  assert.ok(
    issueCodes(wrongKindResult).includes("TRACE_FRESH_EVIDENCE_REQUIRED"),
  );

  const wrongBinding = releaseBundle({
    traceability_bindings: [
      {
        chain_id: "another-chain",
        capability_id: "CAP-BUYER-001",
        evidence_ids: ["runtime-api-development-20260807"],
      },
    ],
  });
  const wrongBindingResult = validateTraceability(
    traceability(),
    traceabilityContext({
      release_bundles_by_capability: new Map([
        ["CAP-BUYER-001", [wrongBinding]],
      ]),
    }),
  );
  assert.ok(
    issueCodes(wrongBindingResult).includes("TRACE_RELEASE_BUNDLE_REQUIRED"),
  );

  const wrongEvidence = releaseBundle({
    traceability_bindings: [
      {
        chain_id: "buyer-discovery-pilot",
        capability_id: "CAP-BUYER-001",
        evidence_ids: ["other-evidence"],
      },
    ],
  });
  const wrongEvidenceResult = validateTraceability(
    traceability(),
    traceabilityContext({
      release_bundles_by_capability: new Map([
        ["CAP-BUYER-001", [wrongEvidence]],
      ]),
    }),
  );
  assert.ok(
    issueCodes(wrongEvidenceResult).includes("TRACE_RELEASE_BUNDLE_REQUIRED"),
  );
});

test("internal-only traceability preserves missing runtime proof without pretending pilot readiness", () => {
  const internal = {
    ...traceability(),
    chains: [
      {
        ...traceability().chains[0],
        delivery_state: "INTERNAL_ONLY",
        evidence_ids: [],
      },
    ],
  };
  assert.deepEqual(
    validateTraceability(
      internal,
      traceabilityContext({ release_bundles_by_capability: new Map() }),
    ).issues,
    [],
  );
});

test("Release Bundle keeps decision lanes separate but documentary until external readback", () => {
  const context = releaseValidationContext();
  assert.deepEqual(
    issueCodes(validateReleaseBundle(releaseBundle(), context)),
    ["RELEASE_EXTERNAL_PROVENANCE_UNVERIFIED"],
  );
  assert.deepEqual(
    validateDecisionGateSeparation(releaseBundle().approval).issues,
    [],
  );

  const flattened = {
    ...releaseBundle().approval,
    user_authorization: {
      ...releaseBundle().approval.user_authorization,
      provenance: "PR_BODY_DECLARATION",
    },
  };
  assert.ok(
    issueCodes(validateDecisionGateSeparation(flattened)).includes(
      "AUTHORIZATION_PROVENANCE_UNTRUSTED",
    ),
  );
});

test("forged external URLs and VERIFIED strings cannot promote a Release Bundle", () => {
  const forged = releaseBundle({
    external_provenance: {
      status: "VERIFIED",
      verifier: "INDEPENDENT_EXTERNAL_READBACK",
      verification_ref: "https://attacker.invalid/readback",
    },
    approval: {
      machine: {
        ...releaseBundle().approval.machine,
        evidence_ref: "https://attacker.invalid/check",
      },
      reviewer: {
        ...releaseBundle().approval.reviewer,
        evidence_ref: "https://attacker.invalid/review",
      },
      user_authorization: {
        ...releaseBundle().approval.user_authorization,
        evidence_ref: "https://attacker.invalid/authorization",
      },
    },
  });
  const result = validateReleaseBundle(forged, releaseValidationContext());
  assert.ok(
    issueCodes(result).includes("RELEASE_EXTERNAL_PROVENANCE_UNVERIFIED"),
  );
  assert.ok(
    issueCodes(result).includes("RELEASE_EXTERNAL_PROVENANCE_UNSUPPORTED"),
  );
});

test("Release Bundle rejects one artifact reused as all three decision gates", () => {
  const approval = structuredClone(releaseBundle().approval);
  approval.reviewer.evidence_ref = approval.machine.evidence_ref;
  approval.user_authorization.evidence_ref = approval.machine.evidence_ref;
  const result = validateDecisionGateSeparation(approval);
  assert.ok(issueCodes(result).includes("DECISION_GATE_EVIDENCE_CONFLATED"));
});

test("merge-method evidence proves the result shape instead of naming a method only", () => {
  assert.deepEqual(
    validateMergeEvidence(releaseBundle().merge_evidence).issues,
    [],
  );

  const mutant = {
    ...releaseBundle().merge_evidence,
    parent_commits: [SHA_A],
  };
  assert.ok(
    issueCodes(validateMergeEvidence(mutant)).includes(
      "MERGE_COMMIT_PARENTS_INVALID",
    ),
  );
});

test("Release Bundle rendering is deterministic and includes every review section", () => {
  const rendered = renderReleaseBundle(releaseBundle());
  for (const heading of [
    "Identity",
    "Scope",
    "Promise",
    "Source",
    "Evidence",
    "External provenance",
    "Operations",
    "Data",
    "Rollback and exit",
    "Guides",
    "Approval",
    "Learning",
  ]) {
    assert.match(rendered, new RegExp(`## ${heading}`));
  }
  assert.equal(rendered, renderReleaseBundle(releaseBundle()));
});

test("a copied Release Bundle template cannot be accepted as a real bundle", () => {
  const mutant = releaseBundle({ release_id: "REPLACE_WITH_RELEASE_ID" });
  const result = validateReleaseBundle(mutant, releaseValidationContext());
  assert.ok(issueCodes(result).includes("RELEASE_PLACEHOLDER_PRESENT"));
});

test("Release Bundle binds every capability to a traceability chain and the same evidence set", () => {
  const context = releaseValidationContext();
  const missingChain = releaseBundle({ traceability_bindings: [] });
  assert.ok(
    issueCodes(validateReleaseBundle(missingChain, context)).includes(
      "RELEASE_TRACEABILITY_REQUIRED",
    ),
  );

  const unboundEvidence = releaseBundle({
    traceability_bindings: [
      {
        chain_id: "buyer-discovery-pilot",
        capability_id: "CAP-BUYER-001",
        evidence_ids: ["different-evidence"],
      },
    ],
  });
  assert.ok(
    issueCodes(validateReleaseBundle(unboundEvidence, context)).includes(
      "RELEASE_TRACEABILITY_EVIDENCE_UNBOUND",
    ),
  );

  const missingRegistryChain = releaseBundle({
    traceability_bindings: [
      {
        chain_id: "not-in-traceability-registry",
        capability_id: "CAP-BUYER-001",
        evidence_ids: ["runtime-api-development-20260807"],
      },
    ],
  });
  assert.ok(
    issueCodes(validateReleaseBundle(missingRegistryChain, context)).includes(
      "RELEASE_TRACEABILITY_CHAIN_MISSING",
    ),
  );
});

test("pilot Release Bundle rejects expired evidence even when every approval says PASS", () => {
  const staleEvidence = releaseEvidence({
    valid_until: "2026-08-07T11:59:59.000Z",
  });
  const result = validateReleaseBundle(
    releaseBundle(),
    releaseValidationContext({
      evidence_by_id: new Map([[staleEvidence.evidence_id, staleEvidence]]),
    }),
  );
  assert.ok(issueCodes(result).includes("RELEASE_FRESH_EVIDENCE_REQUIRED"));
});

test("pilot evidence must bind the exact implementation commit and environment", () => {
  const wrongCommit = runtimeEvidence({ environment: "pilot" });
  const wrongCommitResult = validateReleaseBundle(
    releaseBundle(),
    releaseValidationContext({
      evidence_by_id: new Map([[wrongCommit.evidence_id, wrongCommit]]),
    }),
  );
  assert.ok(
    issueCodes(wrongCommitResult).includes(
      "RELEASE_EVIDENCE_IDENTITY_MISMATCH",
    ),
  );

  const wrongEnvironment = runtimeEvidence({ commit: SHA_D });
  const wrongEnvironmentResult = validateReleaseBundle(
    releaseBundle(),
    releaseValidationContext({
      evidence_by_id: new Map([
        [wrongEnvironment.evidence_id, wrongEnvironment],
      ]),
    }),
  );
  assert.ok(
    issueCodes(wrongEnvironmentResult).includes(
      "RELEASE_EVIDENCE_IDENTITY_MISMATCH",
    ),
  );
});

test("Release Bundle implementation and source identity must match merge evidence", () => {
  const mutant = releaseBundle({ implementation_commit: SHA_C });
  const validation = validateReleaseBundle(
    mutant,
    releaseValidationContext({
      evidence_by_id: new Map([
        [
          "runtime-api-development-20260807",
          releaseEvidence({ commit: SHA_C }),
        ],
      ]),
    }),
  );
  assert.ok(
    issueCodes(validation).includes("RELEASE_IMPLEMENTATION_MERGE_MISMATCH"),
  );
});
