import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as ciHistory from "./governance-ci-history.mjs";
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

function fullScopes(overrides = {}) {
  return {
    run_code: "true",
    run_db_tests: "true",
    run_oci: "true",
    run_visual: "true",
    run_temporal_go: "true",
    ...overrides,
  };
}

function makeHealthyLeafJobs(scopes = fullScopes(), eventName = "pull_request") {
  const okStep = (name) => ({ name, conclusion: "success", completed_at: TIME });
  const skipStep = (name) => ({ name, conclusion: "skipped", completed_at: TIME });
  const jobs = [
    {
      name: "renderer visual scope",
      conclusion: "success",
      steps: [
        okStep("Detect heavy-gate inputs（renderer visual · Temporal server · OCI runtime）"),
        okStep("Validate scope outputs"),
      ],
    },
    {
      name: "build · lint · attestation",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        okStep("Docs governance（structure · links · status · evidence）"),
        ...(scopes.run_code === "true"
          ? [
              okStep("Lint（eslint flat config，typescript-eslint）"),
              okStep("Build 契约包（@global/api 依赖其 dist d.ts，DQ-1）"),
              okStep("Build（nest build = tsc 全量类型检查）"),
              okStep("Site Builder isolated zero-dispatch evaluation boundary"),
              okStep("Generate and verify API build attestation"),
            ]
          : [skipStep("Build（nest build = tsc 全量类型检查）")]),
        okStep("Verify build and test steps left the tree clean"),
      ],
    },
    ...[1, 2, 3, 4].map((n) => ({
      name: `unit tests · ${n}/4`,
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_code === "true"
          ? [okStep("Test（vitest 纯单测）"), okStep("Verify unit tests left the tree clean")]
          : [skipStep("Test（vitest 纯单测）")]),
      ],
    })),
    {
      name: "postgres semantics · permissions",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_db_tests === "true"
          ? [
              okStep("Prisma drift gate（datamodel ⇄ migrations，基线允许清单）"),
              okStep("Migration integrity gate（G2）"),
              okStep("RLS catalog gate（G5）"),
            ]
          : [skipStep("RLS catalog gate（G5）")]),
        ...(scopes.run_code === "true"
          ? [
              okStep("Runtime lease principal PostgreSQL permissions"),
              okStep("Raw SQL parameter types on PostgreSQL"),
              okStep("app_user table privileges on PostgreSQL"),
            ]
          : []),
      ],
    },
    {
      name: "postgres disposable · activation & pool cap",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_code === "true"
          ? [
              okStep("Discovery company materialization activation on PostgreSQL"),
              okStep("Discovery run pool cap on PostgreSQL"),
            ]
          : []),
      ],
    },
    {
      name: "manufacturer HTML · MinIO",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_code === "true"
          ? [okStep("Manufacturer HTML producer, Broker, PostgreSQL and MinIO contract")]
          : []),
      ],
    },
    {
      name: "OCI runtime image · smokes",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_oci === "true"
          ? [
              okStep("Build and inspect immutable OCI runtime"),
              okStep("Worker fail-closed runtime smoke"),
              okStep("Renderer read-only OCI smoke"),
            ]
          : [skipStep("Build and inspect immutable OCI runtime")]),
      ],
    },
    {
      name: "renderer visual · qualified",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        okStep("Renderer contract tests"),
        ...(scopes.run_visual === "true"
          ? [
              okStep("Renderer fixture Astro build matrix"),
              okStep("Renderer qualified component visual regression（375 · 768 · 1440）"),
              okStep("Renderer multilingual smoke build"),
            ]
          : [skipStep("Renderer qualified component visual regression（375 · 768 · 1440）")]),
      ],
    },
    {
      name: "temporal reader · Go race",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_temporal_go === "true"
          ? [okStep("Native Temporal reader server（verified modules · offline race · build）")]
          : [skipStep("Native Temporal reader server（verified modules · offline race · build）")]),
      ],
    },
    {
      name: "contracts · drift · lint · breaking",
      conclusion: "success",
      steps: [
        okStep("Fail closed when renderer scope evaluation did not succeed"),
        ...(scopes.run_code === "false"
          ? [okStep("Docs-only fast path（契约面未变化）")]
          : [
              okStep("Export OpenAPI（code-first 单一真值）"),
              okStep("Drift check（提交的 openapi.json 必须与代码一致且被跟踪）"),
              okStep("Spectral lint（error 级即失败）"),
            ]),
        ...(["pull_request", "push"].includes(eventName)
          ? [
              okStep("Read immutable base contract"),
              ...(scopes.run_code === "true"
                ? [
                    okStep("oasdiff breaking（事件基线）"),
                    okStep("Publish breaking comparison report"),
                  ]
                : []),
            ]
          : []),
      ],
    },
  ];
  if (scopes.run_db_tests === "true") {
    jobs.push(
      {
        name: "db tests · service Postgres",
        conclusion: "success",
        steps: [
          okStep("Fail closed when renderer scope evaluation did not succeed"),
          okStep("DB test manifest spec"),
          okStep("Docs freshness spec"),
          okStep("Service-backed DB tests"),
        ],
      },
      ...[1, 2].map((n) => ({
        name: `db tests · isolated ${n}/2`,
        conclusion: "success",
        steps: [
          okStep("Fail closed when renderer scope evaluation did not succeed"),
          okStep("Isolated DB tests（self-provisioned pgvector）"),
        ],
      })),
    );
  } else {
    jobs.push({
      name: "db tests · service Postgres",
      conclusion: "skipped",
      steps: [],
    });
  }
  return jobs;
}

