import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { validateRequiredContexts } from "./governance-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const action = "oasdiff/oasdiff-action/breaking";
const revision = "5e81b5c380accc6b523f9d32a637ca630e33620b";
const version = "v0.1.17";

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

function oasdiffStep(workflow) {
  const step = workflow.match(
    /      - name: oasdiff breaking（事件基线）\n(?: {8}.*\n?)*/u,
  );

  assert.ok(step, "oasdiff breaking step must remain present");
  return step[0];
}

function assertOasdiffPolicy(policy, workflow) {
  const pin = policy.workflow_action_pins.find(
    (candidate) =>
      candidate.workflow === ".github/workflows/ci.yml" &&
      candidate.action === action,
  );

  assert.deepEqual(pin, {
    workflow: ".github/workflows/ci.yml",
    action,
    revision,
    version,
  });

  const step = oasdiffStep(workflow);
  assert.match(step, new RegExp(`uses: ${action}@${revision} # ${version}`));
  assert.match(step, /        env:\n          OASDIFF_INTERNAL: "1"\n/u);
  assert.match(
    step,
    /        with:\n          base: base-openapi\.json\n          revision: packages\/contracts\/openapi\/openapi\.json\n          fail-on: \$\{\{ steps\.breaking_waiver\.outputs\.waived == 'true' && '' \|\| 'ERR' \}\}\n          output-to-file: oasdiff-breaking-report\.txt\n/u,
  );
  assert.match(step, /          review: "false"\n/u);
  assert.match(
    step,
    /github\.event_name == 'pull_request'[\s\S]*github\.event_name == 'push'[\s\S]*needs\.renderer-visual-scope\.outputs\.run_code != 'false'/u,
  );
  assert.doesNotMatch(step, /breaking-change-approved/u);
  assert.doesNotMatch(step, /continue-on-error\s*:/u);
  assert.doesNotMatch(step, /github-token\s*:/u);
  assert.match(
    workflow,
    /      - name: Record breaking change approval\n        id: breaking_waiver\n        if: \(github\.event_name == 'pull_request' \|\| github\.event_name == 'push'\) && needs\.renderer-visual-scope\.outputs\.run_code != 'false'\n/u,
  );
  assert.match(
    workflow,
    /      - name: Publish breaking comparison report\n        if: \$\{\{ !cancelled\(\) && \(success\(\) \|\| failure\(\)\) && steps\.oasdiff_breaking\.outcome != 'skipped' \}\}\n/u,
  );
}

test("oasdiff breaking is policy-bound to the reviewed v0.1.17 commit and privacy contract", () => {
  const policy = JSON.parse(read(".github/required-contexts.json"));
  const workflow = read(".github/workflows/ci.yml");

  assertOasdiffPolicy(policy, workflow);

  const stalePolicy = structuredClone(policy);
  stalePolicy.workflow_action_pins.find(
    (candidate) =>
      candidate.workflow === ".github/workflows/ci.yml" &&
      candidate.action === action,
  ).revision = "b7c3adeb54330db1903d27c61db520e5661ad55b";

  assert.ok(
    issueCodes(
      validateRequiredContexts(
        stalePolicy,
        new Map([[".github/workflows/ci.yml", workflow]]),
        { codeowners: read(".github/CODEOWNERS") },
      ),
    ).includes("WORKFLOW_ACTION_UNPINNED"),
  );

  for (const [description, mutate] of [
    [
      "privacy env removed",
      (value) => value.replace(/          OASDIFF_INTERNAL: "1"\n/u, ""),
    ],
    [
      "privacy env changed",
      (value) =>
        value.replace('OASDIFF_INTERNAL: "1"', 'OASDIFF_INTERNAL: "0"'),
    ],
    [
      "review enabled",
      (value) => value.replace('review: "false"', 'review: "true"'),
    ],
    [
      "review removed",
      (value) => value.replace(/          review: "false"\n/u, ""),
    ],
    [
      "moving tag",
      (value) =>
        value.replace(`@${revision} # ${version}`, `@${version} # ${version}`),
    ],
    [
      "tag object pin",
      (value) =>
        value.replace(
          `@${revision} # ${version}`,
          "@1111111111111111111111111111111111111111 # v0.1.17 tag object",
        ),
    ],
    [
      "failure swallowing",
      (value) =>
        value.replace(
          `uses: ${action}@${revision} # ${version}\n`,
          `uses: ${action}@${revision} # ${version}\n        continue-on-error: true\n`,
        ),
    ],
    [
      "label skips comparison instead of only waiving ERR exit",
      (value) =>
        value.replace(
          "      - name: oasdiff breaking（事件基线）\n        id: oasdiff_breaking\n        if: >-\n          (github.event_name == 'pull_request' || github.event_name == 'push') &&\n          needs.renderer-visual-scope.outputs.run_code != 'false'\n",
          "      - name: oasdiff breaking（事件基线）\n        id: oasdiff_breaking\n        if: >-\n          (github.event_name == 'pull_request' || github.event_name == 'push') &&\n          needs.renderer-visual-scope.outputs.run_code != 'false' &&\n          !contains(github.event.pull_request.labels.*.name, 'breaking-change-approved')\n",
        ),
    ],
    [
      "report output removed",
      (value) =>
        value.replace(/          output-to-file: oasdiff-breaking-report\.txt\n/u, ""),
    ],
  ]) {
    assert.throws(
      () => assertOasdiffPolicy(policy, mutate(workflow)),
      assert.AssertionError,
      description,
    );
  }
});

