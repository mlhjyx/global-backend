import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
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
    assert.match(reportOutput, /findings=1 \(report-only\)/);
  } finally {
    await rm(sandbox, { recursive: true, force: true });
  }
});