test("partial rerun inherits earlier succeeded shards in the same run but never across runs", () => {
  const scopes = fullScopes();
  const baseLeaves = makeHealthyLeafJobs(scopes);
  const unit4Success = baseLeaves.find((j) => j.name === "unit tests · 4/4");
  const attempt1Jobs = baseLeaves.map((job) =>
    job.name === "unit tests · 4/4"
      ? makeJob("unit tests · 4/4", "Install (frozen lockfile)")
      : job,
  );
  // Attempt 2 is a partial rerun ("Re-run failed jobs"): only unit 4/4 and aggregate ran.
  const attempt2Jobs = [
    unit4Success,
    { name: AGGREGATE_JOB_NAME, status: "in_progress", conclusion: null, steps: [] },
  ];

  const runMeta = {
    id: 10,
    run_attempt: 2,
    workflow_id: 7,
    head_sha: "head",
    path: ".github/workflows/ci.yml",
  };
  const routes = new Map([
    ["actions/runs/10", runMeta],
    ["actions/workflows/7/runs?head_sha=head", [runMeta]],
    ["actions/runs/10/attempts/1/jobs", attempt1Jobs],
    ["actions/runs/10/attempts/2/jobs", attempt2Jobs],
  ]);
  const get = (path) => {
    assert.ok(routes.has(path), `unexpected API route: ${path}`);
    return routes.get(path);
  };

  const history = readHistory(get, 10, 2, "head");
  assert.equal(history.latestFailure, 0);
  // Earlier succeeded shards from attempt 1 of the SAME run must remain present.
  for (const n of [1, 2, 3, 4]) {
    assert.equal(history.currentJobs.get(`unit tests · ${n}/4`), "success");
  }
  assert.equal(typeof ciHistory.verifyReceipts, "function");
  ciHistory.verifyReceipts(history.currentReceipts, scopes, "pull_request");

  // If attempt 1 failed in a REQUIRED test step, partial rerun still records latestFailure > 0.
  const reqFailAttempt1 = baseLeaves.map((job) =>
    job.name === "unit tests · 4/4"
      ? makeJob("unit tests · 4/4", "Test（vitest 纯单测）")
      : job,
  );
  routes.set("actions/runs/10/attempts/1/jobs", reqFailAttempt1);
  const reqFailHistory = readHistory(get, 10, 2, "head");
  assert.equal(reqFailHistory.latestFailure, Date.parse(TIME));

  // Missing shard across both attempts must fail verifyReceipts.
  const missingUnit3 = attempt1Jobs.filter((j) => j.name !== "unit tests · 3/4");
  routes.set("actions/runs/10/attempts/1/jobs", missingUnit3);
  const incompleteHistory = readHistory(get, 10, 2, "head");
  assert.throws(
    () => ciHistory.verifyReceipts(incompleteHistory.currentReceipts, scopes, "pull_request"),
    /unit tests · 3\/4/,
  );

  // Cross-run isolation: a new run (id=11, attempt=1) with only unit 4/4 cannot borrow shards from run 10.
  const priorCompleted = { ...runMeta, status: "completed", conclusion: "failure" };
  const newRun = { ...runMeta, id: 11, run_attempt: 1 };
  const crossRunRoutes = new Map([
    ["actions/runs/11", newRun],
    ["actions/workflows/7/runs?head_sha=head", [priorCompleted, newRun]],
    ["actions/runs/10/attempts/1/jobs", attempt1Jobs],
    ["actions/runs/10/attempts/2/jobs", attempt2Jobs],
    ["actions/runs/11/attempts/1/jobs", attempt2Jobs],
  ]);
  const crossHistory = readHistory(
    (p) => crossRunRoutes.get(p),
    11,
    1,
    "head",
  );
  assert.equal(crossHistory.currentJobs.get("unit tests · 1/4"), undefined);
  assert.throws(
    () => ciHistory.verifyReceipts(crossHistory.currentReceipts, scopes, "pull_request"),
    /missing successful receipt/,
  );
});

