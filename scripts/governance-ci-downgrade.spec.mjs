import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import * as ciDowngrade from "./governance-ci-downgrade.mjs";
import {
  compareGitTrees,
  detectPolicyChanges,
  detectTestChanges,
  detectWorkflowChanges,
} from "./governance-ci-downgrade.mjs";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const scriptPath = fileURLToPath(
  new URL("./governance-ci-downgrade.mjs", import.meta.url),
);

test("detects deleted test files and newly added skip/only/skipIf modifiers while ignoring strings and comments", () => {
  for (const path of [
    "apps/api/src/a.spec.ts",
    "scripts/foo.spec.mjs",
    "infra/temporal-platform/server/a_test.go",
    "scripts/agent-team/test_a.py",
    "packages/db/test/rls.mjs",
  ]) {
    assert.deepEqual(detectTestChanges(path, "test('ok', () => {})", null), [
      "test file deleted",
    ]);
  }
  assert.deepEqual(detectTestChanges("apps/api/src/service.ts", "x", null), []);

  for (const snippet of [
    "describe.skip('suite', () => {})",
    "it.only('focused', () => {})",
    "test.skipIf(true)('cond', () => {})",
    "skipIf(process.env.CI)('cond', () => {})",
    "xit('disabled', () => {})",
    "fdescribe('focused', () => {})",
    "test.fixme('later', () => {})",
  ]) {
    assert.ok(
      detectTestChanges("apps/api/src/a.spec.ts", "test('a', () => {})", snippet)
        .length > 0,
      snippet,
    );
  }

  // Existing skip count preserved while adding a normal test must pass.
  assert.deepEqual(
    detectTestChanges(
      "apps/api/src/a.spec.ts",
      "test.skip('legacy', () => {});\n",
      "test.skip('legacy', () => {});\ntest('new', () => {});\n",
    ),
    [],
  );

  // Comments and string literals mentioning describe.skip / it.only must not false-positive.
  assert.deepEqual(
    detectTestChanges(
      "scripts/governance-ci-downgrade.spec.mjs",
      "",
      "// do not use describe.skip() or it.only()\nconst sample = \"describe.skip('x')\";\nconst tmpl = `test.only('y')`;\n",
    ),
    [],
  );
});

test("detects required-contexts.json reductions and condition relaxations while allowing !cancelled() -> always() upgrade", () => {
  const basePolicy = {
    required_contexts: ["renderer visual scope", "build · typecheck · test"],
    context_implementations: [
      {
        name: "renderer visual scope",
        workflow: ".github/workflows/ci.yml",
        event: "pull_request",
      },
      {
        name: "build · typecheck · test",
        workflow: ".github/workflows/ci.yml",
        event: "pull_request",
        allowed_job_if: "${{ !cancelled() }}",
        allowed_internal_needs: ["build-test-core", "db-tests-service"],
      },
    ],
    codeowner_requirements: {
      owner: "@mlhjyx",
      terminal_patterns: ["/.github/", "/scripts/governance-*.mjs"],
    },
    external_ruleset_requirements: {
      dismiss_stale_reviews: true,
      require_conversation_resolution: true,
      allow_force_push: false,
      allow_deletion: false,
      required_approving_reviews: 0,
      require_code_owner_review: false,
    },
  };

  // Strengthening build-test from !cancelled() to always() and adding needs is allowed.
  const strengthened = structuredClone(basePolicy);
  strengthened.context_implementations[1].allowed_job_if = "${{ always() }}";
  strengthened.context_implementations[1].allowed_internal_needs.push(
    "db-tests-isolated",
  );
  assert.deepEqual(detectPolicyChanges(basePolicy, strengthened), []);

  // Weakening always() back to !cancelled() or false is rejected.
  const weakenedFromAlways = structuredClone(strengthened);
  weakenedFromAlways.context_implementations[1].allowed_job_if =
    "${{ !cancelled() }}";
  assert.ok(detectPolicyChanges(strengthened, weakenedFromAlways).length > 0);

  // Removing a required context, internal need, or CODEOWNERS pattern is rejected.
  assert.ok(
    detectPolicyChanges(basePolicy, {
      ...basePolicy,
      required_contexts: ["renderer visual scope"],
    }).some((item) => item.includes("required context removed")),
  );
  const droppedNeed = structuredClone(basePolicy);
  droppedNeed.context_implementations[1].allowed_internal_needs = [
    "build-test-core",
  ];
  assert.ok(
    detectPolicyChanges(basePolicy, droppedNeed).some((item) =>
      item.includes("removed internal need"),
    ),
  );
  const droppedCodeowner = structuredClone(basePolicy);
  droppedCodeowner.codeowner_requirements.terminal_patterns = ["/.github/"];
  assert.ok(
    detectPolicyChanges(basePolicy, droppedCodeowner).some((item) =>
      item.includes("CODEOWNERS terminal pattern removed"),
    ),
  );
});

test("detects workflow continue-on-error and aggregator weakening", () => {
  const baseWorkflow = [
    "name: CI",
    "jobs:",
    "  renderer-visual-scope:",
    "    name: renderer visual scope",
    "    steps:",
    "      - name: Scope",
    "        run: echo ok",
    "  build-test:",
    "    name: build · typecheck · test",
    "    needs:",
    "      - renderer-visual-scope",
    "      - db-tests-service",
    "    if: ${{ always() }}",
    "    steps:",
    "      - name: Fail closed when workflow run was cancelled",
    "        if: ${{ cancelled() }}",
    "        run: exit 1",
    "      - name: Fail closed when any parallel build or test lane did not succeed",
    "        run: |",
    '          if [[ "${{ needs.db-tests-service.result }}" != "success" ]]; then',
    "            exit 1",
    "          fi",
  ].join("\n");

  assert.deepEqual(detectWorkflowChanges(baseWorkflow, baseWorkflow), []);

  for (const [label, mutated] of [
    ["workflow deleted", null],
    [
      "job continue-on-error",
      baseWorkflow.replace(
        "    if: ${{ always() }}",
        "    if: ${{ always() }}\n    continue-on-error: true",
      ),
    ],
    [
      "step continue-on-error",
      baseWorkflow.replace(
        "      - name: Scope",
        "      - name: Scope\n        continue-on-error: true",
      ),
    ],
    [
      "aggregator if weakened",
      baseWorkflow.replace("if: ${{ always() }}", "if: ${{ !cancelled() }}"),
    ],
    [
      "aggregator need removed",
      baseWorkflow.replace("      - db-tests-service\n", ""),
    ],
    [
      "aggregator step removed",
      baseWorkflow.replace(
        "      - name: Fail closed when any parallel build or test lane did not succeed",
        "      - name: Renamed away",
      ),
    ],
    [
      "aggregator result check removed",
      baseWorkflow.replace("needs.db-tests-service.result", "EMPTY"),
    ],
    [
      "aggregator cancelled() guard weakened",
      baseWorkflow.replace("        if: ${{ cancelled() }}\n", ""),
    ],
  ]) {
    assert.ok(
      detectWorkflowChanges(baseWorkflow, mutated).length > 0,
      `expected finding for ${label}`,
    );
  }
});

