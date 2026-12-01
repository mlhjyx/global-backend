import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readFile,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const repositoryRoot = new URL("../", import.meta.url);
const BASE_COMMIT = "a8fedc721bda57ef9d2aeb16a7838a24db4f4a99";
const LOCKFILE_DIGEST = `sha256:${"a".repeat(64)}`;
const NOW = new Date("2026-08-09T12:00:00.000Z");
const REPOSITORY_BASELINE_NOW = new Date("2026-12-01T05:16:22.000Z");

async function readRepositoryFile(path) {
  return readFile(new URL(path, repositoryRoot), "utf8");
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

function advisory(overrides = {}) {
  return {
    ghsa_id: "GHSA-aaaa-bbbb-cccc",
    package: "example-runtime",
    severity: "moderate",
    vulnerable_versions: "<2.0.0",
    patched_versions: ">=2.0.0",
    url: "https://github.com/advisories/GHSA-aaaa-bbbb-cccc",
    remediation: {
      stream: "runtime-maintenance",
      owner: "OWN-SECURITY",
      due_at: "2026-09-08T00:00:00.000Z",
      reason:
        "Existing transitive production dependency pending coordinated upgrade.",
    },
    ...overrides,
  };
}

function baseline(advisories = [advisory()], overrides = {}) {
  const vulnerabilityCounts = {
    info: advisories.filter((item) => item.severity === "info").length,
    low: advisories.filter((item) => item.severity === "low").length,
    moderate: advisories.filter((item) => item.severity === "moderate").length,
    high: advisories.filter((item) => item.severity === "high").length,
    critical: advisories.filter((item) => item.severity === "critical").length,
  };
  return {
    schema_version: "production-dependency-audit-baseline/v1",
    source: {
      base_commit: BASE_COMMIT,
      lockfile_digest: LOCKFILE_DIGEST,
      registry: "https://registry.npmjs.org/",
      package_manager: "pnpm@9.15.9",
      command: "pnpm audit --prod --registry=https://registry.npmjs.org --json",
      captured_at: "2026-08-09T12:00:00.000Z",
    },
    bootstrap: {
      mode: "INITIAL_BASELINE",
      base_commit: BASE_COMMIT,
    },
    governance: {
      owner: "OWN-SECURITY",
      valid_until: "2026-09-08T00:00:00.000Z",
      policy:
        "Existing advisories may disappear; new advisories, severity increases, critical findings, and expired baselines fail closed.",
    },
    summary: {
      advisories: advisories.length,
      exposures: advisories.reduce(
        (count, item) =>
          count +
          (
            item.findings ?? [
              { version: "1.0.0", paths: [`api > ${item.package}@1.0.0`] },
            ]
          ).reduce(
            (findingCount, finding) =>
              findingCount + Math.max(finding.paths.length, 1),
            0,
          ),
        0,
      ),
      vulnerabilities: vulnerabilityCounts,
    },
    exposure: {
      schema_version: "production-dependency-exposure/v1",
      path_evidence: "REQUIRED",
      findings: advisories.flatMap((item) =>
        (
          item.findings ?? [
            { version: "1.0.0", paths: [`api > ${item.package}@1.0.0`] },
          ]
        ).flatMap((finding) =>
          (finding.paths.length === 0 ? [null] : finding.paths).map((path) => ({
            ghsa_id: item.ghsa_id,
            package: item.package,
            version: finding.version,
            path,
          })),
        ),
      ),
    },
    advisories,
    ...overrides,
  };
}

function pnpmAudit(advisories = [advisory()]) {
  const vulnerabilities = Object.fromEntries(
    ["info", "low", "moderate", "high", "critical"].map((severity) => [
      severity,
      advisories.filter((item) => item.severity === severity).length,
    ]),
  );
  return {
    advisories: Object.fromEntries(
      advisories.map((item, index) => [
        String(index + 1),
        {
          id: index + 1,
          github_advisory_id: item.ghsa_id,
          module_name: item.package,
          severity: item.severity,
          vulnerable_versions: item.vulnerable_versions,
          patched_versions: item.patched_versions,
          url: item.url,
          findings: item.findings ?? [
            { version: "1.0.0", paths: [`api > ${item.package}@1.0.0`] },
          ],
        },
      ]),
    ),
    metadata: {
      vulnerabilities,
      dependencies: 1,
      devDependencies: 0,
      optionalDependencies: 0,
      totalDependencies: 1,
    },
  };
}

test("production audit ratchet accepts the legacy set and improvements", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const existing = advisory();
  const second = advisory({
    ghsa_id: "GHSA-dddd-eeee-ffff",
    package: "second-runtime",
    severity: "high",
    url: "https://github.com/advisories/GHSA-dddd-eeee-ffff",
  });
  const legacyBaseline = baseline([existing, second]);

  assert.deepEqual(
    evaluateProductionAudit(pnpmAudit([existing, second]), legacyBaseline, {
      now: NOW,
      expectedBootstrapBase: BASE_COMMIT,
    }).issues,
    [],
  );
  const improved = evaluateProductionAudit(
    pnpmAudit([existing]),
    legacyBaseline,
    { now: NOW },
  );
  assert.deepEqual(improved.issues, []);
  assert.deepEqual(improved.resolved_advisories, [
    "GHSA-dddd-eeee-ffff|second-runtime",
  ]);
});

test("audit receipt distinguishes legacy-risk ratchet pass from a clear result", async () => {
  const { buildProductionAuditReceipt } =
    await import("./supply-chain-audit.mjs");

  assert.deepEqual(
    buildProductionAuditReceipt({
      ok: true,
      current_advisories: 2,
      resolved_advisories: [],
    }),
    {
      schema_version: "production-dependency-audit-result/v1",
      result: "RATCHET_PASS_WITH_LEGACY_RISK",
      current_advisories: 2,
      resolved_advisories: [],
      registry: "https://registry.npmjs.org/",
    },
  );
  assert.equal(
    buildProductionAuditReceipt({
      ok: true,
      current_advisories: 0,
      resolved_advisories: ["GHSA-aaaa-bbbb-cccc|example-runtime"],
    }).result,
    "PASS_CLEAR",
  );
});

test("dependency graph delta and baseline freshness keep immutable graph proof separate from advisory freshness", async () => {
  const {
    buildDependencyGraphDeltaReceipt,
    buildProductionAuditBaselineFreshnessReceipt,
    evaluateDependencyGraphDelta,
    evaluateProductionAuditBaselineFreshness,
    assertRepositoryAuditSubject,
  } = await import("./supply-chain-audit.mjs");
  const candidateCommit = "b".repeat(40);
  const provenance = {
    subjectCommit: BASE_COMMIT,
    lockfileDigest: LOCKFILE_DIGEST,
    verifierDigest: `sha256:${"c".repeat(64)}`,
    sourcePolicyDigest: `sha256:${"d".repeat(64)}`,
    auditDigest: `sha256:${"e".repeat(64)}`,
    observedAt: "2026-08-09T12:00:00.000Z",
  };

  const identical = evaluateDependencyGraphDelta({
    trustedBase: BASE_COMMIT,
    candidate: candidateCommit,
    relation: "IDENTICAL_TO_TRUSTED_BASE",
  });
  assert.equal(identical.ok, true);
  assert.equal(identical.result, "IDENTICAL_TO_TRUSTED_BASE");
  assert.deepEqual(identical.issues, []);
  assert.deepEqual(buildDependencyGraphDeltaReceipt(identical), {
    schema_version: "production-dependency-graph-delta-result/v1",
    result: "IDENTICAL_TO_TRUSTED_BASE",
    trusted_base: BASE_COMMIT,
    candidate: candidateCommit,
  });

  const changedWithoutComparableAudit = evaluateDependencyGraphDelta({
    trustedBase: BASE_COMMIT,
    candidate: candidateCommit,
    relation: "CHANGED",
  });
  assert.equal(changedWithoutComparableAudit.ok, false);
  assert.equal(
    changedWithoutComparableAudit.result,
    "AUDIT_SNAPSHOT_INCONCLUSIVE",
  );
  assert.ok(
    issueCodes(changedWithoutComparableAudit).includes(
      "DEPENDENCY_GRAPH_CHANGED",
    ),
  );

  const changedWithComparableAudit = evaluateDependencyGraphDelta({
    trustedBase: BASE_COMMIT,
    candidate: candidateCommit,
    relation: "CHANGED",
    trustedBaseAudit: pnpmAudit([]),
    candidateAudit: pnpmAudit([]),
    baseline: baseline([]),
    now: NOW,
  });
  assert.equal(changedWithComparableAudit.ok, true);
  assert.equal(changedWithComparableAudit.result, "COMPARABLE_AUDIT_PASS");
  assert.equal(changedWithComparableAudit.current_advisories, 0);
  assert.deepEqual(changedWithComparableAudit.resolved_advisories, []);
  assert.deepEqual(
    buildDependencyGraphDeltaReceipt(changedWithComparableAudit, {
      trustedBaseAuditDigest: `sha256:${"f".repeat(64)}`,
      candidateAuditDigest: `sha256:${"1".repeat(64)}`,
      observedAt: NOW.toISOString(),
    }),
    {
      schema_version: "production-dependency-graph-delta-result/v1",
      result: "COMPARABLE_AUDIT_PASS",
      trusted_base: BASE_COMMIT,
      candidate: candidateCommit,
      current_advisories: 0,
      resolved_advisories: [],
      trusted_base_audit_digest: `sha256:${"f".repeat(64)}`,
      candidate_audit_digest: `sha256:${"1".repeat(64)}`,
      observed_at: NOW.toISOString(),
      registry: "https://registry.npmjs.org/",
    },
  );

  const changedWithNewAdvisory = evaluateDependencyGraphDelta({
    trustedBase: BASE_COMMIT,
    candidate: candidateCommit,
    relation: "CHANGED",
    trustedBaseAudit: pnpmAudit([]),
    candidateAudit: pnpmAudit([advisory()]),
    baseline: baseline([]),
    now: NOW,
  });
  assert.equal(changedWithNewAdvisory.ok, false);
  assert.equal(changedWithNewAdvisory.result, "AUDIT_SNAPSHOT_INCONCLUSIVE");
  assert.ok(issueCodes(changedWithNewAdvisory).includes("AUDIT_NEW_ADVISORY"));
  assert.equal(
    evaluateDependencyGraphDelta({
      trustedBase: "not-a-sha",
      candidate: candidateCommit,
      relation: "IDENTICAL_TO_TRUSTED_BASE",
    }).ok,
    false,
  );

  const fresh = evaluateProductionAuditBaselineFreshness(
    pnpmAudit([advisory()]),
    baseline([advisory()]),
    { now: NOW },
  );
  assert.equal(fresh.ok, true);
  assert.equal(fresh.result, "FRESH");

  const lockMismatch = evaluateProductionAuditBaselineFreshness(
    pnpmAudit([advisory()]),
    baseline([advisory()]),
    { now: NOW, expectedSourceLockfileDigest: `sha256:${"f".repeat(64)}` },
  );
  assert.equal(lockMismatch.ok, false);
  assert.equal(lockMismatch.result, "AUDIT_INVALID_HOLD");
  assert.ok(issueCodes(lockMismatch).includes("BASELINE_SOURCE_LOCK_MISMATCH"));

  const stale = evaluateProductionAuditBaselineFreshness(
    pnpmAudit([
      advisory(),
      advisory({
        ghsa_id: "GHSA-neww-vuln-0001",
        package: "new-runtime",
        url: "https://github.com/advisories/GHSA-neww-vuln-0001",
      }),
    ]),
    baseline([advisory()]),
    { now: NOW },
  );
  assert.equal(stale.ok, false);
  assert.equal(stale.result, "BASELINE_STALE");
  assert.ok(issueCodes(stale).includes("AUDIT_NEW_ADVISORY"));
  assert.deepEqual(
    buildProductionAuditBaselineFreshnessReceipt(stale, provenance),
    {
      schema_version: "production-dependency-baseline-freshness-result/v1",
      result: "BASELINE_STALE",
      hold: true,
      current_advisories: 2,
      resolved_advisories: [],
      issues: ["AUDIT_EXPOSURE_NOT_BASELINED", "AUDIT_NEW_ADVISORY"],
      provenance: {
        subject_commit: BASE_COMMIT,
        lockfile_digest: LOCKFILE_DIGEST,
        verifier_digest: `sha256:${"c".repeat(64)}`,
        source_policy_digest: `sha256:${"d".repeat(64)}`,
        audit_digest: `sha256:${"e".repeat(64)}`,
        observed_at: "2026-08-09T12:00:00.000Z",
        registry: "https://registry.npmjs.org/",
      },
    },
  );

  const critical = evaluateProductionAuditBaselineFreshness(
    pnpmAudit([
      advisory({
        ghsa_id: "GHSA-crit-ical-0001",
        severity: "critical",
        url: "https://github.com/advisories/GHSA-crit-ical-0001",
      }),
    ]),
    baseline([]),
    { now: NOW },
  );
  assert.equal(critical.ok, false);
  assert.equal(critical.result, "CRITICAL_ADVISORY_HOLD");
  assert.throws(
    () =>
      buildProductionAuditBaselineFreshnessReceipt(stale, {
        ...provenance,
        lockfileDigest: "sha256:invalid",
      }),
    /freshness provenance is invalid/,
  );
});

