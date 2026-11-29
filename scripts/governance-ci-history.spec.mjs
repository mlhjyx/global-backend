import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import {
  AGGREGATE_JOB_NAME,
  REQUIRED_STEPS,
  SETUP_STEPS,
  approvalAfterFailure,
  failureTime,
  readHistory,
} from "./governance-ci-history.mjs";

const repositoryRoot = new URL("../", import.meta.url);
const TIME = "2026-11-29T01:00:00Z";

function makeJob(name, step, conclusion = "failure", stepConclusion = "failure") {
  return {
    name,
    conclusion,
    completed_at: TIME,
    steps: [{ name: step, conclusion: stepConclusion, completed_at: TIME }],
  };
}

test("only registered setup/download failures can recover without ci-test-rerun-approved", () => {
  for (const setupStep of [
    "Set up job",
    "Initialize containers",
    "Install (frozen lockfile)",
    "Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "Post Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    "Build oasdiff/oasdiff-action/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b",
  ]) {
    assert.equal(failureTime(makeJob("unit tests · 1/4", setupStep)), 0, setupStep);
  }
  assert.equal(
    failureTime(makeJob("unit tests · 1/4", "Test（vitest 纯单测）")),
    Date.parse(TIME),
  );
  assert.equal(
    failureTime(makeJob("unit tests · 1/4", "Test（vitest 纯单测）", "timed_out", "timed_out")),
    Date.parse(TIME),
  );
  assert.equal(
    failureTime(makeJob("unit tests · 1/4", "Test（vitest 纯单测）", "failure", "cancelled")),
    Date.parse(TIME),
  );
  assert.equal(
    failureTime(makeJob(AGGREGATE_JOB_NAME, "Fail closed when any parallel build or test lane did not succeed")),
    0,
  );
  assert.throws(
    () => failureTime(makeJob("unit tests · 1/4", "Unknown setup")),
    /unclassified/i,
  );
  assert.throws(
    () => failureTime({ name: "unit tests · 1/4", conclusion: "failure", steps: [] }),
    /unclassified/i,
  );
  assert.equal(
    failureTime({ ...makeJob("unit tests · 1/4", "Test（vitest 纯单测）"), conclusion: "cancelled" }),
    Date.parse(TIME),
  );
});

test("every non-aggregator step in ci.yml is classified in SETUP_STEPS or REQUIRED_STEPS without overlap", async () => {
  for (const step of SETUP_STEPS) {
    assert.ok(!REQUIRED_STEPS.has(step), `step overlaps SETUP and REQUIRED: ${step}`);
  }
  const ciText = await readFile(
    new URL(".github/workflows/ci.yml", repositoryRoot),
    "utf8",
  );
  const lines = ciText.split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.notEqual(jobsStart, -1);

  let currentJobId = null;
  let inSteps = false;
  let pendingStep = null;
  const checkPending = () => {
    if (!pendingStep || currentJobId === "build-test") {
      pendingStep = null;
      return;
    }
    const runtimeName =
      pendingStep.name ??
      (pendingStep.uses ? `Run ${pendingStep.uses}` : null);
    assert.ok(runtimeName, `step in ${currentJobId} has neither name nor uses`);
    assert.ok(
      SETUP_STEPS.has(runtimeName) || REQUIRED_STEPS.has(runtimeName),
      `ci.yml job ${currentJobId} step "${runtimeName}" must be registered in SETUP_STEPS or REQUIRED_STEPS`,
    );
    pendingStep = null;
  };

  for (let i = jobsStart + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && !/^\s/.test(line)) break;
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*$/);
    if (jobMatch) {
      checkPending();
      currentJobId = jobMatch[1];
      inSteps = false;
      continue;
    }
    const propMatch = line.match(/^ {4}([A-Za-z0-9_-]+):/);
    if (propMatch) {
      checkPending();
      inSteps = propMatch[1] === "steps";
      continue;
    }
    if (!inSteps) continue;
    const itemMatch = line.match(/^ {6}-\s*(name|uses|id):\s*(.+?)\s*$/);
    if (itemMatch) {
      checkPending();
      const [, key, raw] = itemMatch;
      const cleaned = raw.replace(/\s+#.*$/, "").trim();
      pendingStep = { [key]: cleaned };
      continue;
    }
    if (pendingStep) {
      const subMatch = line.match(/^ {8}(name|uses):\s*(.+?)\s*$/);
      if (subMatch) {
        const [, key, raw] = subMatch;
        pendingStep[key] = raw.replace(/\s+#.*$/, "").trim();
      }
    }
  }
  checkPending();
});

test("approval must still be present on this head and strictly later than the failure", () => {
  const label = { name: "ci-test-rerun-approved" };
  const pr = { head: { sha: "head" }, labels: [label] };
  const event = {
    label,
    event: "labeled",
    actor: { login: "owner" },
    created_at: "2026-11-29T01:00:01Z",
  };
  for (const [pull, events] of [
    [pr, []],
    [pr, [{ ...event, created_at: TIME }]],
    [pr, [event, { ...event, event: "unlabeled" }]],
    [{ ...pr, labels: [] }, [event]],
    [{ ...pr, head: { sha: "old" } }, [event]],
  ]) {
    assert.throws(() =>
      approvalAfterFailure(pull, events, "head", Date.parse(TIME)),
    );
  }
  assert.equal(
    approvalAfterFailure(pr, [event], "head", Date.parse(TIME)),
    "owner",
  );
});

test("reads previous runs and each attempt even on the first attempt of a different run", () => {
  const current = {
    id: 3,
    run_attempt: 1,
    workflow_id: 7,
    head_sha: "head",
    run_number: 12,
    path: ".github/workflows/ci.yml",
  };
  const priorFailed = {
    ...current,
    id: 1,
    run_attempt: 2,
    run_number: 10,
    status: "completed",
    conclusion: "success",
  };
  const priorCancelledEmpty = {
    ...current,
    id: 2,
    run_attempt: 1,
    run_number: 11,
    status: "completed",
    conclusion: "cancelled",
  };
  const shard = "db tests · isolated 1/2";
  const routes = new Map([
    ["actions/runs/3", current],
    ["actions/workflows/7/runs?head_sha=head", [priorFailed, priorCancelledEmpty, current]],
    [
      "actions/runs/1/attempts/1/jobs",
      [makeJob(shard, "Isolated DB tests（self-provisioned pgvector）")],
    ],
    [
      "actions/runs/1/attempts/2/jobs",
      [{ name: shard, conclusion: "success", steps: [] }],
    ],
    ["actions/runs/2/attempts/1/jobs", []],
    [
      "actions/runs/3/attempts/1/jobs",
      [
        { name: "unit tests · 1/4", conclusion: "success", steps: [] },
        { name: "build · typecheck · test", status: "in_progress", conclusion: null, steps: [] },
      ],
    ],
  ]);
  const get = (path) => {
    assert.ok(routes.has(path), path);
    return routes.get(path);
  };
  const history = readHistory(get, 3, 1, "head");
  assert.equal(history.latestFailure, Date.parse(TIME));
  assert.equal(history.currentJobs.get("unit tests · 1/4"), "success");

  routes.set("actions/workflows/7/runs?head_sha=head", [priorFailed]);
  assert.throws(() => readHistory(get, 3, 1, "head"), /missing current run/i);
});
