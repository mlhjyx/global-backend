import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  checkDispatch,
  checkRun,
  checkContext,
  checkRules,
  checkImage,
  requiredSteps,
  patrolStatus,
} from "./release-qualification.mjs";

const sha = "1".repeat(40);
const repo = "mlhjyx/global-backend";
const workflow = ".github/workflows/security.yml";
const name = "gitleaks 密钥扫描";
const run = {
  id: 1,
  run_attempt: 2,
  workflow_id: 9,
  path: workflow,
  event: "push",
  head_branch: "main",
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  repository: { full_name: repo },
  head_repository: { full_name: repo },
  check_suite_id: 7,
};
const job = {
  id: 3,
  name,
  run_id: 1,
  run_attempt: 2,
  head_sha: sha,
  head_branch: "main",
  status: "completed",
  conclusion: "success",
  steps: [
    "Prepare trusted scanner policy",
    "Gitleaks",
    "Verify trusted scanner fails closed with comments disabled",
  ].map((name) => ({ name, status: "completed", conclusion: "success" })),
};
const check = {
  id: 3,
  name,
  head_sha: sha,
  status: "completed",
  conclusion: "success",
  app: { id: 15368 },
  check_suite: { id: 7 },
  details_url: "https://github.com/mlhjyx/global-backend/actions/runs/1/job/3",
};
test("dispatch must target exact current protected main", () => {
  const d = {
    event: "workflow_dispatch",
    ref: "refs/heads/main",
    repository: repo,
    sha,
  };
  checkDispatch(d, sha, sha);
  for (const patch of [
    { event: "push" },
    { sha: "2".repeat(40) },
    { repository: "fork/repo" },
    { ref: "refs/heads/x" },
  ]) {
    assert.throws(() => checkDispatch({ ...d, ...patch }, sha, sha));
  }
  assert.throws(() => checkDispatch(d, sha, "3".repeat(40)));
});
test("source must be this workflow's completed push on exact main", () => {
  checkRun(run, workflow, 9, sha);
  for (const patch of [
    { event: "pull_request" },
    { event: "workflow_dispatch" },
    { head_sha: "0".repeat(40) },
    { workflow_id: 10 },
    { path: ".github/workflows/other.yml" },
    { head_branch: "other" },
    { head_repository: { full_name: "fork/repo" } },
    { run_attempt: 0 },
    { conclusion: "failure" },
  ])
    assert.throws(() => checkRun({ ...run, ...patch }, workflow, 9, sha));
});
test("context needs exact attempt job, App, suite and successful execution receipts", () => {
  const verify = (jobs, checks) =>
    checkContext(name, run, jobs, checks, requiredSteps(name, {}));
  verify([job], [check]);
  for (const jobs of [
    [],
    [job, job],
    [{ ...job, run_attempt: 1 }],
    [{ ...job, run_id: 8 }],
    [{ ...job, steps: [] }],
    [
      {
        ...job,
        steps: job.steps.map((s) => ({ ...s, conclusion: "skipped" })),
      },
    ],
  ])
    assert.throws(() => verify(jobs, [check]));
  for (const patch of [
    { app: { id: 1 } },
    { id: 77 },
    { check_suite: { id: 6 } },
    { head_sha: "f".repeat(40) },
    { details_url: "other" },
  ])
    assert.throws(() => verify([job], [{ ...check, ...patch }]));
});
test("effective ruleset binds every context to the Actions App", () => {
  const rule = {
    type: "required_status_checks",
    ruleset_id: 18617745,
    ruleset_source: repo,
    parameters: {
      strict_required_status_checks_policy: true,
      required_status_checks: [{ context: name, integration_id: 15368 }],
    },
  };
  checkRules([rule], [name]);
  for (const checks of [
    [],
    [{ context: name, integration_id: -1 }],
    [
      ...rule.parameters.required_status_checks,
      ...rule.parameters.required_status_checks,
    ],
  ])
    assert.throws(() =>
      checkRules(
        [
          {
            ...rule,
            parameters: { ...rule.parameters, required_status_checks: checks },
          },
        ],
        [name],
      ),
    );
});
test("registry digest and OCI revision must both match", () => {
  const digest = "sha256:" + "a".repeat(64);
  const labels = {
    "org.opencontainers.image.revision": sha,
    "org.opencontainers.image.created": "2026-11-30T00:00:00Z",
  };
  checkImage("runtime", sha, digest, digest, labels);
  assert.throws(() =>
    checkImage("runtime", sha, digest, "sha256:" + "b".repeat(64), labels),
  );
  assert.throws(() =>
    checkImage("runtime", "f".repeat(40), digest, digest, labels),
  );
});
test("shadow patrol without a verifiable producer cannot qualify", () => {
  assert.equal(patrolStatus().status, "MISSING");
});
test("only main pushes export cache and publication only imports pinned runtime cache", () => {
  const read = (file) => readFileSync(".github/workflows/" + file, "utf8");
  assert.match(
    read("ci.yml").split("  main-buildcache:")[1],
    /if: .*github\.event_name == 'push'.*refs\/heads\/main/,
  );
  const publish = read("publish-runtime-image.yml");
  assert.match(publish, /buildcache:runtime-image-main@sha256:[0-9a-f]{64}/);
  assert.match(publish, /--cache-from/);
  assert.doesNotMatch(publish, /--cache-to|buildcache:runtime-image"/);
});

test("only the classifier can mark a required leaf step inapplicable", async () => {
  const { checkLeaf } = await import("./release-qualification.mjs");
  const contracts = {
    "build-test-unit": {
      steps: [
        {
          step: "Test",
          if: "needs.renderer-visual-scope.outputs.run_code != 'false'",
        },
      ],
    },
  };
  const skipped = {
    name: "unit tests · 4/4",
    steps: [{ name: "Test", status: "completed", conclusion: "skipped" }],
  };
  checkLeaf(skipped, { run_code: "false" }, contracts);
  assert.throws(() => checkLeaf(skipped, { run_code: "true" }, contracts));
  assert.throws(() =>
    checkLeaf({ ...skipped, steps: [] }, { run_code: "false" }, contracts),
  );
  assert.throws(() => checkLeaf(skipped, {}, contracts));
});