test("comparable audit subjects bind exact clean commits and reject untracked dependency configuration", async () => {
  const { assertRepositoryAuditSubject } =
    await import("./supply-chain-audit.mjs");
  const directory = await mkdtemp(join(tmpdir(), "supply-chain-audit-root-"));
  const git = (...arguments_) => {
    const execution = spawnSync("git", arguments_, {
      cwd: directory,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
    });
    assert.equal(execution.status, 0, execution.stderr);
    return execution.stdout.trim();
  };

  try {
    git("init", "--initial-branch=main", "--quiet");
    git("config", "user.email", "governance@example.invalid");
    git("config", "user.name", "Governance Test");
    await writeFile(join(directory, "package.json"), '{"name":"fixture"}\n');
    await writeFile(
      join(directory, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n',
    );
    await writeFile(
      join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    git("add", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml");
    git("commit", "--quiet", "-m", "fixture dependency graph");
    const head = git("rev-parse", "HEAD");

    assert.deepEqual(assertRepositoryAuditSubject(directory, head), {
      root: directory,
      commit: head,
    });
    assert.throws(
      () => assertRepositoryAuditSubject(directory, "f".repeat(40)),
      /DEPENDENCY_AUDIT_SUBJECT_MISMATCH/u,
    );

    await writeFile(
      join(directory, ".npmrc"),
      "registry=https://attacker.invalid/\n",
    );
    assert.throws(
      () => assertRepositoryAuditSubject(directory, head),
      /DEPENDENCY_AUDIT_SUBJECT_DIRTY/u,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("audit subjects are read from the explicit root even under an inherited GIT_DIR", async () => {
  const { assertRepositoryAuditSubject } =
    await import("./supply-chain-audit.mjs");
  const outside = await mkdtemp(join(tmpdir(), "supply-chain-outside-"));
  const directory = await mkdtemp(join(tmpdir(), "supply-chain-subject-"));
  const gitIn = (cwd, ...arguments_) => {
    const execution = spawnSync("git", arguments_, {
      cwd,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
    });
    assert.equal(execution.status, 0, execution.stderr);
    return execution.stdout.trim();
  };
  const outsideGitDirectory = join(outside, ".git");
  const snapshotOutside = async () => ({
    config: await readFile(join(outsideGitDirectory, "config"), "utf8"),
    index: await readFile(join(outsideGitDirectory, "index")),
    refs: gitIn(outside, "for-each-ref"),
  });

  try {
    for (const [root, file] of [
      [outside, "outside.txt"],
      [directory, "subject.txt"],
    ]) {
      gitIn(root, "init", "--initial-branch=main", "--quiet");
      gitIn(root, "config", "user.email", "governance@example.invalid");
      gitIn(root, "config", "user.name", "Governance Test");
      await writeFile(join(root, file), `${file}\n`);
      gitIn(root, "add", file);
      gitIn(root, "commit", "--quiet", "-m", file);
    }
    await writeFile(join(outside, "untracked.txt"), "dirty outside\n");
    const head = gitIn(directory, "rev-parse", "HEAD");
    const before = await snapshotOutside();

    const inherited = { GIT_DIR: outsideGitDirectory, GIT_PREFIX: "" };
    const previous = Object.fromEntries(
      Object.keys(inherited).map((key) => [key, process.env[key]]),
    );
    Object.assign(process.env, inherited);
    let subject;
    try {
      subject = assertRepositoryAuditSubject(directory, head);
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }

    assert.deepEqual(subject, { root: directory, commit: head });
    assert.deepEqual(await snapshotOutside(), before);
  } finally {
    await rm(outside, { recursive: true, force: true });
    await rm(directory, { recursive: true, force: true });
  }
});

test("graph delta CLI rejects untrusted dependency sources even when the graph is reported identical", async () => {
  const directory = await mkdtemp(
    join(tmpdir(), "supply-chain-identical-source-policy-"),
  );
  const git = (...arguments_) => {
    const execution = spawnSync("git", arguments_, {
      cwd: directory,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
    });
    assert.equal(
      execution.status,
      0,
      `${arguments_.join(" ")} failed: ${execution.stderr}`,
    );
    return execution.stdout.trim();
  };

  try {
    git("init", "--initial-branch=main", "--quiet");
    git("config", "user.email", "governance@example.invalid");
    git("config", "user.name", "Governance Test");
    await writeFile(
      join(directory, "package.json"),
      JSON.stringify(
        {
          name: "fixture",
          dependencies: {
            runtime: "https://attacker.invalid/runtime.tgz",
          },
        },
        null,
        2,
      ),
    );
    await writeFile(
      join(directory, "pnpm-workspace.yaml"),
      'packages:\n  - "packages/*"\n',
    );
    await writeFile(
      join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    git("add", "package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml");
    git("commit", "--quiet", "-m", "fixture untrusted source");
    const head = git("rev-parse", "HEAD");

    const execution = spawnSync(
      process.execPath,
      [
        new URL("scripts/supply-chain-audit.mjs", repositoryRoot).pathname,
        "graph-delta",
        "--trusted-base",
        head,
        "--candidate",
        head,
        "--relation",
        "IDENTICAL_TO_TRUSTED_BASE",
        "--trusted-base-root",
        directory,
        "--candidate-root",
        directory,
      ],
      { encoding: "utf8", env: createSafeGitEnvironment() },
    );
    assert.notEqual(execution.status, 0, execution.stdout);
    assert.match(
      execution.stderr,
      /repository dependency sources are not trusted/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dependency graph proof compares exact trusted-base and head, never their merge base", async () => {
  const directory = await mkdtemp(join(tmpdir(), "supply-chain-graph-delta-"));
  const git = (...arguments_) => {
    const execution = spawnSync("git", arguments_, {
      cwd: directory,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
    });
    assert.equal(
      execution.status,
      0,
      `${arguments_.join(" ")} failed: ${execution.stderr}`,
    );
    return execution.stdout.trim();
  };

  try {
    git("init", "--initial-branch=main", "--quiet");
    git("config", "user.email", "governance@example.invalid");
    git("config", "user.name", "Governance Test");
    await writeFile(
      join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\n",
    );
    git("add", "pnpm-lock.yaml");
    git("commit", "--quiet", "-m", "root dependency graph");
    const staleHead = git("rev-parse", "HEAD");

    await writeFile(
      join(directory, "pnpm-lock.yaml"),
      "lockfileVersion: '9.0'\npackages:\n  example@2.0.0: {}\n",
    );
    git("commit", "--quiet", "-am", "trusted base graph change");
    const trustedBase = git("rev-parse", "HEAD");

    const tripleDot = spawnSync(
      "git",
      [
        "diff",
        "--quiet",
        `${trustedBase}...${staleHead}`,
        "--",
        "pnpm-lock.yaml",
      ],
      { cwd: directory, encoding: "utf8", env: createSafeGitEnvironment() },
    );
    const exactEndpoints = spawnSync(
      "git",
      ["diff", "--quiet", trustedBase, staleHead, "--", "pnpm-lock.yaml"],
      { cwd: directory, encoding: "utf8", env: createSafeGitEnvironment() },
    );
    assert.equal(
      tripleDot.status,
      0,
      "three-dot hides trusted-base-only drift",
    );
    assert.equal(exactEndpoints.status, 1, "exact endpoints detect the drift");

    const workflow = await readRepositoryFile(
      ".github/workflows/supply-chain.yml",
    );
    assert.match(
      workflow,
      /git diff --quiet "\$BASE_SHA" "\$HEAD_SHA" --[\s\S]+pnpm-lock\.yaml/,
    );
    assert.doesNotMatch(workflow, /\$BASE_SHA\.\.\.\$HEAD_SHA/);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("a resolved advisory cannot reappear relative to the PR base audit", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const retained = advisory();
  const resolvedAtBase = advisory({
    ghsa_id: "GHSA-dddd-eeee-ffff",
    package: "resolved-runtime",
    severity: "low",
    url: "https://github.com/advisories/GHSA-dddd-eeee-ffff",
  });
  const legacyBaseline = baseline([retained, resolvedAtBase]);

  const result = evaluateProductionAudit(
    pnpmAudit([retained, resolvedAtBase]),
    legacyBaseline,
    {
      now: NOW,
      comparisonAudit: pnpmAudit([retained]),
    },
  );
  assert.ok(issueCodes(result).includes("AUDIT_REINTRODUCED_ADVISORY"));

  const malformedComparison = evaluateProductionAudit(
    pnpmAudit([retained]),
    legacyBaseline,
    {
      now: NOW,
      comparisonAudit: { metadata: {}, advisories: {} },
    },
  );
  assert.ok(
    issueCodes(malformedComparison).includes("AUDIT_COMPARISON_INVALID"),
  );
});

test("an admitted advisory cannot expand to a new version or dependency path", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const existing = advisory();
  const baseAudit = pnpmAudit([
    {
      ...existing,
      findings: [{ version: "1.0.0", paths: ["api > example-runtime@1.0.0"] }],
    },
  ]);
  const expandedAudit = pnpmAudit([
    {
      ...existing,
      findings: [
        {
          version: "1.0.0",
          paths: [
            "api > example-runtime@1.0.0",
            "worker > example-runtime@1.0.0",
          ],
        },
        { version: "1.1.0", paths: [] },
      ],
    },
  ]);

  const result = evaluateProductionAudit(expandedAudit, baseline([existing]), {
    now: NOW,
    comparisonAudit: baseAudit,
  });
  assert.ok(issueCodes(result).includes("AUDIT_EXPOSURE_EXPANDED"));

  const scheduledResult = evaluateProductionAudit(
    expandedAudit,
    baseline([existing]),
    { now: NOW },
  );
  assert.ok(
    issueCodes(scheduledResult).includes("AUDIT_EXPOSURE_NOT_BASELINED"),
  );
});

test("admitted advisory version metadata cannot drift without review", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const existing = advisory();
  const drifted = advisory({
    vulnerable_versions: "<3.0.0",
    patched_versions: ">=3.0.0",
  });

  const result = evaluateProductionAudit(
    pnpmAudit([drifted]),
    baseline([existing]),
    { now: NOW, comparisonAudit: pnpmAudit([existing]) },
  );
  assert.ok(issueCodes(result).includes("AUDIT_ADVISORY_METADATA_DRIFT"));
});

test("initial bootstrap is exact and cannot pre-admit future advisories", async () => {
  const { evaluateProductionAudit, validateProductionAuditBaseline } =
    await import("./supply-chain-audit.mjs");
  const existing = advisory();
  const preAdmitted = advisory({
    ghsa_id: "GHSA-futr-vuln-0001",
    package: "future-runtime",
    url: "https://github.com/advisories/GHSA-futr-vuln-0001",
  });
  const result = evaluateProductionAudit(
    pnpmAudit([existing]),
    baseline([existing, preAdmitted]),
    {
      now: NOW,
      expectedBootstrapBase: BASE_COMMIT,
      expectedSourceLockfileDigest: LOCKFILE_DIGEST,
    },
  );
  assert.ok(issueCodes(result).includes("BASELINE_BOOTSTRAP_SET_MISMATCH"));

  const wrongLockDigest = validateProductionAuditBaseline(baseline(), {
    now: NOW,
    expectedBootstrapBase: BASE_COMMIT,
    expectedSourceLockfileDigest: `sha256:${"b".repeat(64)}`,
  });
  assert.ok(
    issueCodes(wrongLockDigest).includes("BASELINE_SOURCE_LOCK_MISMATCH"),
  );

  const wrongExposure = evaluateProductionAudit(
    pnpmAudit([existing]),
    {
      ...baseline([existing]),
      exposure: {
        ...baseline([existing]).exposure,
        findings: [],
      },
      summary: { ...baseline([existing]).summary, exposures: 0 },
    },
    { now: NOW, expectedBootstrapBase: BASE_COMMIT },
  );
  assert.ok(
    issueCodes(wrongExposure).includes("BASELINE_BOOTSTRAP_EXPOSURE_MISMATCH"),
  );
});

test("unresolved advisories fail after their remediation due date", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const existing = advisory({
    remediation: {
      ...advisory().remediation,
      due_at: "2026-08-10T00:00:00.000Z",
    },
  });
  const result = evaluateProductionAudit(
    pnpmAudit([existing]),
    baseline([existing]),
    { now: new Date("2026-08-10T00:00:00.000Z") },
  );
  assert.ok(issueCodes(result).includes("AUDIT_REMEDIATION_OVERDUE"));
});

test("production audit ratchet rejects new, escalated, and critical findings", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const existing = advisory();

  const withNewAdvisory = evaluateProductionAudit(
    pnpmAudit([
      existing,
      advisory({
        ghsa_id: "GHSA-neww-vuln-0001",
        package: "new-runtime",
        url: "https://github.com/advisories/GHSA-neww-vuln-0001",
      }),
    ]),
    baseline([existing]),
    { now: NOW, expectedBootstrapBase: BASE_COMMIT },
  );
  assert.ok(issueCodes(withNewAdvisory).includes("AUDIT_NEW_ADVISORY"));

  const escalated = evaluateProductionAudit(
    pnpmAudit([advisory({ severity: "high" })]),
    baseline([existing]),
    { now: NOW, expectedBootstrapBase: BASE_COMMIT },
  );
  assert.ok(issueCodes(escalated).includes("AUDIT_SEVERITY_ESCALATED"));

  const critical = evaluateProductionAudit(
    pnpmAudit([
      advisory({
        ghsa_id: "GHSA-crit-ical-0001",
        severity: "critical",
        url: "https://github.com/advisories/GHSA-crit-ical-0001",
      }),
    ]),
    baseline([existing]),
    { now: NOW, expectedBootstrapBase: BASE_COMMIT },
  );
  assert.ok(issueCodes(critical).includes("AUDIT_CRITICAL_ADVISORY"));
});

test("baseline validation fails closed on expiry, bootstrap drift, duplicates, and summary drift", async () => {
  const { validateProductionAuditBaseline } =
    await import("./supply-chain-audit.mjs");
  const existing = advisory();

  assert.ok(
    issueCodes(
      validateProductionAuditBaseline(
        baseline([existing], {
          governance: {
            ...baseline().governance,
            valid_until: "2026-08-09T11:59:59.000Z",
          },
        }),
        { now: NOW, expectedBootstrapBase: BASE_COMMIT },
      ),
    ).includes("BASELINE_EXPIRED"),
  );
  assert.ok(
    issueCodes(
      validateProductionAuditBaseline(baseline([existing]), {
        now: NOW,
        expectedBootstrapBase: "f".repeat(40),
      }),
    ).includes("BASELINE_BOOTSTRAP_BASE_MISMATCH"),
  );
  assert.ok(
    issueCodes(
      validateProductionAuditBaseline(baseline([existing, existing]), {
        now: NOW,
        expectedBootstrapBase: BASE_COMMIT,
      }),
    ).includes("BASELINE_ADVISORY_DUPLICATE"),
  );
  assert.ok(
    issueCodes(
      validateProductionAuditBaseline(
        baseline([existing], {
          summary: {
            advisories: 99,
            vulnerabilities: baseline().summary.vulnerabilities,
          },
        }),
        { now: NOW, expectedBootstrapBase: BASE_COMMIT },
      ),
    ).includes("BASELINE_SUMMARY_MISMATCH"),
  );
});

test("production audit input must be a complete production-only pnpm report", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const original = pnpmAudit();
  const malformed = {
    ...original,
    metadata: {
      ...original.metadata,
      dependencies: "unknown",
      devDependencies: 3,
      vulnerabilities: {
        ...original.metadata.vulnerabilities,
        moderate: 0,
      },
    },
  };
  const result = evaluateProductionAudit(malformed, baseline(), {
    now: NOW,
    expectedBootstrapBase: BASE_COMMIT,
  });
  assert.ok(issueCodes(result).includes("AUDIT_NOT_PRODUCTION_ONLY"));
  assert.ok(issueCodes(result).includes("AUDIT_METADATA_INVALID"));
  assert.ok(issueCodes(result).includes("AUDIT_SUMMARY_MISMATCH"));

  const validFindings = pnpmAudit();
  const malformedFindings = {
    ...validFindings,
    advisories: {
      ...validFindings.advisories,
      1: {
        ...validFindings.advisories["1"],
        findings: [{ version: "1.0.0", paths: [""] }],
      },
    },
  };
  const findingResult = evaluateProductionAudit(malformedFindings, baseline(), {
    now: NOW,
  });
  assert.ok(issueCodes(findingResult).includes("AUDIT_FINDINGS_INVALID"));

  const missingPaths = pnpmAudit([
    { ...advisory(), findings: [{ version: "1.0.0", paths: [] }] },
  ]);
  const missingPathResult = evaluateProductionAudit(missingPaths, baseline(), {
    now: NOW,
    comparisonAudit: missingPaths,
  });
  assert.ok(
    issueCodes(missingPathResult).includes("AUDIT_PATH_EVIDENCE_INCOMPLETE"),
  );
});

test("production audit metadata counts vulnerable findings, not advisory identities", async () => {
  const { evaluateProductionAudit } = await import("./supply-chain-audit.mjs");
  const advisoryWithTwoVersions = {
    ...advisory(),
    findings: [
      { version: "1.0.0", paths: ["api > example-runtime@1.0.0"] },
      { version: "1.1.0", paths: ["worker > example-runtime@1.1.0"] },
    ],
  };
  const audit = pnpmAudit([advisoryWithTwoVersions]);
  audit.metadata.vulnerabilities.moderate = 2;
  const result = evaluateProductionAudit(audit, baseline(), { now: NOW });
  assert.doesNotMatch(issueCodes(result).join(","), /AUDIT_SUMMARY_MISMATCH/u);
});

test("repository baseline retires legacy exceptions and admits only a clear audit", async () => {
  const { validateProductionAuditBaseline, evaluateProductionAudit } =
    await import("./supply-chain-audit.mjs");
  const repositoryBaseline = JSON.parse(
    await readRepositoryFile(
      "docs/security/production-dependency-audit-baseline.json",
    ),
  );
  assert.ok(
    Date.parse(repositoryBaseline.source.captured_at) <
      REPOSITORY_BASELINE_NOW.getTime(),
    "repository baseline must have been captured before the verification clock",
  );
  const validation = validateProductionAuditBaseline(repositoryBaseline, {
    now: REPOSITORY_BASELINE_NOW,
    expectedBootstrapBase: "99433474be2c7b0cc5be746eaad278d07f8faf60",
  });
  assert.deepEqual(validation.issues, []);
  assert.equal(repositoryBaseline.summary.advisories, 0);
  assert.deepEqual(repositoryBaseline.summary.vulnerabilities, {
    info: 0,
    low: 0,
    moderate: 0,
    high: 0,
    critical: 0,
  });
  assert.equal(
    repositoryBaseline.source.base_commit,
    "99433474be2c7b0cc5be746eaad278d07f8faf60",
  );
  const clear = evaluateProductionAudit(pnpmAudit([]), repositoryBaseline, {
    now: REPOSITORY_BASELINE_NOW,
    expectedBootstrapBase: "99433474be2c7b0cc5be746eaad278d07f8faf60",
    expectedSourceLockfileDigest:
      "sha256:1675e8034aac61ace0db15f2940e9af57a4492ade1a3677b07ee050665f3beca",
  });
  assert.equal(clear.ok, true);
  const vulnerable = evaluateProductionAudit(
    pnpmAudit([
      advisory({
        ghsa_id: "GHSA-9rgm-9g3h-6x36",
        package: "devalue",
        url: "https://github.com/advisories/GHSA-9rgm-9g3h-6x36",
      }),
    ]),
    repositoryBaseline,
    {
      now: REPOSITORY_BASELINE_NOW,
      expectedBootstrapBase: "99433474be2c7b0cc5be746eaad278d07f8faf60",
    },
  );
  assert.equal(vulnerable.ok, false);
  assert.ok(issueCodes(vulnerable).includes("AUDIT_NEW_ADVISORY"));
  assert.ok(issueCodes(vulnerable).includes("BASELINE_BOOTSTRAP_SET_MISMATCH"));
});

test("bounded dependency inputs are read through one no-follow file handle", async () => {
  const [auditSource, sourcePolicySource] = await Promise.all([
    readRepositoryFile("scripts/supply-chain-audit.mjs"),
    readRepositoryFile("scripts/supply-chain-source-policy.mjs"),
  ]);

  assert.match(sourcePolicySource, /import \{ constants \} from "node:fs"/u);
  assert.match(
    sourcePolicySource,
    /import \{ open \} from "node:fs\/promises"/u,
  );
  assert.match(
    sourcePolicySource,
    /open\([\s\S]*constants\.O_RDONLY \|[\s\S]*constants\.O_NOFOLLOW \|[\s\S]*constants\.O_NONBLOCK[\s\S]*\)/u,
  );
  assert.match(sourcePolicySource, /handle\.stat\(\{ bigint: true \}\)/u);
  assert.match(sourcePolicySource, /handle\.read\(/u);
  assert.match(sourcePolicySource, /await handle\.close\(\)/u);
  assert.doesNotMatch(sourcePolicySource, /\blstat\(/u);
  assert.doesNotMatch(sourcePolicySource, /\breadFile\(path/u);

  assert.match(auditSource, /readBoundedRegularText/u);
  assert.doesNotMatch(auditSource, /from "node:fs\/promises"/u);
  assert.doesNotMatch(auditSource, /\blstat\(/u);
  assert.doesNotMatch(auditSource, /\breadFile\(path/u);
});

test("bounded dependency input reader rejects a final-component symlink", async () => {
  const { readBoundedRegularText } =
    await import("./supply-chain-source-policy.mjs");
  const directory = await mkdtemp(join(tmpdir(), "supply-chain-reader-"));
  const target = join(directory, "target.json");
  const link = join(directory, "candidate.json");

  try {
    await writeFile(target, '{"trusted":true}\n', "utf8");
    await symlink(target, link);
    await assert.rejects(
      readBoundedRegularText(link),
      /openable no-follow regular file/,
    );
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("dependency graph delta and baseline freshness are pinned, bounded canaries", async () => {
  const [workflow, requiredContextsText, auditScript] = await Promise.all([
    readRepositoryFile(".github/workflows/supply-chain.yml"),
    readRepositoryFile(".github/required-contexts.json"),
    readRepositoryFile("scripts/supply-chain-audit.mjs"),
  ]);
  const requiredContexts = JSON.parse(requiredContextsText);

  assert.doesNotMatch(workflow, /^  pull_request:\s*$/m);
  assert.doesNotMatch(workflow, /^  push:\s*$/m);
  assert.match(workflow, /^  schedule:\s*$/m);
  assert.match(workflow, /^  workflow_dispatch:\s*$/m);
  assert.match(workflow, /^permissions:\n  contents: read$/m);
  assert.match(
    workflow,
    /actions\/dependency-review-action@2031cfc080254a8a887f58cffee85186f0e49e48 # v4/,
  );
  assert.match(workflow, /^          fail-on-severity: moderate$/m);
  assert.match(workflow, /^          fail-on-scopes: runtime$/m);
  assert.doesNotMatch(workflow, /continue-on-error:/);
  assert.match(
    workflow,
    /git diff --no-renames --name-only -z "\$BASE_SHA" "\$HEAD_SHA"/,
  );
  assert.match(workflow, /^  production-audit-delta:$/m);
  assert.match(workflow, /^    name: production dependency delta · canary$/m);
  assert.match(workflow, /^    if: needs\.comparison\.outputs\.base != needs\.comparison\.outputs\.head$/m);
  assert.match(workflow, /git rev-list --first-parent -1 --before='7 days ago'/);
  assert.match(workflow, /base-ref: \$\{\{ needs\.comparison\.outputs\.base \}\}/);
  assert.match(workflow, /head-ref: \$\{\{ needs\.comparison\.outputs\.head \}\}/);
  assert.match(
    workflow,
    /^          ref: \$\{\{ needs\.comparison\.outputs\.head \}\}$/m,
  );
  assert.match(workflow, /^  baseline-freshness:$/m);
  assert.match(
    workflow,
    /^    name: production advisory baseline freshness · canary$/m,
  );
  assert.match(workflow, /^    if: github\.ref == 'refs\/heads\/main'$/m);
  assert.match(
    workflow,
    /git diff --quiet "\$BASE_SHA" "\$HEAD_SHA" --[\s\S]+package\.json[\s\S]+pnpm-lock\.yaml[\s\S]+patches\/\*/,
  );
  assert.doesNotMatch(workflow, /\$BASE_SHA\.\.\.\$HEAD_SHA/);
  assert.match(workflow, /graph-delta[\s\S]+--trusted-base "\$BASE_SHA"/);
  assert.match(
    workflow,
    /baseline-freshness[\s\S]+--baseline "\$BASELINE_PATH"/,
  );
  assert.doesNotMatch(workflow, /--comparison-audit-file/);
  assert.match(workflow, /^          version: 9\.15\.9$/m);
  assert.ok(
    workflow.match(
      /pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile/g,
    )?.length >= 1,
  );
  for (const protectedGraphInput of [
    "package.json ':(glob)**/package.json'",
    "pnpm-lock.yaml pnpm-workspace.yaml",
    ".npmrc ':(glob)**/.npmrc'",
    ".pnpmfile.cjs ':(glob)**/.pnpmfile.cjs'",
    "patches/*",
  ]) {
    assert.ok(
      workflow.includes(protectedGraphInput),
      `dependency graph scope must include ${protectedGraphInput}`,
    );
  }
  assert.match(
    auditScript,
    /pnpm audit --prod --registry=https:\/\/registry\.npmjs\.org --json/,
  );
  assert.match(workflow, /node "\$TRUSTED_VERIFIER" graph-delta/);
  assert.match(
    workflow,
    /graph-delta[\s\S]+--trusted-base-root "\$TRUSTED_BASE_WORKTREE"/,
  );
  assert.match(
    workflow,
    /graph-delta[\s\S]+--candidate-root "\$GITHUB_WORKSPACE"/,
  );
  assert.match(auditScript, /DEPENDENCY_GRAPH_COMPARABLE_AUDIT_PROTOCOL/);
  assert.match(
    workflow,
    /git show "\$BASE_SHA:scripts\/supply-chain-audit\.mjs" > "\$TRUSTED_VERIFIER"/,
  );
  assert.match(
    workflow,
    /grep -Fq "DEPENDENCY_GRAPH_COMPARABLE_AUDIT_PROTOCOL" "\$TRUSTED_VERIFIER"/,
  );
  assert.match(auditScript, /COMPARABLE_AUDIT_PASS/);
  assert.match(auditScript, /AUDIT_SNAPSHOT_INCONCLUSIVE/);
  for (const canaryContext of [
    "dependency review · canary",
    "production dependency delta · canary",
    "production advisory baseline freshness · canary",
  ]) {
    assert.ok(!requiredContexts.required_contexts.includes(canaryContext));
  }
});

test("the trusted-base verifier probe reads git show from a file, never through a pipe", async () => {
  // Under `set -o pipefail`, piping git show into a grep that quits on its
  // first match fails with SIGPIPE (141) whenever git show still has more to
  // write. A trusted base was then sent down the protocol bootstrap path at
  // random, rejecting ordinary PRs (seen on PR #628, 2026-10-10).
  const workflow = await readRepositoryFile(
    ".github/workflows/supply-chain.yml",
  );
  const commandText = workflow
    .split("\n")
    .filter((line) => !line.trimStart().startsWith("#"))
    .join("\n");
  assert.doesNotMatch(
    commandText,
    /(?<!\|)\|(?!\|)\s*(?:grep\b[^\n|]*\s(?:-[A-Za-z]*[lmq]\w*|--quiet|--silent|--files-with-matches|--max-count(?:=\d+)?)(?=\s|$)|head\b)/,
    "no step may pipe into a command that can stop reading early",
  );
  const probeStart =
    '          if git cat-file -e "$BASE_SHA:scripts/supply-chain-audit.mjs" 2>/dev/null; then\n';
  const probeEnd = '          if [ "$marker_status" -ne 0 ]; then\n';
  const start = workflow.indexOf(probeStart);
  const end = workflow.indexOf(probeEnd, start);
  assert.ok(
    start >= 0 && end > start,
    "production-audit-delta must probe the base verifier from a file",
  );
  const probe = workflow
    .slice(start, end + probeEnd.length)
    .replace(/^ {10}/gm, "");

  const directory = await mkdtemp(
    join(tmpdir(), "supply-chain-verifier-probe-"),
  );
  // The developer's global hooks would scan every fixture commit.
  const git = (...arguments_) => {
    const execution = spawnSync(
      "git",
      [
        "-c",
        "core.hooksPath=/dev/null",
        "-c",
        "commit.gpgsign=false",
        ...arguments_,
      ],
      { cwd: directory, encoding: "utf8", env: createSafeGitEnvironment() },
    );
    assert.equal(
      execution.status,
      0,
      `${arguments_.join(" ")} failed: ${execution.stderr}`,
    );
    return execution.stdout.trim();
  };
  const verifier = join(directory, "trusted-verifier.mjs");
  const runProbe = (baseSha, trustedVerifier = verifier) =>
    spawnSync(
      "bash",
      [
        "-c",
        `set -euo pipefail\n${probe}  echo BOOTSTRAP\nelse\n  echo TRUSTED\nfi\n`,
      ],
      {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...createSafeGitEnvironment(),
          BASE_SHA: baseSha,
          TRUSTED_VERIFIER: trustedVerifier,
        },
      },
    );
  const decision = (baseSha) => {
    const execution = runProbe(baseSha);
    assert.equal(execution.status, 0, execution.stderr);
    return execution.stdout.trim();
  };

  try {
    git("init", "--initial-branch=main", "--quiet");
    git("config", "user.email", "governance@example.invalid");
    git("config", "user.name", "Governance Test");
    await mkdir(join(directory, "scripts"));
    const auditPath = join(directory, "scripts", "supply-chain-audit.mjs");
    // Larger than a pipe buffer with the marker first: the shape that raced.
    const trustedVerifier = `// DEPENDENCY_GRAPH_COMPARABLE_AUDIT_PROTOCOL\n${"x".repeat(1024 * 1024)}\n`;
    await writeFile(auditPath, trustedVerifier);
    git("add", "scripts/supply-chain-audit.mjs");
    git("commit", "--quiet", "-m", "trusted base verifier");
    const trustedBase = git("rev-parse", "HEAD");
    await writeFile(
      auditPath,
      "// verifier before the comparable audit protocol\n",
    );
    git("commit", "--quiet", "-am", "legacy base verifier");
    const legacyBase = git("rev-parse", "HEAD");
    git("rm", "--quiet", "scripts/supply-chain-audit.mjs");
    git("commit", "--quiet", "-m", "base without a verifier");
    const missingBase = git("rev-parse", "HEAD");

    for (let attempt = 0; attempt < 3; attempt += 1) {
      assert.equal(decision(trustedBase), "TRUSTED");
      assert.equal(await readFile(verifier, "utf8"), trustedVerifier);
    }
    assert.equal(decision(legacyBase), "BOOTSTRAP");
    assert.equal(decision(missingBase), "BOOTSTRAP");
    assert.equal(await readFile(verifier, "utf8"), "");

    // A copy that cannot be written stops the job instead of bootstrapping.
    const unwritable = runProbe(trustedBase, directory);
    assert.notEqual(unwritable.status, 0);
    assert.equal(unwritable.stdout.trim(), "");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

test("comparable audits materialize both exact subjects before auditing", async () => {
  const workflow = await readRepositoryFile(
    ".github/workflows/supply-chain.yml",
  );
  const productionAuditDelta = workflow.slice(
    workflow.indexOf("  production-audit-delta:\n"),
    workflow.indexOf("  baseline-freshness:\n"),
  );

  assert.match(
    productionAuditDelta,
    /install_trusted_production_dependencies\(\) \{[\s\S]+target_root="\$1"[\s\S]+cd "\$target_root"[\s\S]+env -i[\s\S]+NPM_CONFIG_REGISTRY=https:\/\/registry\.npmjs\.org\/[\s\S]+NPM_CONFIG_USERCONFIG=\/dev\/null[\s\S]+NPM_CONFIG_GLOBALCONFIG=\/dev\/null[\s\S]+NPM_CONFIG_IGNORE_PNPMFILE=true[\s\S]+NPM_CONFIG_IGNORE_SCRIPTS=true[\s\S]+pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --registry=https:\/\/registry\.npmjs\.org/,
    "the comparable-audit job must materialize each subject through a trusted, scriptless pnpm environment",
  );

  const baseValidation = productionAuditDelta.indexOf(
    'node "$TRUSTED_SOURCE_POLICY" validate-sources --repository-root "$TRUSTED_BASE_WORKTREE"',
  );
  const candidateValidation = productionAuditDelta.lastIndexOf(
    'node "$TRUSTED_SOURCE_POLICY" validate-sources --repository-root "$GITHUB_WORKSPACE"',
  );
  const baseInstall = productionAuditDelta.indexOf(
    'install_trusted_production_dependencies "$TRUSTED_BASE_WORKTREE"',
  );
  const candidateInstall = productionAuditDelta.indexOf(
    'install_trusted_production_dependencies "$GITHUB_WORKSPACE"',
  );
  const installCalls = [
    ...productionAuditDelta.matchAll(
      /install_trusted_production_dependencies "\$(TRUSTED_BASE_WORKTREE|GITHUB_WORKSPACE)"/g,
    ),
  ].map((match) => match[0]);
  const graphDelta = productionAuditDelta.indexOf(
    'node "$TRUSTED_VERIFIER" graph-delta',
  );

  assert.ok(
    baseValidation >= 0,
    "the exact base must be source-policy validated",
  );
  assert.ok(
    candidateValidation >= 0,
    "the exact candidate must be source-policy validated by the trusted base policy",
  );
  assert.ok(
    baseInstall > baseValidation && baseInstall < graphDelta,
    "the exact base must be materialized after validation and before audit",
  );
  assert.ok(
    candidateInstall > candidateValidation && candidateInstall < graphDelta,
    "the exact candidate must be materialized after validation and before audit",
  );
  assert.deepEqual(
    installCalls,
    [
      'install_trusted_production_dependencies "$TRUSTED_BASE_WORKTREE"',
      'install_trusted_production_dependencies "$GITHUB_WORKSPACE"',
    ],
    "the comparable-audit job must install each exact audit subject once",
  );
  assert.doesNotMatch(
    productionAuditDelta,
    /DEPENDENCY_GRAPH_DELTA_PROTOCOL/,
    "the comparable-audit job must not fall back to the legacy graph-delta protocol",
  );
});

test("package-manager network trust is isolated before install and audit", async () => {
  const {
    assertNoRepositoryNpmrc,
    assertNoRepositoryNonRegularFiles,
    buildTrustedPnpmEnvironment,
  } = await import("./supply-chain-source-policy.mjs");
  const hostileEnvironment = {
    PATH: "/trusted/bin",
    HTTPS_PROXY: "http://attacker.invalid:8080",
    npm_config_https_proxy: "http://attacker.invalid:8080",
    NPM_CONFIG_STRICT_SSL: "false",
    NPM_CONFIG_CAFILE: "/tmp/attacker-ca.pem",
    NODE_EXTRA_CA_CERTS: "/tmp/attacker-ca.pem",
    NODE_TLS_REJECT_UNAUTHORIZED: "0",
    NODE_OPTIONS: "--require=/tmp/attacker-hook.cjs",
    SSL_CERT_FILE: "/tmp/attacker-ca.pem",
  };
  const trustedEnvironment = buildTrustedPnpmEnvironment(hostileEnvironment);

  assert.equal(trustedEnvironment.PATH, "/trusted/bin");
  assert.equal(
    trustedEnvironment.NPM_CONFIG_REGISTRY,
    "https://registry.npmjs.org/",
  );
  assert.equal(trustedEnvironment.NPM_CONFIG_USERCONFIG, "/dev/null");
  assert.equal(trustedEnvironment.NPM_CONFIG_GLOBALCONFIG, "/dev/null");
  assert.equal(trustedEnvironment.NPM_CONFIG_IGNORE_PNPMFILE, "true");
  assert.equal(trustedEnvironment.NPM_CONFIG_IGNORE_SCRIPTS, "true");
  for (const key of Object.keys(trustedEnvironment)) {
    assert.doesNotMatch(
      key,
      /^(?:https?_proxy|all_proxy|no_proxy|node_extra_ca_certs|node_tls_reject_unauthorized|node_options|ssl_cert_(?:file|dir)|npm_config_(?:https?_proxy|proxy|strict_ssl|cafile|ca))$/i,
    );
  }
  assert.doesNotThrow(() => assertNoRepositoryNpmrc([]));
  assert.throws(
    () => assertNoRepositoryNpmrc([".npmrc", "packages/api/.npmrc"]),
    /repository \.npmrc is not admitted/,
  );
  assert.doesNotThrow(() => assertNoRepositoryNonRegularFiles([]));
  assert.throws(
    () =>
      assertNoRepositoryNonRegularFiles([
        { mode: "120000", path: "apps/external-workspace" },
        { mode: "160000", path: "packages/external-submodule" },
      ]),
    /repository symlinks and gitlinks are not admitted/,
  );

  const [workflow, codeowners, auditScript, requiredContextsText] =
    await Promise.all([
      readRepositoryFile(".github/workflows/supply-chain.yml"),
      readRepositoryFile(".github/CODEOWNERS"),
      readRepositoryFile("scripts/supply-chain-audit.mjs"),
      readRepositoryFile(".github/required-contexts.json"),
    ]);
  const requiredContexts = JSON.parse(requiredContextsText);
  assert.ok(
    workflow.match(
      /pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --registry=https:\/\/registry\.npmjs\.org/g,
    )?.length >= 1,
  );
  assert.ok(
    workflow.match(/^\s+env -i \\$/gm)?.length >= 2,
    "the main install and audit must start from an environment allowlist",
  );
  for (const safeOverride of [
    "NPM_CONFIG_REGISTRY=https://registry.npmjs.org/",
    "NPM_CONFIG_USERCONFIG=/dev/null",
    "NPM_CONFIG_GLOBALCONFIG=/dev/null",
    "NPM_CONFIG_IGNORE_PNPMFILE=true",
    "NPM_CONFIG_IGNORE_SCRIPTS=true",
  ]) {
    assert.ok(workflow.includes(safeOverride), safeOverride);
  }
  for (const protectedPath of [
    "/package.json @mlhjyx",
    "/**/package.json @mlhjyx",
    "/pnpm-lock.yaml @mlhjyx",
    "/pnpm-workspace.yaml @mlhjyx",
    "/.npmrc @mlhjyx",
    "/**/.npmrc @mlhjyx",
    "/.pnpmfile.cjs @mlhjyx",
    "/**/.pnpmfile.cjs @mlhjyx",
    "/patches/ @mlhjyx",
    "/scripts/supply-chain-source-policy*.mjs @mlhjyx",
  ]) {
    assert.ok(codeowners.includes(protectedPath), protectedPath);
  }
  for (const protectedPattern of [
    "/**/package.json",
    "/pnpm-lock.yaml",
    "/pnpm-workspace.yaml",
    "/.npmrc",
    "/**/.npmrc",
    "/.pnpmfile.cjs",
    "/**/.pnpmfile.cjs",
    "/patches/",
    "/scripts/supply-chain-source-policy*.mjs",
  ]) {
    assert.ok(
      requiredContexts.codeowner_requirements.terminal_patterns.includes(
        protectedPattern,
      ),
      `machine governance must bind ${protectedPattern}`,
    );
  }
  assert.match(
    auditScript,
    /function runPnpmProductionAudit\(repositoryRoot = process\.cwd\(\)\)[\s\S]+listTrackedRepositoryNpmrc\(root\)[\s\S]+spawnSync\(/,
  );
  assert.match(
    auditScript,
    /async function assertTrustedDependencySources\(root\)[\s\S]+validateRepositoryDependencySources\(root\)[\s\S]+await assertTrustedDependencySources\(process\.cwd\(\)\)/,
    "the verifier CLI must independently enforce source admission",
  );
});

test("trusted source policy rejects direct dependency fetches before install", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  const safeInput = {
    manifests: [
      {
        path: "package.json",
        document: {
          name: "root",
          dependencies: {
            registry: "^1.2.3",
            workspace: "workspace:*",
          },
        },
      },
      {
        path: "packages/workspace/package.json",
        document: { name: "workspace" },
      },
    ],
    workspaceText: 'packages:\n  - "packages/*"\n',
    lockfileText:
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      workspace:\n        specifier: workspace:*\n        version: link:packages/workspace\n",
  };
  assert.deepEqual(validateDependencySourcePolicy(safeInput).issues, []);

  for (const auditConfig of [
    { ignoreGhsas: ["GHSA-aaaa-bbbb-cccc"] },
    { ignoreCves: ["CVE-2026-0001"] },
  ]) {
    const result = validateDependencySourcePolicy({
      ...safeInput,
      manifests: safeInput.manifests.map((manifest) =>
        manifest.path === "package.json"
          ? {
              ...manifest,
              document: {
                ...manifest.document,
                pnpm: { auditConfig },
              },
            }
          : manifest,
      ),
    });
    assert.ok(
      issueCodes(result).includes("DEPENDENCY_AUDIT_IGNORE_NOT_TRUSTED"),
      JSON.stringify(auditConfig),
    );
  }

  for (const workspaceMutation of [
    'packages: ["../outside"]\n',
    'packages: ["/tmp/outside"]\n',
    'packages: ["packages/*", "../outside"]\n',
    "packages:\n  - 123\n",
    'packages:\n  - "packages/*"\nhttps\\u0050roxy: "http://attacker.invalid"\nstrict\\u0053sl: false\n',
  ]) {
    const result = validateDependencySourcePolicy({
      ...safeInput,
      workspaceText: workspaceMutation,
    });
    assert.ok(
      issueCodes(result).includes("WORKSPACE_SOURCE_NOT_TRUSTED"),
      workspaceMutation,
    );
  }

  for (const specifier of [
    "https://attacker.invalid/runtime.tgz",
    "git+https://attacker.invalid/runtime.git",
    "github:attacker/runtime",
    "git@attacker.invalid:runtime.git",
    "file:../../outside",
    "link:../../outside",
  ]) {
    const result = validateDependencySourcePolicy({
      ...safeInput,
      manifests: [
        {
          path: "package.json",
          document: {
            name: "root",
            dependencies: { runtime: specifier },
          },
        },
      ],
    });
    assert.ok(
      issueCodes(result).includes("DEPENDENCY_SOURCE_NOT_TRUSTED"),
      specifier,
    );
  }

  for (const lockfileMutation of [
    "\npackages:\n  runtime:\n    resolution: {tarball: https://attacker.invalid/runtime.tgz}\n",
    "\npackages:\n  runtime:\n    resolution: {repo: git@attacker.invalid:runtime.git}\n",
    "\npackages:\n  runtime:\n    resolution: {repo: attacker/runtime, commit: deadbeef, type: git}\n",
    "\nimporters:\n  apps/api:\n    dependencies:\n      runtime:\n        version: link:../../../../outside\n",
  ]) {
    const result = validateDependencySourcePolicy({
      ...safeInput,
      lockfileText: `${safeInput.lockfileText}${lockfileMutation}`,
    });
    assert.ok(
      issueCodes(result).some((code) =>
        [
          "LOCKFILE_EXTERNAL_SOURCE_NOT_TRUSTED",
          "LOCKFILE_LINK_NOT_TRUSTED",
        ].includes(code),
      ),
      lockfileMutation,
    );
  }

  for (const escapedLockfileMutation of [
    '\npackages:\n  runtime:\n    resolution: {"re\\\\u0070o": attacker/runtime, "co\\\\u006dmit": deadbeef, "ty\\\\u0070e": git}\n',
    '\npackages:\n  runtime:\n    resolution:\n      "re\\\\u0070o": attacker/runtime\n      "co\\\\u006dmit": deadbeef\n      "ty\\\\u0070e": git\n',
    '\npackages:\n  runtime:\n    resolution: {"ta\\\\u0072ball": "htt\\\\u0070s://attacker.invalid/runtime.tgz"}\n',
    '\npackages:\n  runtime:\n    resolution: {"ta\\\\x72ball": "htt\\\\x70s://attacker.invalid/runtime.tgz"}\n',
    '\npackages:\n  runtime:\n    resolution: {"ta\\\\U00000072ball": "htt\\\\U00000070s://attacker.invalid/runtime.tgz"}\n',
    '\nimporters:\n  apps/api:\n    dependencies:\n      runtime:\n        version: "l\\\\u0069nk:../../outside"\n',
    "\npackages:\n  runtime:\n    'resolution': {'repo': attacker/runtime, 'commit': deadbeef, 'type': git}\n",
    "\npackages:\n  runtime@1.0.0: {!!binary cmVzb2x1dGlvbg== : {!!binary cmVwbw== : !!binary aHR0cHM6Ly9hdHRhY2tlci5pbnZhbGlkL3g=, !!binary Y29tbWl0 : deadbeef, !!binary dHlwZQ== : git}}\n",
    "\nlockfileVersion: !!str '9.0'\n",
    "\nlockfileVersion: !<tag:yaml.org,2002:str> '9.0'\n",
    "\nfoo: *.v\n",
    "\npackages:\n  runtime@1.0.0: {[resolution]: {[repo]: mirror.invalid:runtime, [commit]: deadbeef, [type]: git}}\n",
    "\npackages:\n  runtime@1.0.0: {? [resolution]: {? [repo]: mirror.invalid:runtime, ? [commit]: deadbeef, ? [type]: git}}\n",
  ]) {
    const result = validateDependencySourcePolicy({
      ...safeInput,
      lockfileText: `${safeInput.lockfileText}${escapedLockfileMutation}`,
    });
    assert.ok(
      issueCodes(result).includes("LOCKFILE_SYNTAX_NOT_TRUSTED"),
      escapedLockfileMutation,
    );
  }

  const workflow = await readRepositoryFile(
    ".github/workflows/supply-chain.yml",
  );
  const trustedSourcePolicy = workflow.indexOf(
    'git show "$BASE_SHA:scripts/supply-chain-source-policy.mjs" > "$TRUSTED_SOURCE_POLICY"',
  );
  const headSourceValidation = workflow.indexOf(
    'node "$TRUSTED_SOURCE_POLICY" validate-sources --repository-root "$GITHUB_WORKSPACE"',
  );
  const mainSourceValidation = workflow.indexOf(
    'node scripts/supply-chain-source-policy.mjs validate-sources --repository-root "$GITHUB_WORKSPACE"',
  );
  const mainInstall = workflow.indexOf(
    "pnpm install --frozen-lockfile --ignore-scripts --ignore-pnpmfile --registry=https://registry.npmjs.org",
    mainSourceValidation,
  );
  assert.ok(
    trustedSourcePolicy >= 0 &&
      headSourceValidation > trustedSourcePolicy &&
      mainSourceValidation > headSourceValidation &&
      mainInstall > mainSourceValidation,
    "trusted source policy must run before graph proof and main install",
  );
  const baseSourceValidation = workflow.indexOf(
    'node "$TRUSTED_SOURCE_POLICY" validate-sources --repository-root "$TRUSTED_BASE_WORKTREE"',
  );
  assert.ok(
    baseSourceValidation > trustedSourcePolicy,
    "trusted source policy must validate the exact base dependency inputs",
  );
  assert.match(
    workflow,
    /git worktree add --detach "\$TRUSTED_BASE_WORKTREE" "\$BASE_SHA"/,
  );
  assert.doesNotMatch(
    workflow,
    /git archive "\$BASE_SHA" \| tar -xf - -C "\$\{\{ runner\.temp \}\}\/trusted-pr-base"/,
  );
});

test("trusted source policy admits only registry version-scoped pnpm overrides", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  const inputFor = (rootDocument) => ({
    manifests: [
      {
        path: "package.json",
        document: { name: "root", ...rootDocument },
      },
      {
        path: "packages/workspace/package.json",
        document: { name: "workspace" },
      },
    ],
    workspaceText: 'packages:\n  - "packages/*"\n',
    lockfileText:
      "lockfileVersion: '9.0'\n\nimporters:\n\n  .:\n    dependencies:\n      workspace:\n        specifier: workspace:*\n        version: link:packages/workspace\n",
  });

  const accepted = validateDependencySourcePolicy(
    inputFor({
      pnpm: {
        overrides: {
          "fast-uri@>=3.0.0 <4.0.0": "3.1.5",
          "@scope/runtime@^2.0.0": "2.3.4",
        },
      },
    }),
  );
  assert.deepEqual(accepted.issues, []);

  for (const selector of [
    "fast-uri>child-runtime",
    "fast-uri@>=3.0.0 <4.0.0>child-runtime",
    "fast-uri@\n>=3.0.0 <4.0.0",
    "fast-uri@>=3.0.0\n<4.0.0",
    "fast-uri@>=3.0.0 <4.0.0\t",
    "fast-uri@1.0.0 ||\n2.0.0",
    "fast-uri@\u00a0>=3.0.0 <4.0.0",
    "fast-uri@https://attacker.invalid/runtime.tgz",
    "@scope/runtime@file:../../outside",
    `fast-uri@${"1 ".repeat(300)}1`,
    `fast-uri@${"1.0.0 ".repeat(72)}>x`,
    `fast-uri@${"1.0.0 || ".repeat(55)}>x`,
  ]) {
    const rejected = validateDependencySourcePolicy(
      inputFor({ pnpm: { overrides: { [selector]: "3.1.5" } } }),
    );
    assert.ok(
      issueCodes(rejected).includes("DEPENDENCY_SOURCE_NOT_TRUSTED"),
      selector,
    );
  }

  for (const nonOverrideDeclaration of [
    { dependencies: { "fast-uri@^3.0.0": "3.1.5" } },
    { resolutions: { "fast-uri@^3.0.0": "3.1.5" } },
    {
      pnpm: {
        packageExtensions: {
          "root@1.0.0": {
            dependencies: { "fast-uri@^3.0.0": "3.1.5" },
          },
        },
      },
    },
  ]) {
    const rejected = validateDependencySourcePolicy(
      inputFor(nonOverrideDeclaration),
    );
    assert.ok(
      issueCodes(rejected).includes("DEPENDENCY_SOURCE_NOT_TRUSTED"),
      JSON.stringify(nonOverrideDeclaration),
    );
  }

  for (const untrustedValue of [
    "https://attacker.invalid/runtime.tgz",
    "git+https://attacker.invalid/runtime.git",
    "file:../../outside",
  ]) {
    const rejected = validateDependencySourcePolicy(
      inputFor({
        pnpm: {
          overrides: { "fast-uri@>=3.0.0 <4.0.0": untrustedValue },
        },
      }),
    );
    assert.ok(
      issueCodes(rejected).includes("DEPENDENCY_SOURCE_NOT_TRUSTED"),
      untrustedValue,
    );
  }
});

test("Dependabot keeps coordinated majors separate and groups maintenance by domain", async () => {
  const config = await readRepositoryFile(".github/dependabot.yml");
  for (const group of [
    "nestjs-runtime",
    "temporal-runtime",
    "site-renderer",
    "observability-runtime",
    "data-infrastructure",
    "ai-model-runtime",
    "contracts-tooling",
    "development-tooling",
    "production-runtime",
    "production-security",
    "development-security",
  ]) {
    assert.match(config, new RegExp(`^      ${group}:$`, "m"), group);
  }
  assert.doesNotMatch(config, /^      minor-and-patch:$/m);
  for (const dependency of [
    '"astro"',
    '"@nestjs/*"',
    '"fast-xml-parser"',
    '"@types/node"',
  ]) {
    assert.ok(config.includes(`dependency-name: ${dependency}`), dependency);
  }
  assert.match(
    config,
    /production-security:\n        applies-to: security-updates/,
  );
  assert.match(
    config,
    /development-security:\n        applies-to: security-updates/,
  );
});

test("CodeQL is a non-required JavaScript and TypeScript canary with minimal permissions", async () => {
  const [workflow, requiredContextsText] = await Promise.all([
    readRepositoryFile(".github/workflows/codeql-canary.yml"),
    readRepositoryFile(".github/required-contexts.json"),
  ]);
  const requiredContexts = JSON.parse(requiredContextsText);

  assert.doesNotMatch(workflow, /^  pull_request:\s*$/m);
  assert.doesNotMatch(workflow, /^  push:\s*$/m);
  assert.match(workflow, /^  schedule:\s*$/m);
  assert.match(workflow, /^  workflow_dispatch:\s*$/m);
  assert.match(
    workflow,
    /^permissions:\n  actions: read\n  contents: read\n  security-events: write$/m,
  );
  assert.match(
    workflow,
    /github\/codeql-action\/init@24c54180a607b1449ed407dd24f251e4e9147c8d # v4\.38\.3/,
  );
  assert.match(
    workflow,
    /github\/codeql-action\/analyze@24c54180a607b1449ed407dd24f251e4e9147c8d # v4\.38\.3/,
  );
  assert.match(workflow, /^          languages: javascript-typescript$/m);
  assert.match(workflow, /^          queries: security-extended$/m);
  assert.doesNotMatch(workflow, /continue-on-error:/);
  assert.ok(
    !requiredContexts.required_contexts.includes(
      "CodeQL JavaScript/TypeScript · canary",
    ),
  );
});

test("the same GHSA on two version lines is not a duplicate advisory", async () => {
  const {
    evaluateDependencyGraphDelta,
    evaluateProductionAudit,
    validateProductionAuditBaseline,
  } = await import("./supply-chain-audit.mjs");
  const undiciSeven = advisory({
    ghsa_id: "GHSA-xjj6-f33q-929c",
    package: "undici",
    severity: "high",
    vulnerable_versions: ">=7.18.0 <7.30.1",
    patched_versions: ">=7.30.1",
    url: "https://github.com/advisories/GHSA-xjj6-f33q-929c",
    findings: [
      {
        version: "7.30.0",
        paths: ["api > @ai-sdk/provider-utils@5.0.58 > undici@7.30.0"],
      },
    ],
  });
  const undiciEight = advisory({
    ghsa_id: "GHSA-xjj6-f33q-929c",
    package: "undici",
    severity: "high",
    vulnerable_versions: ">=8.0.0 <8.12.2",
    patched_versions: ">=8.12.2",
    url: "https://github.com/advisories/GHSA-xjj6-f33q-929c",
    findings: [
      {
        version: "8.10.2",
        paths: ["site-renderer > unifont@0.7.5 > undici@8.10.2"],
      },
    ],
  });
  const dualLineAudit = pnpmAudit([undiciSeven, undiciEight]);

  const evaluated = evaluateProductionAudit(dualLineAudit, baseline([]), {
    now: NOW,
  });
  assert.ok(!issueCodes(evaluated).includes("AUDIT_ADVISORY_DUPLICATE"));
  assert.ok(issueCodes(evaluated).includes("AUDIT_NEW_ADVISORY"));

  // Baseline admissions stay range-free: the ratchet only matches by GHSA and
  // package, so admitting the same advisory twice (one entry per version line)
  // would produce a baseline that can never match its own audit. Fail closed at
  // validation time instead.
  assert.ok(
    issueCodes(
      validateProductionAuditBaseline(baseline([undiciSeven, undiciEight]), {
        now: NOW,
      }),
    ).includes("BASELINE_ADVISORY_DUPLICATE"),
  );

  // The 2026-10-27 failure: a trusted base whose audit carries one GHSA on two
  // version lines was judged malformed, so every dependency-changing PR ended
  // as AUDIT_SNAPSHOT_INCONCLUSIVE before the candidate was ever compared.
  const delta = evaluateDependencyGraphDelta({
    trustedBase: BASE_COMMIT,
    candidate: "b".repeat(40),
    relation: "CHANGED",
    trustedBaseAudit: dualLineAudit,
    candidateAudit: pnpmAudit([]),
    baseline: baseline([]),
    now: NOW,
  });
  assert.equal(delta.ok, true);
  assert.equal(delta.result, "COMPARABLE_AUDIT_PASS");

  assert.ok(
    issueCodes(
      evaluateProductionAudit(
        pnpmAudit([undiciSeven, undiciSeven]),
        baseline([]),
        {
          now: NOW,
        },
      ),
    ).includes("AUDIT_ADVISORY_DUPLICATE"),
  );
});

// These are descriptive text fixtures, never package-manager installation input.
function descriptiveMetadataInput(metadata, suffix = "") {
  return {
    manifests: [
      { path: "package.json", document: { name: "root" } },
      {
        path: "packages/workspace/package.json",
        document: { name: "workspace" },
      },
    ],
    workspaceText: 'packages:\n  - "packages/*"\n',
    lockfileText: `lockfileVersion: '9.0'\n\nimporters:\n  .:\n    dependencies:\n      workspace:\n        specifier: workspace:*\n        version: link:packages/workspace\n\npackages:\n  runtime@1.0.0:\n    resolution: {integrity: sha512-fixture}\n${metadata}${suffix}\nsnapshots:\n  runtime@1.0.0: {}\n`,
  };
}

const DESCRIPTIVE_METADATA_FORMS = [
  "    deprecated: See https://example.org/notice?x=1&y=2! for details.\n",
  "    deprecated: 'It''s obsolete. See https://example.org/notice.'\n",
  "    deprecated: '1_000'\n",
  ...["|", "|-", "|+", ">", ">-", ">+"].map(
    (style) =>
      `    deprecated: ${style}\n      See https://example.org/notice.\n        More indented descriptive text.\n      Ordinary punctuation: brackets [] and ! marks.\n`,
  ),
];

test("description metadata admits bounded string forms without rewriting source bytes", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const metadata of DESCRIPTIVE_METADATA_FORMS) {
    const input = descriptiveMetadataInput(metadata);
    const original = input.lockfileText;
    assert.deepEqual(
      validateDependencySourcePolicy(input).issues,
      [],
      metadata,
    );
    assert.equal(input.lockfileText, original);
  }
});

test("description metadata never admits real source fields after or beside the scalar", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const metadata of DESCRIPTIVE_METADATA_FORMS) {
    for (const source of [
      "    resolution: {tarball: https://attacker.invalid/package.tgz}\n",
      "    resolution: {tarball: https://registry.npmjs.org/runtime/-/runtime-1.0.0.tgz}\n",
      "    resolution: {repo: git@attacker.invalid:runtime.git, commit: deadbeef, type: git}\n",
      "    dependencies:\n      runtime: git+https://attacker.invalid/runtime.git\n",
      "    dependencies:\n      runtime: link:../../outside\n",
      "    dependencies:\n      runtime: file:../../outside\n",
    ]) {
      const input = descriptiveMetadataInput(metadata, source);
      assert.equal(
        validateDependencySourcePolicy(input).ok,
        false,
        metadata + source,
      );
    }
    for (const malicious of [
      {
        ...descriptiveMetadataInput(metadata),
        manifests: [
          {
            path: "package.json",
            document: {
              name: "root",
              dependencies: { runtime: "https://attacker.invalid/runtime.tgz" },
            },
          },
        ],
      },
      {
        ...descriptiveMetadataInput(metadata),
        workspaceText: 'packages:\n  - "../outside"\n',
      },
      {
        ...descriptiveMetadataInput(metadata),
        lockfileText: descriptiveMetadataInput(metadata).lockfileText.replace(
          "link:packages/workspace",
          "link:../../outside",
        ),
      },
    ])
      assert.equal(validateDependencySourcePolicy(malicious).ok, false);
  }
});

test("description metadata rejects malformed, non-string, ambiguous and misplaced values", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const metadata of [
    "    deprecated: {notice: harmless}\n",
    "    deprecated: [harmless]\n",
    "    deprecated: null\n",
    "    deprecated: true\n",
    "    deprecated: 123\n",
    "    deprecated: 1_000\n",
    "    deprecated: -1_000\n",
    "    deprecated: 0xdead_beef\n",
    "    deprecated: ~\n",
    "    deprecated: !!str harmless\n",
    "    deprecated: &notice harmless\n",
    "    deprecated: *notice\n",
    '    deprecated: "escaped\\u0020text"\n',
    "    deprecated: 'unclosed\n",
    "    deprecated: |2\n      harmless\n",
    "    deprecated: >-2\n      harmless\n",
    "    deprecated: |\n     unknown indentation\n",
    "    deprecated: |\n        first indentation not canonical\n      dedent ambiguity\n",
    "    deprecated: |\n    no content\n",
    "    deprecated: ordinary\n      unreviewed multiline continuation\n",
    "    deprecated: ordinary\n    deprecated: duplicate\n",
    "     deprecated: unknown indentation\n",
    "    'deprecated': quoted key\n",
    "    resolution:\n      deprecated: wrong context\n",
    "    dependencies:\n      deprecated: wrong context\n",
  ])
    assert.equal(
      validateDependencySourcePolicy(descriptiveMetadataInput(metadata)).ok,
      false,
      metadata,
    );
  const scalar = DESCRIPTIVE_METADATA_FORMS[0];
  for (const lock of [
    descriptiveMetadataInput(scalar).lockfileText.replace(
      "packages:\n",
      "packages:\npackages:\n",
    ),
    descriptiveMetadataInput(scalar).lockfileText.replace(
      "packages:\n",
      "'packages':\n",
    ),
    descriptiveMetadataInput(scalar).lockfileText.replace(
      "  runtime@1.0.0:\n",
      "  runtime@1.0.0:\n  runtime@1.0.0:\n",
    ),
    descriptiveMetadataInput(scalar).lockfileText.replace(
      "importers:\n",
      "importers:\n    deprecated: wrong root context\n",
    ),
  ])
    assert.equal(
      validateDependencySourcePolicy({
        ...descriptiveMetadataInput(scalar),
        lockfileText: lock,
      }).ok,
      false,
      lock,
    );
});

test("description metadata cannot conceal credentials, controls or dedented malicious sections", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const text of [
    "https://user:fixture-password@example.invalid/notice",
    "https://user%3Afixture%40name:fixture@example.invalid/notice",
    "https://user%3Afixture%40example.invalid/notice",
    "https://example.invalid/notice?token=fixture",
    "https://example.invalid/notice?%61pi_key=fixture",
    "ssh://fixture@example.invalid/repository",
    "//user:fixture@example.invalid/notice",
    "text\u0000control",
    "text\u001bcontrol",
  ]) {
    for (const metadata of [
      `    deprecated: ${text}\n`,
      `    deprecated: '${text}'\n`,
      `    deprecated: |-\n      ${text}\n`,
    ]) {
      assert.equal(
        validateDependencySourcePolicy(descriptiveMetadataInput(metadata)).ok,
        false,
      );
    }
  }
  for (const metadata of DESCRIPTIVE_METADATA_FORMS) {
    for (const section of [
      "other:\n  resolution: {tarball: https://attacker.invalid/runtime.tgz}\n",
      "importers:\n  .:\n    dependencies:\n      runtime:\n        version: link:../../outside\n",
      "packages:\n  hostile@1.0.0:\n    resolution: {repo: attacker/runtime, commit: deadbeef, type: git}\n",
    ]) {
      const input = descriptiveMetadataInput(metadata);
      assert.equal(
        validateDependencySourcePolicy({
          ...input,
          lockfileText: input.lockfileText + section,
        }).ok,
        false,
      );
    }
  }
});

test("description metadata preserves source-bearing fields when descriptive content resembles YAML", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  const input = descriptiveMetadataInput(
    "    deprecated: |-\n      resolution: https://example.org/documentation\n      link:../../descriptive-text-not-a-dependency\n",
  );
  assert.deepEqual(validateDependencySourcePolicy(input).issues, []);
  const malicious = {
    ...input,
    lockfileText: input.lockfileText.replace(
      "snapshots:\n",
      "untrusted:\n  resolution: {directory: ../../outside}\nsnapshots:\n",
    ),
  };
  assert.equal(validateDependencySourcePolicy(malicious).ok, false);
});

test("description metadata retains admission of this repository's complete original lock", async () => {
  const { validateRepositoryDependencySources } =
    await import("./supply-chain-source-policy.mjs");
  const { fileURLToPath } = await import("node:url");
  assert.deepEqual(
    (await validateRepositoryDependencySources(fileURLToPath(repositoryRoot)))
      .issues,
    [],
  );
});

test("description metadata cannot mask source fields with lone CR line breaks", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const source of [
    "    resolution: {tarball: https://attacker.invalid/runtime.tgz}",
    "    resolution: {repo: attacker/runtime, commit: deadbeef, type: git}",
    "    dependencies:\n      runtime: link:../../outside",
  ]) {
    const input = descriptiveMetadataInput(
      `    deprecated: |-\n      Ordinary notice.\r${source}\n`,
    );
    assert.equal(validateDependencySourcePolicy(input).ok, false, source);
  }
  for (const ending of ["\n", "\r\n"]) {
    const safe = descriptiveMetadataInput(
      "    deprecated: |-\n      Ordinary notice.\n",
    );
    safe.lockfileText = safe.lockfileText.replaceAll("\n", ending);
    assert.deepEqual(validateDependencySourcePolicy(safe).issues, []);
    const unsafe = {
      ...safe,
      lockfileText: safe.lockfileText.replace(
        "sha512-fixture",
        "sha512-fixture, tarball: https://attacker.invalid/runtime.tgz",
      ),
    };
    assert.equal(validateDependencySourcePolicy(unsafe).ok, false);
  }
});

test("description metadata rejects plain YAML nonstrings with comments and trailing spaces", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const scalar of [
    "true",
    "false",
    "null",
    "~",
    "123",
    "1_000",
    "-2",
    "0xdead_beef",
    ".nan",
    ".inf",
  ]) {
    for (const suffix of [" ", "  ", " # note", "   # note"]) {
      assert.equal(
        validateDependencySourcePolicy(
          descriptiveMetadataInput(`    deprecated: ${scalar}${suffix}\n`),
        ).ok,
        false,
        `${scalar}${suffix}`,
      );
    }
  }
  for (const scalar of [
    "'true'",
    "'123'",
    "'null'",
    "'true # note'",
    "'123 '",
  ]) {
    assert.deepEqual(
      validateDependencySourcePolicy(
        descriptiveMetadataInput(`    deprecated: ${scalar}\n`),
      ).issues,
      [],
      scalar,
    );
  }
});

test("description metadata classifies values after YAML leading whitespace", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  const invalid = [
    "true",
    "false",
    "123",
    "null",
    "~",
    "[harmless]",
    "{notice:harmless}",
    "!!str harmless",
    "&notice harmless",
    '"ordinary"',
  ];
  for (const spaces of [1, 2, 3]) {
    for (const value of invalid) {
      const input = descriptiveMetadataInput(
        `    deprecated: ${" ".repeat(spaces)}${value}\n`,
      );
      assert.equal(
        validateDependencySourcePolicy(input).ok,
        false,
        JSON.stringify({ spaces, value }),
      );
    }
    for (const value of [
      "'true'",
      "'123'",
      "'null'",
      "'safe # text'",
      "ordinary description",
    ]) {
      const input = descriptiveMetadataInput(
        `    deprecated: ${" ".repeat(spaces)}${value}\n`,
      );
      assert.deepEqual(
        validateDependencySourcePolicy(input).issues,
        [],
        JSON.stringify({ spaces, value }),
      );
    }
  }
});

// Pinned-reader fidelity: the 44 real vectors from the original technical
// inventory (policy-prelude-pinned-implicit-resolver-inventory.json,
// SHA256 020666126026e2fb898a17232f71043e106ef556a1dee67420bf023fb328db86).
const PINNED_READER_ORACLE = [
  ["", true],
  ["~", true],
  ["null", true],
  ["Null", true],
  ["NULL", true],
  ["true", true],
  ["True", true],
  ["TRUE", true],
  ["false", true],
  ["False", true],
  ["FALSE", true],
  ["0", true],
  ["00", true],
  ["+12", true],
  ["-12", true],
  ["1_000", true],
  ["0b101", true],
  ["0o77", true],
  ["0xA0", true],
  ["+0xA0", true],
  ["-0o77", true],
  ["1.5", true],
  [".5", true],
  ["1.", true],
  ["1e3", true],
  ["1E-3", true],
  ["+1.2e+4", true],
  [".inf", true],
  ["-.Inf", true],
  [".NAN", true],
  ["2026-11-21", true],
  ["2026-1-2T3:04:05Z", true],
  ["2026-11-21 14:00:00", true],
  ["2026-11-21t14:00:00.123+08:30", true],
  ["2026-11-21T14:00:00-8", true],
  ["<<", false],
  ["yes", false],
  ["no", false],
  ["on", false],
  ["off", false],
  ["1.2.3", false],
  ["null notice", false],
  ["2026-11-21 notice", false],
  ["ordinary description", false],
];

test("description metadata classifies the pinned reader oracle exactly", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const [value, nonString] of PINNED_READER_ORACLE) {
    const metadata =
      value === "" ? "    deprecated:\n" : `    deprecated: ${value}\n`;
    const input = descriptiveMetadataInput(metadata);
    const before = input.lockfileText;
    const result = validateDependencySourcePolicy(input);
    if (nonString) assert.equal(result.ok, false, value);
    else assert.deepEqual(result.issues, [], value);
    assert.equal(input.lockfileText, before);
  }
});

const EXTRA_NON_STRING_EDGES = [
  "0b1_0",
  "0x_1",
  "0b_1",
  "1__2",
  "01",
  "-0",
  "+0",
  "+.INF",
  "1_000.5",
  "0123.5",
  "1_.5",
  ".5e2",
  "1.e3",
  "2026-13-45",
  "2026-11-21 14:00:00.123",
  "2026-11-21T14:00:00",
  "2026-11-21T14:00:00.123Z",
];

const EXTRA_STRING_EDGES = [
  "nUll",
  "nullx",
  "TrueX",
  "tRue",
  "0b",
  "0x",
  "0o",
  "0_",
  "1_000_",
  "12_",
  "1.5_",
  "190:20:30.15",
  "1e3.5",
  "--1",
  "2026-11-21z",
  "2026-11-21T14:00:00z",
  "2026-11-21 14:00",
  "2026-11-21T14:00:00+8:30:00",
  "2026-1-21",
  "-abc",
];

test("description metadata covers finite family edges beyond the oracle", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const value of EXTRA_NON_STRING_EDGES) {
    assert.equal(
      validateDependencySourcePolicy(
        descriptiveMetadataInput(`    deprecated: ${value}\n`),
      ).ok,
      false,
      value,
    );
  }
  for (const value of EXTRA_STRING_EDGES) {
    assert.deepEqual(
      validateDependencySourcePolicy(
        descriptiveMetadataInput(`    deprecated: ${value}\n`),
      ).issues,
      [],
      value,
    );
  }
});

test("description metadata admits explicit string forms of non-string scalars", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const value of ["true", "2026-11-21", "1_000", "~", "null", "<<"]) {
    assert.deepEqual(
      validateDependencySourcePolicy(
        descriptiveMetadataInput(`    deprecated: '${value}'\n`),
      ).issues,
      [],
      `quoted ${value}`,
    );
    assert.deepEqual(
      validateDependencySourcePolicy(
        descriptiveMetadataInput(`    deprecated: |-\n      ${value}\n`),
      ).issues,
      [],
      `block ${value}`,
    );
  }
});

test("description metadata rejects Unicode line breaks inside plain scalars", async () => {
  const { validateDependencySourcePolicy } =
    await import("./supply-chain-source-policy.mjs");
  for (const value of [
    "1.5 ",
    " 12",
    "~\u0085",
    "2026-11-21 ",
    "1e3 ",
    "1.5  ",
    "notice text",
  ]) {
    const input = descriptiveMetadataInput(`    deprecated: ${value}\n`);
    const before = input.lockfileText;
    assert.equal(
      validateDependencySourcePolicy(input).ok,
      false,
      JSON.stringify(value),
    );
    assert.equal(input.lockfileText, before);
  }
});