test("runs standalone from a clean temporary directory outside the repository against Git trees", async () => {
  const sandbox = await mkdtemp(join(tmpdir(), "ci-downgrade-standalone-"));
  const repo = join(sandbox, "repo");
  const isolatedBin = join(sandbox, "runner-temp");
  try {
    await mkdir(repo, { recursive: true });
    await mkdir(isolatedBin, { recursive: true });
    const detectorCopy = join(isolatedBin, "governance-ci-downgrade.mjs");
    await copyFile(scriptPath, detectorCopy);

    const gitEnv = {
      ...createSafeGitEnvironment(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: repo, encoding: "utf8", env: gitEnv }).trim();
    const writeRepoFile = async (relPath, content) => {
      await mkdir(join(repo, dirname(relPath)), { recursive: true });
      await writeFile(join(repo, relPath), content, "utf8");
    };

    git("init", "-q");
    git("config", "user.email", "gate@example.test");
    git("config", "user.name", "gate");
    await writeRepoFile("apps/api/src/sample.spec.ts", "test('passes', () => {});\n");
    await writeRepoFile(
      ".github/workflows/ci.yml",
      "jobs:\n  build-test:\n    if: ${{ always() }}\n    needs: [db-tests-service]\n    steps:\n      - name: Guard\n        run: |\n          [[ \"$CANCELLED\" == false ]]\n          if [[ \"${{ needs.db-tests-service.result }}\" != \"success\" ]]; then exit 1; fi\n",
    );
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");

    // Clean addition of a new test passes.
    await writeRepoFile("apps/api/src/added.spec.ts", "test('added', () => {});\n");
    git("add", "-A");
    git("commit", "-qm", "clean-head");
    const cleanHead = git("rev-parse", "HEAD");

    assert.deepEqual(compareGitTrees(baseSha, cleanHead, { repoRoot: repo }), []);
    execFileSync(
      process.execPath,
      [detectorCopy, baseSha, cleanHead, "--repo", repo],
      { cwd: isolatedBin, env: gitEnv },
    );

    // Adding test.skip fails in enforced mode and exits 0 in --report-only mode.
    await writeRepoFile(
      "apps/api/src/sample.spec.ts",
      "test.skip('passes', () => {});\n",
    );
    git("add", "-A");
    git("commit", "-qm", "downgrade-head");
    const downgradeHead = git("rev-parse", "HEAD");

    assert.throws(() =>
      execFileSync(
        process.execPath,
        [detectorCopy, baseSha, downgradeHead, "--repo", repo],
        { cwd: isolatedBin, env: gitEnv, stdio: "pipe" },
      ),
    );
    const reportOutput = execFileSync(
      process.execPath,
      [detectorCopy, baseSha, downgradeHead, "--repo", repo, "--report-only"],
      { cwd: isolatedBin, env: gitEnv, encoding: "utf8" },
    );
    assert.match(reportOutput, /findings=1.*\(report-only\)/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("blocks env-wired aggregator tampering and guard launch tampering while reporting assertion count decreases without blocking", async () => {
  const hardenedCi = [
    "name: CI",
    "jobs:",
    "  renderer-visual-scope:",
    "    name: renderer visual scope",
    "    steps:",
    "      - name: Validate scope outputs",
    '        run: jq -e \'all(.run_code, .run_visual, .run_oci, .run_db_tests, .run_temporal_go; . == "true" or . == "false")\' <<< "$SCOPE_OUTPUTS"',
    "  build-test:",
    "    name: build · typecheck · test",
    "    needs:",
    "      - renderer-visual-scope",
    "      - db-tests-service",
    "      - db-tests-isolated",
    "    if: ${{ always() }}",
    "    steps:",
    "      - name: Fail closed when renderer scope evaluation did not succeed",
    "        if: ${{ always() }}",
    "        env:",
    "          SCOPE_RESULT: ${{ needs.renderer-visual-scope.result }}",
    "        run: |",
    '          if [[ "$SCOPE_RESULT" != "success" ]]; then exit 1; fi',
    "      - name: Fail closed when workflow run was cancelled",
    "        if: ${{ cancelled() }}",
    "        run: exit 1",
    "      - name: Fail closed when any parallel build or test lane did not succeed",
    "        if: ${{ !cancelled() && !failure() }}",
    "        env:",
    "          DB_SCOPE: ${{ needs.renderer-visual-scope.outputs.run_db_tests }}",
    "          SERVICE: ${{ needs.db-tests-service.result }}",
    "          ISOLATED: ${{ needs.db-tests-isolated.result }}",
    "        run: |",
    '          for pair in "db-tests-service:$SERVICE" "db-tests-isolated:$ISOLATED"; do',
    '            db="${pair#*:}"',
    '            if [[ "$db" != "success" && !( "$db" == "skipped" && "$DB_SCOPE" == "false" ) ]]; then',
    "              exit 1",
    "            fi",
    "          done",
    "      - name: Verify same-head run history and matrix receipts",
    "        if: ${{ !cancelled() && !failure() }}",
    "        env:",
    "          BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}",
    "        run: |",
    "          node history.mjs",
  ].join("\n");

  assert.deepEqual(detectWorkflowChanges(hardenedCi, hardenedCi, ".github/workflows/ci.yml"), []);

  for (const [label, mutated] of [
    [
      "env-wired need result replaced with constant",
      hardenedCi.replace(
        "SERVICE: ${{ needs.db-tests-service.result }}",
        'SERVICE: "success"',
      ),
    ],
    [
      "env-wired variable dropped from shell predicate",
      hardenedCi.replace('"db-tests-service:$SERVICE" ', ""),
    ],
    [
      "DB_SCOPE predicate relaxed to allow unconditional skipped",
      hardenedCi.replace('&& "$DB_SCOPE" == "false"', ""),
    ],
    [
      "history guard launch step altered",
      hardenedCi.replace("node history.mjs", "echo skipped-history"),
    ],
    [
      "Validate scope outputs weakened",
      hardenedCi.replace("Validate scope outputs", "Skipped validation"),
    ],
  ]) {
    assert.ok(
      detectWorkflowChanges(hardenedCi, mutated, ".github/workflows/ci.yml").length > 0,
      `expected blocking finding for ${label}`,
    );
  }

  const baseGov = [
    "name: Governance",
    "jobs:",
    "  governance:",
    "    steps:",
    "      - name: Compare candidate gates with the event base",
    "        if: github.event_name == 'pull_request' || github.event_name == 'push'",
    "        env:",
    "          BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}",
    "          HEAD_SHA: ${{ github.sha }}",
    "        run: |",
    '          git show "$BASE_SHA:scripts/governance-ci-downgrade.mjs" > "$RUNNER_TEMP/governance-ci-downgrade.mjs"',
    '          node "$RUNNER_TEMP/governance-ci-downgrade.mjs" "$BASE_SHA" "$HEAD_SHA"',
    "      - name: Install dependencies",
    "        run: pnpm install --frozen-lockfile",
  ].join("\n");

  assert.deepEqual(detectWorkflowChanges(baseGov, baseGov, ".github/workflows/governance.yml"), []);
  for (const [label, mutated] of [
    [
      "bootstrap forced to --report-only",
      baseGov.replace(
        'node "$RUNNER_TEMP/governance-ci-downgrade.mjs" "$BASE_SHA" "$HEAD_SHA"',
        'node "$RUNNER_TEMP/governance-ci-downgrade.mjs" "$BASE_SHA" "$HEAD_SHA" --report-only',
      ),
    ],
    [
      "BASE_SHA env swapped to HEAD_SHA",
      baseGov.replace(
        "BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}",
        "BASE_SHA: ${{ github.sha }}",
      ),
    ],
    [
      "guard moved after pnpm install",
      [
        "name: Governance",
        "jobs:",
        "  governance:",
        "    steps:",
        "      - name: Install dependencies",
        "        run: pnpm install --frozen-lockfile",
        "      - name: Compare candidate gates with the event base",
        "        if: github.event_name == 'pull_request' || github.event_name == 'push'",
        "        env:",
        "          BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}",
        "          HEAD_SHA: ${{ github.sha }}",
        "        run: |",
        '          git show "$BASE_SHA:scripts/governance-ci-downgrade.mjs" > "$RUNNER_TEMP/governance-ci-downgrade.mjs"',
        '          node "$RUNNER_TEMP/governance-ci-downgrade.mjs" "$BASE_SHA" "$HEAD_SHA"',
      ].join("\n"),
    ],
  ]) {
    assert.ok(
      detectWorkflowChanges(baseGov, mutated, ".github/workflows/governance.yml").length > 0,
      `expected blocking finding for ${label}`,
    );
  }

  // Net assertion count decrease in a test file must be reported as an advisory (non-blocking).
  assert.equal(typeof ciDowngrade.detectTestAdvisories, "function");
  const beforeSpec = [
    "test('a', () => {",
    "  expect(1).toBe(1);",
    "  assert.equal(2, 2);",
    "  assert.ok(true);",
    "});",
  ].join("\n");
  const reducedSpec = "test('a', () => {\n  expect(1).toBe(1);\n});\n";
  assert.deepEqual(detectTestChanges("apps/api/src/a.spec.ts", beforeSpec, reducedSpec), []);
  const advisories = ciDowngrade.detectTestAdvisories(
    "apps/api/src/a.spec.ts",
    beforeSpec,
    reducedSpec,
  );
  assert.equal(advisories.length, 1);
  assert.match(advisories[0], /assertion count decreased \(3 -> 1\)/);

  // CLI exits 0 on advisory-only test assertion reduction while writing advisory to stdout and summary.
  const sandbox = await mkdtemp(join(tmpdir(), "ci-downgrade-advisory-"));
  try {
    const gitEnv = {
      ...createSafeGitEnvironment(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: sandbox, encoding: "utf8", env: gitEnv }).trim();
    git("init", "-q");
    git("config", "user.email", "gate@example.test");
    git("config", "user.name", "gate");
    await mkdir(join(sandbox, "apps/api/src"), { recursive: true });
    await writeFile(join(sandbox, "apps/api/src/a.spec.ts"), beforeSpec, "utf8");
    git("add", "-A");
    git("commit", "-qm", "base");
    const bSha = git("rev-parse", "HEAD");
    await writeFile(join(sandbox, "apps/api/src/a.spec.ts"), reducedSpec, "utf8");
    git("add", "-A");
    git("commit", "-qm", "head");
    const hSha = git("rev-parse", "HEAD");
    const summaryPath = join(sandbox, "summary.md");
    const out = execFileSync(
      process.execPath,
      [scriptPath, bSha, hSha, "--repo", sandbox],
      {
        cwd: sandbox,
        env: { ...gitEnv, GITHUB_STEP_SUMMARY: summaryPath },
        encoding: "utf8",
      },
    );
    assert.match(out, /findings=0, advisories=1/);
    assert.match(out, /assertion count decreased \(3 -> 1\)/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("blocks scanner step insertion, trigger/permission/timeout/matrix.exclude relaxations, deleted-guard re-bootstrap, while reporting gate script edits without blocking", async () => {
  const baseSecurity = [
    "name: Security",
    "on:",
    "  pull_request:",
    "  push:",
    "    branches: [main]",
    "concurrency:",
    "  group: security-${{ github.event_name }}-${{ github.event_name == 'push' && github.sha || github.ref }}",
    "  cancel-in-progress: ${{ github.event_name == 'pull_request' }}",
    "permissions:",
    "  contents: read",
    "  pull-requests: read",
    "jobs:",
    "  secret-scan:",
    "    name: gitleaks 密钥扫描",
    "    runs-on: ubuntu-latest",
    "    timeout-minutes: 20",
    "    steps:",
    "      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7",
    "        with:",
    "          fetch-depth: 0",
    "          persist-credentials: false",
    "      - name: Prepare trusted scanner policy",
    "        run: git show \"$PR_BASE_SHA:.gitleaks.toml\" > \"$TRUSTED_CONFIG\"",
    "      - name: Gitleaks",
    "        uses: gitleaks/gitleaks-action@e0c47f4f8be36e29cdc102c57e68cb5cbf0e8d1e # v3",
    "        env:",
    "          GITLEAKS_ENABLE_COMMENTS: \"false\"",
    "          GITLEAKS_CONFIG: ${{ runner.temp }}/trusted-gitleaks.toml",
  ].join("\n");

  assert.deepEqual(
    detectWorkflowChanges(baseSecurity, baseSecurity, ".github/workflows/security.yml"),
    [],
  );

  for (const [label, mutated] of [
    [
      "step inserted between Prepare trusted scanner policy and Gitleaks",
      baseSecurity.replace(
        "      - name: Gitleaks",
        "      - name: Tamper policy\n        run: echo '' > \"$RUNNER_TEMP/trusted-gitleaks.toml\"\n      - name: Gitleaks",
      ),
    ],
    [
      "top-level on.pull_request paths filter added",
      baseSecurity.replace(
        "  pull_request:",
        "  pull_request:\n    paths:\n      - 'apps/**'",
      ),
    ],
    [
      "top-level push trigger removed",
      baseSecurity.replace("  push:\n    branches: [main]\n", ""),
    ],
    [
      "concurrency sha isolation dropped",
      baseSecurity.replace(
        "github.event_name == 'push' && github.sha || github.ref",
        "github.ref",
      ),
    ],
    [
      "permission widened to pull-requests: write",
      baseSecurity.replace("  pull-requests: read", "  pull-requests: write"),
    ],
    [
      "top-level permissions block removed",
      baseSecurity.replace("permissions:\n  contents: read\n  pull-requests: read\n", ""),
    ],
    [
      "timeout-minutes inflated",
      baseSecurity.replace("    timeout-minutes: 20", "    timeout-minutes: 999"),
    ],
    [
      "timeout-minutes removed",
      baseSecurity.replace("    timeout-minutes: 20\n", ""),
    ],
  ]) {
    assert.ok(
      detectWorkflowChanges(baseSecurity, mutated, ".github/workflows/security.yml").length > 0,
      `expected blocking finding for ${label}`,
    );
  }

  const baseMatrixCi = [
    "name: CI",
    "on:",
    "  pull_request:",
    "    types: [opened, synchronize, reopened, labeled, unlabeled]",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  db-tests-service:",
    "    name: db tests · service",
    "    if: ${{ !cancelled() && needs.renderer-visual-scope.outputs.run_db_tests != 'false' }}",
    "    steps:",
    "      - name: DB",
    "        run: echo db",
    "  build-test-unit:",
    "    name: unit tests · ${{ matrix.shard }}/4",
    "    timeout-minutes: 30",
    "    strategy:",
    "      fail-fast: false",
    "      matrix:",
    "        shard: [1, 2, 3, 4]",
    "    steps:",
    "      - name: Test",
    "        run: echo ok",
    "  build-test:",
    "    name: build · typecheck · test",
    "    if: ${{ always() }}",
    "    timeout-minutes: 10",
    "    needs: [build-test-unit, db-tests-service]",
    "    steps:",
    "      - name: Guard",
    "        if: ${{ cancelled() }}",
    "        run: exit 1",
  ].join("\n");

  assert.deepEqual(detectWorkflowChanges(baseMatrixCi, baseMatrixCi, ".github/workflows/ci.yml"), []);
  assert.deepEqual(
    detectWorkflowChanges(
      baseMatrixCi.replace("run_db_tests != 'false'", "run_db_tests == 'true'"),
      baseMatrixCi,
      ".github/workflows/ci.yml",
    ),
    [],
  );
  for (const [label, mutated] of [
    [
      "db-tests-service condition weakened from != 'false' back to == 'true'",
      baseMatrixCi.replace("run_db_tests != 'false'", "run_db_tests == 'true'"),
    ],
    [
      "matrix.exclude added",
      baseMatrixCi.replace(
        "        shard: [1, 2, 3, 4]",
        "        shard: [1, 2, 3, 4]\n        exclude:\n          - shard: 4",
      ),
    ],
    [
      "matrix shard dropped",
      baseMatrixCi.replace("shard: [1, 2, 3, 4]", "shard: [1, 2, 3]"),
    ],
    [
      "fail-fast weakened",
      baseMatrixCi.replace("fail-fast: false", "fail-fast: true"),
    ],
    [
      "pull_request event type dropped",
      baseMatrixCi.replace(", labeled", ""),
    ],
    [
      "job-level packages: write added on PR job",
      baseMatrixCi.replace(
        "    timeout-minutes: 30",
        "    timeout-minutes: 30\n    permissions:\n      packages: write",
      ),
    ],
  ]) {
    assert.ok(
      detectWorkflowChanges(baseMatrixCi, mutated, ".github/workflows/ci.yml").length > 0,
      `expected blocking finding for ${label}`,
    );
  }

  // Gate/guard script modification reports prominent review-required advisory without blocking; deletion blocks.
  const sandbox = await mkdtemp(join(tmpdir(), "ci-downgrade-guard-lifecycle-"));
  try {
    const gitEnv = {
      ...createSafeGitEnvironment(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: sandbox, encoding: "utf8", env: gitEnv }).trim();
    git("init", "-q");
    git("config", "user.email", "gate@example.test");
    git("config", "user.name", "gate");
    await mkdir(join(sandbox, "scripts"), { recursive: true });
    await writeFile(join(sandbox, "seed.txt"), "v1\n", "utf8");
    git("add", "-A");
    git("commit", "-qm", "c0-before-detector");
    const shaBeforeDetector = git("rev-parse", "HEAD");

    // Extract actual governance.yml bootstrap step linearly (no multiline backtracking regex) and verify 3 lifecycle states!
    const govWorkflow = await import("node:fs/promises").then((fs) =>
      fs.readFile(new URL("../.github/workflows/governance.yml", import.meta.url), "utf8"),
    );
    const govLines = govWorkflow.split(/\r?\n/);
    const stepIdx = govLines.findIndex(
      (l) => l === "      - name: Compare candidate gates with the event base",
    );
    assert.notEqual(stepIdx, -1, "governance.yml bootstrap step must exist");
    const runIdx = govLines.findIndex(
      (l, idx) => idx > stepIdx && l === "        run: |",
    );
    assert.notEqual(runIdx, -1, "governance.yml bootstrap run block must exist");
    const bootstrapBody = [];
    for (let i = runIdx + 1; i < govLines.length; i += 1) {
      const line = govLines[i];
      if (line.trim() !== "" && !line.startsWith("          ")) break;
      bootstrapBody.push(line.startsWith("          ") ? line.slice(10) : line);
    }
    assert.ok(bootstrapBody.length > 0);
    const bootstrapScript = bootstrapBody.join("\n");

    // c1: introduce detector + governance-ci-contracts.mjs
    await copyFile(scriptPath, join(sandbox, "scripts/governance-ci-downgrade.mjs"));
    await writeFile(join(sandbox, "scripts/governance-ci-contracts.mjs"), "export const v = 1;\n");
    git("add", "-A");
    git("commit", "-qm", "c1-introduce-detector");
    const shaIntroduced = git("rev-parse", "HEAD");

    // State 1: first introduction (not in base, no prior history) -> report-only bootstrap succeeds.
    const runnerTemp1 = join(sandbox, "rt1");
    const sum1 = join(sandbox, "sum1.md");
    await mkdir(runnerTemp1, { recursive: true });
    execFileSync("bash", ["-euo", "pipefail", "-c", bootstrapScript], {
      cwd: sandbox,
      env: {
        ...gitEnv,
        BASE_SHA: shaBeforeDetector,
        HEAD_SHA: shaIntroduced,
        GITHUB_WORKSPACE: sandbox,
        RUNNER_TEMP: runnerTemp1,
        GITHUB_STEP_SUMMARY: sum1,
      },
      stdio: "pipe",
    });

    // c2: modify gate script governance-ci-contracts.mjs -> non-blocking prominent advisory (exit 0).
    await writeFile(join(sandbox, "scripts/governance-ci-contracts.mjs"), "export const v = 2;\n");
    git("add", "-A");
    git("commit", "-qm", "c2-modify-gate-script");
    const shaModifiedGate = git("rev-parse", "HEAD");

    const sum2 = join(sandbox, "sum2.md");
    const modOut = execFileSync(
      process.execPath,
      [scriptPath, shaIntroduced, shaModifiedGate, "--repo", sandbox],
      {
        cwd: sandbox,
        env: { ...gitEnv, GITHUB_STEP_SUMMARY: sum2 },
        encoding: "utf8",
      },
    );
    assert.match(modOut, /findings=0, advisories=1/);
    assert.match(modOut, /INDEPENDENT_REVIEW_REQUIRED/);

    // c3: delete detector in a commit -> enforced detector from shaModifiedGate blocks (exit 1),
    // AND if hypothetically merged, a subsequent PR against c3 fails `test -z "$history"` instead of re-entering bootstrap!
    await rm(join(sandbox, "scripts/governance-ci-downgrade.mjs"));
    git("add", "-A");
    git("commit", "-qm", "c3-delete-detector");
    const shaDeletedDetector = git("rev-parse", "HEAD");

    assert.throws(() =>
      execFileSync(
        process.execPath,
        [scriptPath, shaModifiedGate, shaDeletedDetector, "--repo", sandbox],
        { cwd: sandbox, env: gitEnv, stdio: "pipe" },
      ),
    );

    await writeFile(join(sandbox, "seed.txt"), "v2\n", "utf8");
    git("add", "-A");
    git("commit", "-qm", "c4-after-deleted-detector");
    const shaAfterDeleted = git("rev-parse", "HEAD");
    const runnerTemp3 = join(sandbox, "rt3");
    await mkdir(runnerTemp3, { recursive: true });
    assert.throws(() =>
      execFileSync("bash", ["-euo", "pipefail", "-c", bootstrapScript], {
        cwd: sandbox,
        env: {
          ...gitEnv,
          BASE_SHA: shaDeletedDetector,
          HEAD_SHA: shaAfterDeleted,
          GITHUB_WORKSPACE: sandbox,
          RUNNER_TEMP: runnerTemp3,
          GITHUB_STEP_SUMMARY: join(sandbox, "sum3.md"),
        },
        stdio: "pipe",
      }),
    );
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});

test("blocks shell interpreter tampering on aggregator/protected steps and blocks deleting explicit on.pull_request.types on real workflows", async () => {
  const fs = await import("node:fs/promises");
  const [realCi, realGov] = await Promise.all([
    fs.readFile(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8"),
    fs.readFile(new URL("../.github/workflows/governance.yml", import.meta.url), "utf8"),
  ]);

  assert.deepEqual(detectWorkflowChanges(realCi, realCi, ".github/workflows/ci.yml"), []);
  assert.deepEqual(
    detectWorkflowChanges(realGov, realGov, ".github/workflows/governance.yml"),
    [],
  );

  // 1) M3: Changing `shell: bash` -> `shell: sh` or removing `shell: bash` on build-test aggregator decision step must block!
  const aggStepTarget =
    "      - name: Fail closed when any parallel build or test lane did not succeed\n        if: ${{ !cancelled() && !failure() }}\n        shell: bash\n";
  assert.ok(realCi.includes(aggStepTarget), "expected build-test decision step header");
  for (const [label, replacement] of [
    [
      "aggregator shell changed from bash to sh",
      aggStepTarget.replace("shell: bash", "shell: sh"),
    ],
    [
      "aggregator explicit shell removed",
      aggStepTarget.replace("        shell: bash\n", ""),
    ],
  ]) {
    const findings = detectWorkflowChanges(
      realCi,
      realCi.replace(aggStepTarget, replacement),
      ".github/workflows/ci.yml",
    );
    assert.ok(
      findings.some((f) => /shell/i.test(f)),
      `expected shell finding for ${label}, got: ${JSON.stringify(findings)}`,
    );
  }

  // 2) M3: Changing `shell` on leaf `Fail closed ...` step or `governance.yml` guard launch step (explicit or via job defaults.run.shell) must block!
  const leafGuardTarget =
    "  build-test-oci:\n    name: OCI runtime image · smokes\n    needs: renderer-visual-scope\n    if: ${{ !cancelled() }}\n    runs-on: ubuntu-latest\n    timeout-minutes: 60\n    permissions:\n      contents: read\n      packages: read\n    steps:\n\n      - name: Fail closed when renderer scope evaluation did not succeed\n        shell: bash\n";
  assert.ok(realCi.includes(leafGuardTarget));
  assert.ok(
    detectWorkflowChanges(
      realCi,
      realCi.replace(leafGuardTarget, leafGuardTarget.replace("shell: bash", "shell: sh")),
      ".github/workflows/ci.yml",
    ).some((f) => /shell/i.test(f)),
  );

  const govLaunchTarget =
    "      - name: Compare candidate gates with the event base\n        if: github.event_name == 'pull_request' || github.event_name == 'push'\n";
  assert.ok(realGov.includes(govLaunchTarget));
  assert.ok(
    detectWorkflowChanges(
      realGov,
      realGov.replace(govLaunchTarget, `${govLaunchTarget}        shell: python\n`),
      ".github/workflows/governance.yml",
    ).length > 0,
  );
  assert.ok(
    detectWorkflowChanges(
      realGov,
      realGov.replace(
        "  governance:\n    name: governance · traceability · release\n",
        "  governance:\n    name: governance · traceability · release\n    defaults:\n      run:\n        shell: sh\n",
      ),
      ".github/workflows/governance.yml",
    ).length > 0,
  );

  // 3) Cross-repo 4: Deleting `types: [...]` under `on.pull_request:` on real `ci.yml` drops labeled/unlabeled and must block!
  const prTypesLine =
    "  pull_request:\n    types: [opened, synchronize, reopened, labeled, unlabeled]\n";
  assert.ok(realCi.includes(prTypesLine));
  const droppedExplicitTypes = detectWorkflowChanges(
    realCi,
    realCi.replace(prTypesLine, "  pull_request:\n"),
    ".github/workflows/ci.yml",
  );
  for (const lostType of ["labeled", "unlabeled"]) {
    assert.ok(
      droppedExplicitTypes.some((f) => f.includes(`removed event type: ${lostType}`)),
      `deleting explicit PR types must report lost type ${lostType}, got: ${JSON.stringify(droppedExplicitTypes)}`,
    );
  }
});

test("workflow parser treats quoted mapping keys like plain keys and rejects unsupported job or step syntax", () => {
  const realCi = readFileSync(
    fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url)),
    "utf8",
  );
  const insertAfter = (text, marker, from, insertion) => {
    const at = text.indexOf(marker, from);
    assert.notEqual(at, -1, `marker missing: ${marker}`);
    return text.slice(0, at + marker.length) + insertion + text.slice(at + marker.length);
  };
  const jobStart = realCi.indexOf("\n  db-tests-service:\n");
  assert.notEqual(jobStart, -1);

  // Step condition: plain, double-quoted and single-quoted `if` keys are one YAML key.
  const manifestName = "      - name: DB test manifest spec\n";
  const stepIf = (text) =>
    ciDowngrade
      .parseWorkflowSurface(text)
      .jobs.get("db-tests-service")
      .steps.find((step) => step.name === "DB test manifest spec").ifCondition;
  assert.equal(stepIf(realCi), null);
  for (const key of ["if", '"if"', "'if'"]) {
    const variant = insertAfter(realCi, manifestName, jobStart, `        ${key}: success()\n`);
    assert.notEqual(variant, realCi);
    assert.equal(stepIf(variant), "success()", `step condition spelled ${key}`);
  }

  // Fail-closed step condition change is reported identically for each spelling.
  const guardName = "      - name: Fail closed when renderer scope evaluation did not succeed\n";
  const guardFindings = (key) =>
    detectWorkflowChanges(
      realCi,
      insertAfter(realCi, guardName, jobStart, `        ${key}: success()\n`),
    );
  const plainGuard = guardFindings("if");
  assert.ok(
    plainGuard.some((finding) =>
      finding.includes("protected job db-tests-service changed condition on fail-closed step"),
    ),
    JSON.stringify(plainGuard),
  );
  for (const key of ['"if"', "'if'"]) {
    assert.deepEqual(guardFindings(key), plainGuard, `fail-closed step condition spelled ${key}`);
  }

  // Job condition change is reported identically for each spelling.
  const jobIf =
    "    if: ${{ !cancelled() && needs.renderer-visual-scope.outputs.run_db_tests != 'false' }}\n";
  const jobIfAt = realCi.indexOf(jobIf, jobStart);
  assert.notEqual(jobIfAt, -1);
  const jobFindings = (key) =>
    detectWorkflowChanges(
      realCi,
      `${realCi.slice(0, jobIfAt)}    ${key}: \${{ always() }}\n${realCi.slice(jobIfAt + jobIf.length)}`,
    );
  const plainJob = jobFindings("if");
  assert.ok(
    plainJob.some((finding) => finding.includes("protected job db-tests-service condition changed")),
    JSON.stringify(plainJob),
  );
  for (const key of ['"if"', "'if'"]) {
    assert.deepEqual(jobFindings(key), plainJob, `job condition spelled ${key}`);
  }

  // Syntax the line parser cannot interpret fails closed instead of being skipped.
  for (const [label, variant] of [
    ["merge key inside a step", insertAfter(realCi, manifestName, jobStart, "        <<: *skip_defaults\n")],
    ["explicit key inside a step", insertAfter(realCi, manifestName, jobStart, "        ? if\n        : success()\n")],
    ["escaped quoted step key", insertAfter(realCi, manifestName, jobStart, '        "i\\x66": success()\n')],
    ["flow-style step", insertAfter(realCi, "    steps:\n", jobStart, "      - { name: extra, run: echo }\n")],
    ["escaped quoted job key", insertAfter(realCi, "  db-tests-service:\n", jobStart, '    "i\\x66": ${{ always() }}\n')],
  ]) {
    assert.notEqual(variant, realCi, `mutation did not apply: ${label}`);
    assert.throws(() => detectWorkflowChanges(realCi, variant), /unparseable workflow/, label);
  }
});

test("workflow parser reads comments, block values and quoted text completely and rejects YAML it cannot read completely", () => {
  const base = [
    "name: Example",
    "on:",
    "  pull_request:",
    "    types: [opened, synchronize]",
    "permissions:",
    "  contents: read",
    "jobs:",
    "  build-test:",
    "    name: build",
    "    if: ${{ always() }}",
    "    runs-on: ubuntu-latest",
    "    permissions:",
    "      contents: read",
    "    env:",
    "      A: alpha",
    "    steps:",
    "      - name: Checkout",
    "        uses: actions/checkout@abc # v1",
    "        with:",
    "          fetch-depth: 0",
    "          path: |",
    "            one",
    "            two",
    "      - name: Test",
    "        if: success()",
    "        env:",
    "          B: beta",
    "        run: |",
    "          echo hello",
    "          # kept as script text",
    "",
  ].join("\n");
  const replaceOnce = (text, from, to) => {
    assert.ok(text.includes(from), `fixture text missing: ${from}`);
    return text.replace(from, to);
  };
  const job = (text) => ciDowngrade.parseWorkflowSurface(text).jobs.get("build-test");

  const parsed = job(base);
  assert.equal(parsed.steps[0].withArgs.get("path"), "one\ntwo\n");
  assert.equal(parsed.steps[1].run.trimEnd(), "echo hello\n# kept as script text");
  assert.equal(parsed.permissions.get("contents"), "read");

  // Comments after block and mapping headers are not values (r5 MAJOR 2).
  const commented = replaceOnce(
    replaceOnce(base, "        run: |\n", "        run: | # greeting\n"),
    "    permissions:\n      contents: read",
    "    permissions: # scoped\n      contents: read",
  );
  assert.deepEqual(detectWorkflowChanges(base, commented, ".github/workflows/example.yml"), []);
  assert.equal(job(commented).steps[1].run, parsed.steps[1].run);
  assert.equal(job(commented).permissionsScalar, null);
  assert.equal(job(commented).permissions.get("contents"), "read");

  // A changed block value under `with` is a changed value, and `#` inside quotes is text.
  assert.equal(job(replaceOnce(base, "            two", "            three")).steps[0].withArgs.get("path"), "one\nthree\n");
  assert.equal(job(replaceOnce(base, "    name: build", '    name: "build #1"')).name, "build #1");
  assert.equal(job(replaceOnce(base, "    name: build", "    name: 'build #1'")).name, "build #1");

  // Equivalent layouts the line parser cannot read completely fail closed (r5 MAJOR 1).
  for (const [label, variant] of [
    ["multi-line plain step name", replaceOnce(base, "      - name: Test\n", "      - name: Test\n          suffix\n")],
    ["multi-line double-quoted step name", replaceOnce(base, "      - name: Test\n", '      - name: "Test\n          suffix"\n')],
    ["multi-line single-quoted job name", replaceOnce(base, "    name: build\n", "    name: 'build\n      x'\n")],
    ["job env children indented four spaces", replaceOnce(base, "    env:\n      A: alpha", "    env:\n        A: alpha")],
    ["step with children indented four spaces", replaceOnce(base, "          fetch-depth: 0\n          path: |\n            one\n            two", "            fetch-depth: 0\n            path: |\n              one\n              two")],
    ["compact steps sequence", replaceOnce(base, "    steps:\n      - name: Checkout\n        uses: actions/checkout@abc # v1\n", "    steps:\n    - name: Checkout\n      uses: actions/checkout@abc # v1\n")],
    ["anchor on a condition", replaceOnce(base, "        if: success()", "        if: &cond success()")],
    ["flow mapping value", replaceOnce(base, "        env:\n          B: beta", "        env: { B: beta }")],
    ["space before a key colon", replaceOnce(base, "        if: success()", "        if : success()")],
    ["tab indentation", replaceOnce(base, "          B: beta", "\t  B: beta")],
    ["block scalar step name", replaceOnce(base, "      - name: Test\n", "      - name: >-\n          Test\n")],
    ["block scalar env value", replaceOnce(base, "          B: beta", "          B: |\n            beta")],
    ["second YAML document", `${base}---\nname: other\n`],
  ]) {
    assert.notEqual(variant, base, `mutation did not apply: ${label}`);
    assert.throws(
      () => detectWorkflowChanges(base, variant, ".github/workflows/example.yml"),
      /unparseable workflow/,
      label,
    );
  }

  // Layout-only variants with identical YAML meaning parse identically.
  const normalized = JSON.stringify(job(base), (key, value) => (value instanceof Map ? [...value] : value));
  for (const [label, variant] of [
    ["CRLF line endings", base.replace(/\n/g, "\r\n")],
    [
      "trailing spaces after keys and values (block scalar text keeps its own spaces)",
      base
        .split("\n")
        .map((line) => (/^\s*(?:- )?[A-Za-z][A-Za-z0-9_-]*:/.test(line) ? `${line}  ` : line))
        .join("\n"),
    ],
    ["document markers", `---\n${base}...\n`],
  ]) {
    assert.equal(
      JSON.stringify(job(variant), (key, value) => (value instanceof Map ? [...value] : value)),
      normalized,
      label,
    );
  }
});

test("fail-closed guard steps reject added commands and env while block scalars render exactly as YAML", () => {
  const realCi = readFileSync(
    fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url)),
    "utf8",
  );
  const jobStart = realCi.indexOf("\n  db-tests-service:\n");
  const guardName = "      - name: Fail closed when renderer scope evaluation did not succeed\n";
  const guardAt = realCi.indexOf(guardName, jobStart);
  const runHeader = "        run: |\n";
  const runAt = realCi.indexOf(runHeader, guardAt) + runHeader.length;
  assert.ok(jobStart > 0 && guardAt > jobStart && runAt > guardAt);
  const at = (offset, insertion) => realCi.slice(0, offset) + insertion + realCi.slice(offset);

  // r6 controller finding: an added `exit 0` keeps every old line but disables the guard.
  const exitFirst = detectWorkflowChanges(realCi, at(runAt, "          exit 0\n"));
  assert.ok(
    exitFirst.some((f) => f.includes("protected job db-tests-service modified or weakened fail-closed step")),
    JSON.stringify(exitFirst),
  );
  const envAt = realCi.indexOf("        env:\n", guardAt) + "        env:\n".length;
  const addedEnv = detectWorkflowChanges(realCi, at(envAt, "          BASH_ENV: ./skip.sh\n"));
  assert.ok(
    addedEnv.some((f) => f.includes("added env BASH_ENV on fail-closed step")),
    JSON.stringify(addedEnv),
  );
  // A comment-only line inside the guard is not a command change.
  assert.deepEqual(detectWorkflowChanges(realCi, at(runAt, "          # explain the guard\n")), []);

  const runOf = (block) =>
    ciDowngrade
      .parseWorkflowSurface(
        ["on: push", "jobs:", "  example:", "    steps:", "      - name: s", ...block, ""].join("\n"),
      )
      .jobs.get("example").steps[0].run;
  // Folded: adjacent plain lines join with a space; blank and more-indented lines keep breaks.
  assert.equal(
    runOf(["        run: >", "          echo one", "          two", "", "          three", "            indented", "          four"]),
    "echo one two\nthree\n  indented\nfour\n",
  );
  assert.equal(runOf(["        run: >-", "          a", "          b"]), "a b");
  // Literal: indentation comes from the first content line; chomping decides trailing breaks.
  assert.equal(runOf(["        run: |", "            deep", "              more"]), "deep\n  more\n");
  assert.equal(runOf(["        run: |-", "          a", "          b"]), "a\nb");
  assert.equal(runOf(["        run: |+", "          a", ""]), "a\n\n");
  assert.equal(runOf(["        run: |", "", "          after-blank"]), "\nafter-blank\n");
  assert.throws(() => runOf(["        run: |2", "          a"]), /explicit indentation indicators/);
});

test("workflow parser reads list headers with comments, final lines without a newline and quoted escapes as YAML does", () => {
  const job = (lines, ending = "\n") =>
    ciDowngrade
      .parseWorkflowSurface(["on: push", "jobs:", "  example:", ...lines].join("\n") + ending)
      .jobs.get("example");

  // r7: a comment after a list header is not an inline value.
  assert.deepEqual(job(["    needs: # deps", "      - prepare", "    steps:", "      - run: echo"]).needs, ["prepare"]);
  assert.deepEqual(
    job(["    strategy:", "      matrix:", "        shard: # s", "          - 1", "          - 2", "    steps:", "      - run: echo"]).matrixShards,
    ["1", "2"],
  );
  const on = ciDowngrade.parseWorkflowSurface(
    ["on:", "  pull_request:", "    types: # t", "      - opened", "jobs:", "  example:", "    steps:", "      - run: echo", ""].join("\n"),
  );
  assert.deepEqual(on.triggers.get("pull_request").types, ["opened"]);

  // r7: the last line of a file without a trailing newline has no line break.
  const lastRun = (header, ending) => job(["    steps:", "      - name: s", `        run: ${header}`, "          echo a"], ending).steps[0].run;
  assert.equal(lastRun("|", ""), "echo a");
  assert.equal(lastRun("|+", ""), "echo a");
  assert.equal(lastRun("|-", ""), "echo a");
  assert.equal(lastRun("|", "\n"), "echo a\n");
  assert.equal(lastRun("|+", "\n\n"), "echo a\n\n");

  // r7: quoted scalars are decoded; quoted commas inside flow sequences are rejected.
  assert.equal(job(['    name: "tab\\there \\"q\\" \\\\ \\x41\\u00e9"', "    steps:", "      - run: echo"]).name, 'tab\there "q" \\ Aé');
  assert.equal(job(["    name: 'it''s'", "    steps:", "      - run: echo"]).name, "it's");
  assert.throws(() => job(['    needs: ["a,b", c]', "    steps:", "      - run: echo"]), /unparseable workflow/);

  // Long blank runs are scanned in linear time (no regex backtracking).
  const started = performance.now();
  assert.throws(() => job([`${" ".repeat(50_000)}x`]), /unparseable workflow/);
  job([`    name: a${" ".repeat(50_000)}b`, "    steps:", `      - run: echo${" ".repeat(100_000)}`]);
  assert.ok(performance.now() - started < 2_000, "parser must stay linear on long blank runs");
});

test("aggregate decision steps allow comment-only edits but reject command changes", () => {
  const realCi = readFileSync(
    fileURLToPath(new URL("../.github/workflows/ci.yml", import.meta.url)),
    "utf8",
  );
  const aggStart = realCi.indexOf("\n  build-test:\n");
  const laneGuard = "      - name: Fail closed when any parallel build or test lane did not succeed\n";
  const guardAt = realCi.indexOf(laneGuard, aggStart);
  const runHeader = "        run: |\n";
  const runAt = realCi.indexOf(runHeader, guardAt) + runHeader.length;
  assert.ok(aggStart > 0 && guardAt > aggStart && runAt > guardAt);
  const at = (insertion) => realCi.slice(0, runAt) + insertion + realCi.slice(runAt);
  assert.deepEqual(detectWorkflowChanges(realCi, at("          # explain the decision\n")), []);
  assert.ok(
    detectWorkflowChanges(realCi, at("          exit 0\n")).some((f) => f.includes("aggregate decision or guard step modified")),
  );
});

test("every parsed workflow is cross-checked against PyYAML and disagreements fail closed", () => {
  const base = ["on: push", "jobs:", "  example:", "    steps:", "      - name: s", "        if: success()", "        run: echo", ""].join("\n");
  assert.equal(
    ciDowngrade.parseWorkflowSurface(base).jobs.get("example").steps[0].ifCondition,
    "success()",
  );
  // Duplicate keys are rejected instead of silently keeping one value.
  assert.throws(
    () => ciDowngrade.parseWorkflowSurface(base.replace("        run: echo", "        if: always()\n        run: echo")),
    /unparseable workflow: PyYAML rejected the workflow \(.*duplicate mapping key 'if'/s,
  );
  assert.throws(
    () => ciDowngrade.parseWorkflowSurface(base.replace("  example:", "  example:\n    name: a\n    name: b")),
    /duplicate mapping key 'name'/,
  );
  // YAML the PyYAML reference rejects fails closed even if the line parser could read it.
  assert.throws(
    () => ciDowngrade.parseWorkflowSurface(base.replace("        run: echo", "        run:\techo")),
    /unparseable workflow/,
  );
});

test("top-level keys after jobs are read and the cross-check covers their presence", () => {
  const base = ["name: x", "on: push", "jobs:", "  a:", "    steps:", "      - run: echo", ""].join("\n");
  // r8: `permissions: {}` placed after `jobs:` must be read, so deleting it is reported.
  const withPermissions = `${base}permissions: {}\n`;
  const surface = ciDowngrade.parseWorkflowSurface(withPermissions);
  assert.equal(surface.hasTopPermissions, true);
  assert.equal(surface.topPermissionsScalar, "{}");
  assert.ok(
    detectWorkflowChanges(withPermissions, base, ".github/workflows/x.yml").includes(
      "top-level permissions block removed",
    ),
  );
  // Other top-level keys after jobs are read too.
  const late = ciDowngrade.parseWorkflowSurface(`${base}concurrency:\n  group: g\n  cancel-in-progress: true\n`);
  assert.equal(late.concurrencyGroup, "g");
  // `jobs: {}` is a present, empty jobs mapping; `{ }` normalizes to `{}`.
  assert.equal(ciDowngrade.parseWorkflowSurface("on: push\njobs: {}\n").hasJobsKey, true);
  assert.equal(
    ciDowngrade.parseWorkflowSurface(base.replace("on: push", "on: push\npermissions: { }")).topPermissionsScalar,
    "{}",
  );
  assert.equal(
    ciDowngrade.parseWorkflowSurface(base.replace("    steps:", "    permissions: { }\n    steps:")).jobs.get("a").permissionsScalar,
    "{}",
  );
});

test("owner receipt policy enforces signed event bindings against a temporary git origin", () => {
  execFileSync("/usr/bin/python3", ["-I", "scripts/test_ci_relaxation.py", "backend"], { stdio: "inherit" });
});

test("permissionsOf scalar branch asserts empty permissions map and dotted unknown top-level keys do not leak into topPermissions", () => {
  const beforeJobs = [
    "on: push",
    "permissions: read-all",
    "x.custom:",
    "  contents: write",
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: echo",
    "",
  ].join("\n");
  const afterJobs = [
    "on: push",
    "permissions: read-all",
    "jobs:",
    "  a:",
    "    steps:",
    "      - run: echo",
    "x.custom:",
    "  contents: write",
    "",
  ].join("\n");

  for (const [label, workflow] of [
    ["dotted top-level key before jobs", beforeJobs],
    ["dotted top-level key after jobs", afterJobs],
  ]) {
    const surface = ciDowngrade.parseWorkflowSurface(workflow);
    assert.equal(surface.hasTopPermissions, true, label);
    assert.equal(surface.topPermissionsScalar, "read-all", label);
    assert.deepEqual([...surface.topPermissions.entries()], [], label);
  }

  // Defense in depth: if a parser bug ever populated the permissions map alongside
  // a scalar permissions value (top-level or job-level), workflowCrossCheckDiffs
  // must report a mismatch instead of silently passing.
  const cleanSurface = ciDowngrade.parseWorkflowSurface(beforeJobs);
  const cleanDoc = {
    on: "push",
    permissions: "read-all",
    "x.custom": { contents: "write" },
    jobs: { a: { steps: [{ run: "echo" }] } },
  };
  assert.deepEqual(ciDowngrade.workflowCrossCheckDiffs(cleanSurface, cleanDoc), []);

  const leakedTopSurface = {
    ...cleanSurface,
    topPermissions: new Map([["contents", "write"]]),
  };
  const topDiffs = ciDowngrade.workflowCrossCheckDiffs(leakedTopSurface, cleanDoc);
  assert.ok(
    topDiffs.some((d) => d.includes("workflow permissions")),
    `expected workflow permissions mismatch, got: ${JSON.stringify(topDiffs)}`,
  );

  const jobScalarWorkflow = [
    "on: push",
    "permissions: read-all",
    "jobs:",
    "  a:",
    "    permissions: read-all",
    "    steps:",
    "      - run: echo",
    "",
  ].join("\n");
  const jobSurface = ciDowngrade.parseWorkflowSurface(jobScalarWorkflow);
  const leakedJob = {
    ...jobSurface.jobs.get("a"),
    permissions: new Map([["packages", "write"]]),
  };
  const leakedJobSurface = {
    ...jobSurface,
    jobs: new Map([["a", leakedJob]]),
  };
  const jobDoc = {
    on: "push",
    permissions: "read-all",
    jobs: { a: { permissions: "read-all", steps: [{ run: "echo" }] } },
  };
  const jobDiffs = ciDowngrade.workflowCrossCheckDiffs(leakedJobSurface, jobDoc);
  assert.ok(
    jobDiffs.some((d) => d.includes("a permissions")),
    `expected job permissions mismatch, got: ${JSON.stringify(jobDiffs)}`,
  );
});

test("compares classifier commands, required leaf commands and test inputs from Git trees", async (t) => {
  const sandbox = await mkdtemp(join(tmpdir(), "ci-required-inputs-"));
  t.after(() => rm(sandbox, { recursive: true, force: true }));
  const env = {
    ...createSafeGitEnvironment(),
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args) =>
    execFileSync("git", args, { cwd: sandbox, encoding: "utf8", env }).trim();
  git("init", "-q");
  git("config", "user.email", "gate@example.test");
  git("config", "user.name", "gate");
  const workflow = ".github/workflows/ci.yml";
  const fixture = "scripts/fixtures/ci-required-leaf-steps.json";
  const config = "apps/api/vitest.config.ts";
  const baseFiles = new Map();
  const playwright = "apps/site-renderer/playwright.config.ts";
  const contractPackage = "packages/contracts/package.json";
  const codeIntelligencePackage = "packages/code-intelligence/package.json";
  for (const path of [workflow, fixture, config, playwright, "package.json",
    "apps/api/package.json", contractPackage, codeIntelligencePackage]) {
    const original = readFileSync(new URL(`../${path}`, import.meta.url), "utf8");
    baseFiles.set(path, original);
    await mkdir(dirname(join(sandbox, path)), { recursive: true });
    await writeFile(join(sandbox, path), original);
  }
  function commit() {
    git("add", "-A");
    git("commit", "-qm", "test fixture");
    return git("rev-parse", "HEAD");
  }
  const base = commit();
  const serviceJob = "  db-tests-service:\n";
  const isolatedStep = "      - name: Isolated DB tests（self-provisioned pgvector）\n";
  const cases = [
    ["classifier comments", workflow,
      (text) => text.replace(/(name: Detect heavy-gate inputs[^\n]+\n[\s\S]*?run: \|\n)/,
        "$1          # Updated classifier fixture\n"), null],
    ["locked OCI comments", workflow,
      (text) => text.replace("          # Layer cache lives", "          # Extra fixture comment\n          # Layer cache lives"), null],
    ["shell heredoc content", workflow,
      (text) => text.replace("node - <<'NODE'\n", "node - <<'NODE'\n          # Data inside fixture here-document\n"),
      /build-test-renderer.*execution/],
    ["classifier input binding", workflow,
      (text) => text.replace(
        "BASE_SHA: ${{ github.event.pull_request.base.sha || github.event.before }}",
        "BASE_SHA: ${{ github.event.pull_request.head.sha }}",
      ), /scope classifier.*execution/],
    ["classifier interpreter", workflow,
      (text) => text.replace(
        /(^        name: Detect heavy-gate inputs[^\n]+\n        shell: )bash/m,
        "$1sh",
      ), /scope classifier.*execution/],
    ["classifier step order", workflow,
      (text) => text.replace("      - id: scope\n", "      - name: Scope fixture\n        run: pwd\n\n      - id: scope\n"),
      /scope classifier.*preceding steps/],
    ["isolated DB step interpreter", workflow,
      (text) => text.replace(isolatedStep, isolatedStep + "        shell: bash\n"),
      /db-tests-isolated.*execution/],
    ["service DB inherited interpreter", workflow,
      (text) => text.replace(serviceJob, serviceJob + "    defaults:\n      run:\n        shell: bash\n"),
      /db-tests-service.*execution/],
    ["unit test environment", workflow,
      (text) => text.replace(/(name: Test（vitest 纯单测）[^]*?        env:\n)/, "$1          NODE_OPTIONS: --no-warnings\n"),
      /build-test-unit.*execution/],
    ["required step working directory", workflow,
      (text) => text.replace(isolatedStep, isolatedStep + "        working-directory: apps/api\n"),
      /db-tests-isolated.*execution/],
    ["required job working directory", workflow,
      (text) => text.replace(serviceJob, serviceJob + "    defaults:\n      run:\n        working-directory: apps/api\n"),
      /db-tests-service.*execution/],
    ["required job environment", workflow,
      (text) => text.replace("    env:\n      DATABASE_URL:", "    env:\n      FIXTURE_CHANGED: yes\n      DATABASE_URL:"),
      /db-tests-service.*execution/],
    ["required DB leaf command", workflow,
      (text) => text.replace("--group service\n", "--group service --fixture-delta\n"),
      /db-tests-service.*Service-backed DB tests.*execution/],
    ["workflow and inventory suppress the same step", workflow,
      (text) => text.replace(isolatedStep, isolatedStep + "        if: 'false'\n"),
      [/db-tests-isolated.*execution/, /db-tests-isolated.*condition changed/],
      (inventory) => {
        inventory.jobs["db-tests-isolated"].steps.find(({ step }) => step.startsWith("Isolated DB tests")).if = "false";
      }],
    ["inventory job condition", fixture,
      (text) => {
        const inventory = JSON.parse(text);
        inventory.jobs["db-tests-isolated"].if = "false";
        return JSON.stringify(inventory);
      }, /db-tests-isolated.*job condition changed/],
    ...[
      ["Export OpenAPI", "Export OpenAPI（code-first 单一真值）"],
      ["Drift check", "Drift check（提交的 openapi.json 必须与代码一致且被跟踪）"],
      ["Spectral lint", "Spectral lint（error 级即失败）"],
    ].map(([label, name]) => [label, workflow,
      (text) => text.replace(`      - name: ${name}\n`, `      - name: ${name}\n        working-directory: apps/api\n`),
      /required leaf contracts.*execution/]),
    ["oasdiff Action input", workflow,
      (text) => text.replace("          fail-on: ERR", "          fail-on: WARN"),
      /required leaf contracts.*oasdiff.*execution/],
    ["Playwright test directory", playwright,
      (text) => text.replace("./visual-tests", "./visual-fixtures"),
      /Playwright configuration changed/],
    ["Vitest comments and formatting", config,
      (text) => "// Updated fixture\n" + text.replace('    exclude: [', '  exclude :  [ /* fixture */ '),
      null],
    ["Vitest string whitespace", config,
      (text) => text.replace('"src/site-builder/eval/**"', '"src/site-builder/eval /**"'),
      /Vitest configuration changed/],
    ["Vitest significant line break", config,
      (text) => text.replace("export default defineConfig(", "export default\ndefineConfig("),
      /Vitest configuration changed/],
    ["Vitest regular expression", config,
      (text) => text.replace(/test-support\$(?=\/)/, "test-support $"),
      /Vitest configuration changed/],
    ...[
      ["API build script", "apps/api/package.json", "build"],
      ["contract build script", contractPackage, "build"],
      ["Spectral script", contractPackage, "lint"],
      ["ContractGraph root test", "package.json", "code-intelligence:test"],
      ["ContractGraph workspace test", codeIntelligencePackage, "test"],
    ].map(([label, path, script]) => [label, path, (text) => {
      const manifest = JSON.parse(text);
      assert.ok(manifest.scripts[script]);
      manifest.scripts[script] += " --fixture";
      return JSON.stringify(manifest);
    }, new RegExp(`package script ${script}`)]),
    ["Vitest scope", config,
      (text) => text.replace('exclude: [', 'exclude: ["src/fixture-only/**", '),
      /Vitest configuration/],
    ["new Vitest configuration entry point", "apps/api/vitest.config.mts",
      () => "export default {}\n",
      /Vitest configuration/],
    ["required leaf command lock removed", fixture,
      (text) => {
        const inventory = JSON.parse(text);
        delete inventory.jobs["db-tests-service"].steps.find(({ step }) => step === "Service-backed DB tests").lockRun;
        return JSON.stringify(inventory);
      },
      /db-tests-service.*lost command lock/],
    ["root package script", "package.json",
      (text) => text.replace('"memory:test": "node ', '"memory:test": "node --no-warnings '),
      /package script memory:test/],
    ["API test script", "apps/api/package.json",
      (text) => text.replace('"test": "vitest run"', '"test": "vitest run --reporter=dot"'),
      /package script test/],
    ["API malformed manifest", "apps/api/package.json",
      (text) => text + "invalid",
      /unparseable package manifest/],
    ["installation command", workflow,
      (text) => text.replace("install --frozen-lockfile", "install --frozen-lockfile --prefer-offline"),
      null],
    ["unrelated package script", "apps/api/package.json",
      (text) => text.replace('"start": "node ', '"start": "node --no-warnings '),
      null],
    ["README", "README.md", () => "# Documentation fixture\n", null],
    ["unrelated workflow", ".github/workflows/auxiliary.yaml",
      () => "on: pull_request\njobs:\n  documentation:\n    name: Documentation\n", null],
  ];
  for (const [name, path, mutate, finding, mutateInventory] of cases) {
    await t.test(name, async () => {
      const old = baseFiles.get(path);
      const updated = mutate(old);
      assert.notEqual(updated, old);
      await writeFile(join(sandbox, path), updated);
      try {
        if (mutateInventory) {
          const inventory = JSON.parse(baseFiles.get(fixture));
          mutateInventory(inventory);
          await writeFile(join(sandbox, fixture), JSON.stringify(inventory));
        }
        const head = commit();
        const findings = compareGitTrees(base, head, { repoRoot: sandbox });
        if (finding) {
          for (const pattern of [finding].flat()) assert.match(findings.join("\n"), pattern);
        } else assert.deepEqual(findings, []);
      } finally {
        if (mutateInventory) await writeFile(join(sandbox, fixture), baseFiles.get(fixture));
        if (old === undefined) await rm(join(sandbox, path));
        else await writeFile(join(sandbox, path), old);
      }
    });
  }
});