test("push:main resolves breaking-change-approved from the merged PR via GitHub API and fails closed on API error or post-merge label", () => {
  const workflow = read(".github/workflows/ci.yml");
  const match = workflow.match(
    /      - name: Record breaking change approval\n        id: breaking_waiver[\s\S]*?        run: \|\n((?:(?: {10}[^\n]*|[ \t]*)\n)+?)(?=      - name:)/u,
  );
  assert.ok(match, "Record breaking change approval run script must exist");
  const script = match[1]
    .split(/\r?\n/)
    .map((line) => (line.startsWith("          ") ? line.slice(10) : line))
    .join("\n");

  const runWaiver = (scenario, envOverrides = {}) => {
    const dir = mkdtempSync(join(tmpdir(), "oasdiff-waiver-"));
    try {
      const ghBin = join(dir, "gh");
      const outPath = join(dir, "github-output.txt");
      writeFileSync(outPath, "", "utf8");
      writeFileSync(
        ghBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const endpoint = args.find((a) => a.startsWith("repos/")) ?? "";
const mode = process.env.FAKE_GH_MODE;
if (mode === "api_error") {
  console.error("HTTP 502 Bad Gateway");
  process.exit(1);
}
if (endpoint.includes("/commits/")) {
  if (mode === "push_approved" || mode === "push_post_merge") {
    console.log(JSON.stringify([{
      number: 99,
      merge_commit_sha: process.env.HEAD_SHA,
      merged_at: "2026-11-30T04:00:00Z",
      labels: [{ name: "breaking-change-approved" }]
    }]));
  } else if (mode === "push_unlabeled_pr") {
    console.log(JSON.stringify([{
      number: 99,
      merge_commit_sha: process.env.HEAD_SHA,
      merged_at: "2026-11-30T04:00:00Z",
      labels: []
    }]));
  } else {
    console.log("[]");
  }
  process.exit(0);
}
if (endpoint.includes("/pulls/")) {
  console.log(JSON.stringify({
    head: { sha: mode === "pr_stale_head" ? "stale" : process.env.HEAD_SHA },
    labels: [{ name: "breaking-change-approved" }]
  }));
  process.exit(0);
}
if (endpoint.includes("/timeline")) {
  const createdAt = mode === "push_post_merge" ? "2026-11-30T04:05:00Z" : "2026-11-30T03:55:00Z";
  const ev = mode === "pr_unlabeled_last" ? "unlabeled" : "labeled";
  console.log(JSON.stringify([[{
    event: ev,
    label: { name: "breaking-change-approved" },
    actor: { login: "owner" },
    created_at: createdAt
  }]]));
  process.exit(0);
}
process.exit(1);
`,
        "utf8",
      );
      chmodSync(ghBin, 0o755);
      execFileSync("bash", ["-euo", "pipefail", "-c", script], {
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          FAKE_GH_MODE: scenario,
          GITHUB_REPOSITORY: "mlhjyx/global-backend",
          GITHUB_OUTPUT: outPath,
          EVENT_NAME: "push",
          HAS_PR_LABEL: "false",
          PR: "",
          HEAD_SHA: "a".repeat(40),
          BASE_SHA: "b".repeat(40),
          ...envOverrides,
        },
        stdio: "pipe",
      });
      return readFileSync(outPath, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 1) push:main merged PR with pre-merge breaking-change-approved waives ERR exit.
  const pushApproved = runWaiver("push_approved");
  assert.match(pushApproved, /^waived=true$/m);
  assert.match(pushApproved, /^approver=owner$/m);
  assert.match(pushApproved, /^source_pr=99$/m);

  // 2) push:main merged PR without breaking label keeps fail-on=ERR (waived=false).
  const pushNormal = runWaiver("push_unlabeled_pr");
  assert.match(pushNormal, /^waived=false$/m);

  // 3) push:main post-merge retroactive label must fail closed.
  assert.throws(() => runWaiver("push_post_merge"));

  // 4) push:main API error must fail closed.
  assert.throws(() => runWaiver("api_error"));

  // 5) pull_request with valid label on exact head waives ERR exit; stale head or unlabeled fails closed.
  const prApproved = runWaiver("pr_ok", {
    EVENT_NAME: "pull_request",
    HAS_PR_LABEL: "true",
    PR: "1184",
  });
  assert.match(prApproved, /^waived=true$/m);
  assert.throws(() =>
    runWaiver("pr_stale_head", {
      EVENT_NAME: "pull_request",
      HAS_PR_LABEL: "true",
      PR: "1184",
    }),
  );
  assert.throws(() =>
    runWaiver("pr_unlabeled_last", {
      EVENT_NAME: "pull_request",
      HAS_PR_LABEL: "true",
      PR: "1184",
    }),
  );
});