test("verifyReceipts enforces key step execution, DB scope rules, uniqueness, and rejects extra shards", () => {
  assert.equal(typeof ciHistory.verifyReceipts, "function");
  const toMap = (jobs) => new Map(jobs.map((j) => [j.name, j]));

  // Clean full scope and docs-only scope both pass.
  ciHistory.verifyReceipts(toMap(makeHealthyLeafJobs(fullScopes())), fullScopes(), "pull_request");
  const docsScopes = fullScopes({
    run_code: "false",
    run_db_tests: "false",
    run_oci: "false",
    run_visual: "false",
    run_temporal_go: "false",
  });
  ciHistory.verifyReceipts(toMap(makeHealthyLeafJobs(docsScopes)), docsScopes, "pull_request");

  // Job conclusion=success with skipped key test step must fail closed (M2).
  for (const [jobName, stepName, scopePatch] of [
    ["unit tests · 2/4", "Test（vitest 纯单测）", {}],
    ["db tests · service Postgres", "Service-backed DB tests", {}],
    ["db tests · isolated 1/2", "Isolated DB tests（self-provisioned pgvector）", {}],
    ["db tests · isolated 2/2", "Isolated DB tests（self-provisioned pgvector）", {}],
    ["OCI runtime image · smokes", "Build and inspect immutable OCI runtime", {}],
    ["renderer visual · qualified", "Renderer qualified component visual regression（375 · 768 · 1440）", {}],
    ["temporal reader · Go race", "Native Temporal reader server（verified modules · offline race · build）", {}],
    ["contracts · drift · lint · breaking", "oasdiff breaking（事件基线）", {}],
  ]) {
    const sc = fullScopes(scopePatch);
    const jobs = makeHealthyLeafJobs(sc).map((j) =>
      j.name === jobName
        ? {
            ...j,
            conclusion: "success",
            steps: j.steps.map((s) =>
              s.name === stepName ? { ...s, conclusion: "skipped" } : s,
            ),
          }
        : j,
    );
    assert.throws(
      () => ciHistory.verifyReceipts(toMap(jobs), sc, "pull_request"),
      new RegExp(stepName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")),
      `skipped step ${stepName} in ${jobName} must fail`,
    );
  }

  // DB leaves: failure, cancelled, missing, or skipped under run_db_tests=true all fail.
  for (const dbLeaf of [
    "db tests · service Postgres",
    "db tests · isolated 1/2",
    "db tests · isolated 2/2",
  ]) {
    for (const badConclusion of ["failure", "cancelled", "skipped"]) {
      const jobs = makeHealthyLeafJobs(fullScopes()).map((j) =>
        j.name === dbLeaf ? { ...j, conclusion: badConclusion } : j,
      );
      assert.throws(() => ciHistory.verifyReceipts(toMap(jobs), fullScopes(), "pull_request"));
    }
    const missingDb = makeHealthyLeafJobs(fullScopes()).filter((j) => j.name !== dbLeaf);
    assert.throws(() => ciHistory.verifyReceipts(toMap(missingDb), fullScopes(), "pull_request"));
  }

  // Unexpected extra shard job is rejected.
  const withExtra = [
    ...makeHealthyLeafJobs(fullScopes()),
    { name: "unit tests · 5/4", conclusion: "success", steps: [] },
  ];
  assert.throws(
    () => ciHistory.verifyReceipts(toMap(withExtra), fullScopes(), "pull_request"),
    /unexpected job/i,
  );

  // Duplicate job name in the same attempt is rejected by readHistory.
  const dupRun = {
    id: 20,
    run_attempt: 1,
    workflow_id: 7,
    head_sha: "head",
    path: ".github/workflows/ci.yml",
  };
  const dupJobs = makeHealthyLeafJobs(fullScopes());
  dupJobs.push(dupJobs[0]);
  const dupRoutes = new Map([
    ["actions/runs/20", dupRun],
    ["actions/workflows/7/runs?head_sha=head", [dupRun]],
    ["actions/runs/20/attempts/1/jobs", dupJobs],
  ]);
  assert.throws(
    () => readHistory((p) => dupRoutes.get(p), 20, 1, "head"),
    /duplicate job name/i,
  );
});

test("workflow step classification rejects any unclassified step or derived Build/Post action step and allows breaking-change-approved to waive prior oasdiff-only failure", async () => {
  assert.equal(typeof ciHistory.validateWorkflowStepClassification, "function");
  const ciText = await readFile(
    new URL(".github/workflows/ci.yml", repositoryRoot),
    "utf8",
  );
  ciHistory.validateWorkflowStepClassification(ciText);

  assert.throws(
    () =>
      ciHistory.validateWorkflowStepClassification(
        ciText.replace(
          "      - name: Docs governance（structure · links · status · evidence）\n",
          "      - name: Unclassified synthetic step\n        run: echo nope\n      - name: Docs governance（structure · links · status · evidence）\n",
        ),
      ),
    /Unclassified synthetic step/,
  );
  assert.throws(
    () =>
      ciHistory.validateWorkflowStepClassification(
        ciText.replace(
          "uses: oasdiff/oasdiff-action/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b",
          "uses: oasdiff/oasdiff-action/breaking@1111111111111111111111111111111111111111",
        ),
      ),
    /Build oasdiff\/oasdiff-action\/breaking@1111111111111111111111111111111111111111/,
  );

  // Prior run failed ONLY in oasdiff breaking; owner adds breaking-change-approved on the same head_sha -> rerun passes without ci-test-rerun-approved.
  const scopes = fullScopes();
  const priorRun = {
    id: 30,
    run_attempt: 1,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    status: "completed",
    conclusion: "failure",
    path: ".github/workflows/ci.yml",
  };
  const currentRun = {
    id: 31,
    run_attempt: 1,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    path: ".github/workflows/ci.yml",
  };
  const priorJobs = makeHealthyLeafJobs(scopes).map((j) =>
    j.name === "contracts · drift · lint · breaking"
      ? makeJob("contracts · drift · lint · breaking", "oasdiff breaking（事件基线）")
      : j,
  );
  const routes = new Map([
    ["actions/runs/31", currentRun],
    ["actions/workflows/7/runs?head_sha=head", [priorRun, currentRun]],
    ["actions/runs/30/attempts/1/jobs", priorJobs],
    ["actions/runs/31/attempts/1/jobs", makeHealthyLeafJobs(scopes)],
  ]);
  const history = readHistory((p) => routes.get(p), 31, 1, "head");
  assert.equal(history.latestFailure, 0);
  assert.equal(history.latestBreakingFailure, Date.parse(TIME));
  assert.equal(typeof ciHistory.resolvePriorFailureWaiver, "function");
  assert.equal(
    ciHistory.resolvePriorFailureWaiver(
      { head: { sha: "head" }, labels: [{ name: "breaking-change-approved" }] },
      [
        {
          label: { name: "breaking-change-approved" },
          event: "labeled",
          actor: { login: "owner" },
          created_at: "2026-11-29T01:00:05Z",
        },
      ],
      "head",
      history,
    ),
    "breaking-change-approved by @owner",
  );
  // Pre-applied breaking label before the failure must still throw.
  assert.throws(() =>
    ciHistory.resolvePriorFailureWaiver(
      { head: { sha: "head" }, labels: [{ name: "breaking-change-approved" }] },
      [
        {
          label: { name: "breaking-change-approved" },
          event: "labeled",
          actor: { login: "owner" },
          created_at: "2026-11-29T00:59:59Z",
        },
      ],
      "head",
      history,
    ),
  );
});

test("concurrent and queued-cancelled runs/attempts (edited/labeled/schedule) never poison same-head history", () => {
  const scopes = fullScopes();
  // 1) Earlier PR run 40 is still cancelling (in_progress, 0 jobs or cancelled jobs) when edited/labeled run 41 evaluates;
  // 2) Prior multi-attempt run 39 had attempt 1 queued-cancelled (0 jobs) and attempt 2 completed with setup-only failure;
  // 3) Current run 41 itself had attempt 1 queued-cancelled (0 jobs) and attempt 2 healthy!
  const run39 = {
    id: 39,
    run_attempt: 2,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    status: "completed",
    conclusion: "failure",
    path: ".github/workflows/ci.yml",
  };
  const run40Cancelling = {
    id: 40,
    run_attempt: 1,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    status: "in_progress",
    conclusion: null,
    path: ".github/workflows/ci.yml",
  };
  const run41Current = {
    id: 41,
    run_attempt: 2,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    path: ".github/workflows/ci.yml",
  };
  const run42Schedule = {
    id: 42,
    run_attempt: 1,
    workflow_id: 7,
    event: "schedule",
    head_sha: "head",
    status: "queued",
    conclusion: null,
    path: ".github/workflows/ci.yml",
  };
  const routes = new Map([
    ["actions/runs/41", run41Current],
    [
      "actions/workflows/7/runs?head_sha=head",
      [run39, run40Cancelling, run41Current, run42Schedule],
    ],
    ["actions/runs/39/attempts/1/jobs", []],
    [
      "actions/runs/39/attempts/2/jobs",
      [makeJob("unit tests · 1/4", "Install (frozen lockfile)")],
    ],
    ["actions/runs/40/attempts/1/jobs", []],
    ["actions/runs/41/attempts/1/jobs", []],
    ["actions/runs/41/attempts/2/jobs", makeHealthyLeafJobs(scopes)],
    ["actions/runs/42/attempts/1/jobs", []],
  ]);
  const history = readHistory((p) => routes.get(p), 41, 2, "head");
  assert.equal(history.latestFailure, 0);
  assert.equal(history.latestBreakingFailure ?? 0, 0);
  ciHistory.verifyReceipts(history.currentReceipts, scopes, "pull_request");

  // Conversely, if a NEWER same-event PR run (id=43 > 41) is unfinished, run 41 is superseded and must fail closed.
  const run43Newer = {
    id: 43,
    run_attempt: 1,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    status: "in_progress",
    conclusion: null,
    path: ".github/workflows/ci.yml",
  };
  routes.set("actions/workflows/7/runs?head_sha=head", [run41Current, run43Newer]);
  routes.set("actions/runs/43/attempts/1/jobs", []);
  assert.throws(
    () => readHistory((p) => routes.get(p), 41, 2, "head"),
    /superseded|unfinished/i,
  );
});
