import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import * as ciHistory from "./governance-ci-history.mjs";
import {
  AGGREGATE_JOB_NAME,
  REQUIRED_CURRENT_JOBS,
  REQUIRED_STEPS,
  SETUP_STEPS,
  approvalAfterFailure,
  failureTime,
  isTimeoutAnnotationSet,
  readHistory,
  validateWorkflowStepClassification,
  verifyReceipts,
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

function docsScopes() {
  return fullScopes({
    run_code: "false",
    run_db_tests: "false",
    run_oci: "false",
    run_visual: "false",
    run_temporal_go: "false",
  });
}

function makeHealthyLeafJobs(scopes = fullScopes()) {
  const jobs = REQUIRED_CURRENT_JOBS.map((name) => ({
    name,
    conclusion: "success",
    steps: [],
  }));
  if (scopes.run_db_tests === "true") {
    jobs.push(
      { name: "db tests · service Postgres", conclusion: "success", steps: [] },
      { name: "db tests · isolated 1/2", conclusion: "success", steps: [] },
      { name: "db tests · isolated 2/2", conclusion: "success", steps: [] },
    );
  } else {
    jobs.push(
      { name: "db tests · service Postgres", conclusion: "skipped", steps: [] },
      {
        name: "db tests · isolated ${{ matrix.shard }}/2",
        conclusion: "skipped",
        steps: [],
      },
    );
  }
  jobs.push({ name: "main buildcache", conclusion: "skipped", steps: [] });
  return jobs;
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
  // Zero-step cancelled jobs (including unexpanded matrix placeholders) never count as failure evidence.
  assert.equal(
    failureTime({
      name: "db tests · isolated ${{ matrix.shard }}/2",
      conclusion: "cancelled",
      steps: [],
    }),
    0,
  );
});

test("SaaS contract failures remain required history failures", () => {
  for (const step of [
    "Prepare SaaS consumer comparison and producer diff（每个 PR）",
    "Read SaaS migration approval",
    "oasdiff breaking（SaaS 消费面）",
    "oasdiff breaking（SaaS 消费面已获批豁免）",
    "Report and enforce SaaS consumer compatibility",
    "Upload producer contract diff（每个 PR）",
  ]) {
    assert.equal(
      failureTime(makeJob("contracts · drift · lint · breaking", step)),
      Date.parse(TIME),
      step,
    );
  }
});

test("every non-aggregator step in ci.yml is classified in SETUP_STEPS or REQUIRED_STEPS and unnamed run steps are rejected", async () => {
  for (const step of SETUP_STEPS) {
    assert.ok(!REQUIRED_STEPS.has(step), `step overlaps SETUP and REQUIRED: ${step}`);
  }
  const ciText = await readFile(
    new URL(".github/workflows/ci.yml", repositoryRoot),
    "utf8",
  );
  validateWorkflowStepClassification(ciText);

  assert.throws(
    () =>
      validateWorkflowStepClassification(
        ciText.replace(
          "      - name: Docs governance（structure · links · status · evidence）\n",
          "      - name: Unclassified synthetic step\n        run: echo nope\n      - name: Docs governance（structure · links · status · evidence）\n",
        ),
      ),
    /Unclassified synthetic step/,
  );
  assert.throws(
    () =>
      validateWorkflowStepClassification(
        ciText.replace(
          "      - name: Docs governance（structure · links · status · evidence）\n",
          "      - run: echo unnamed-inline\n      - name: Docs governance（structure · links · status · evidence）\n",
        ),
      ),
    /unnamed run step/i,
  );
  assert.throws(
    () =>
      validateWorkflowStepClassification(
        ciText.replace(
          "      - name: Docs governance（structure · links · status · evidence）\n",
          "      - shell: bash\n        run: |\n          echo unnamed-multiline\n      - name: Docs governance（structure · links · status · evidence）\n",
        ),
      ),
    /unnamed run step/i,
  );
  assert.throws(
    () =>
      validateWorkflowStepClassification(
        ciText.replace(
          "uses: oasdiff/oasdiff-action/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b",
          "uses: oasdiff/oasdiff-action/breaking@1111111111111111111111111111111111111111",
        ),
      ),
    /Build oasdiff\/oasdiff-action\/breaking@1111111111111111111111111111111111111111/,
  );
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

test("partial rerun inherits earlier succeeded shards in the same run (including over cancelled unexpanded matrix placeholders) but never across runs", () => {
  const scopes = fullScopes();
  const baseLeaves = makeHealthyLeafJobs(scopes);
  const unit4Success = baseLeaves.find((j) => j.name === "unit tests · 4/4");
  const attempt1Jobs = baseLeaves.map((job) =>
    job.name === "unit tests · 4/4"
      ? makeJob("unit tests · 4/4", "Install (frozen lockfile)")
      : job,
  );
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
  for (const n of [1, 2, 3, 4]) {
    assert.equal(history.currentJobs.get(`unit tests · ${n}/4`), "success");
  }
  verifyReceipts(history.currentReceipts, scopes, "pull_request");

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
    () => verifyReceipts(incompleteHistory.currentReceipts, scopes, "pull_request"),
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
    () => verifyReceipts(crossHistory.currentReceipts, scopes, "pull_request"),
    /missing successful receipt/,
  );
});

test("B2 real GitHub Jobs API fixtures (run 46313277922 full PR & run 46309518366 docs PR) pass while executed PR buildcache and missing DB shards fail", async () => {
  const [run46313277922Raw, run46309518366Raw] = await Promise.all([
    readFile(
      new URL("scripts/fixtures/ci-history/run-46313277922-jobs.json", repositoryRoot),
      "utf8",
    ),
    readFile(
      new URL("scripts/fixtures/ci-history/run-46309518366-jobs.json", repositoryRoot),
      "utf8",
    ),
  ]);
  const fullPrJobs = JSON.parse(run46313277922Raw).jobs;
  const docsPrJobs = JSON.parse(run46309518366Raw).jobs;

  const toMap = (jobs) => new Map(jobs.map((j) => [j.name, j]));

  // 1) Real candidate PR run 46313277922 (contains `main buildcache = skipped`) must pass readHistory + verifyReceipts!
  const run1Meta = {
    id: 46313277922,
    run_attempt: 1,
    workflow_id: 308650093,
    event: "pull_request",
    head_sha: "bc1c54f91f72ae6272c7d78860e585e3e4631dec",
    path: ".github/workflows/ci.yml",
  };
  const routes1 = new Map([
    ["actions/runs/46313277922", run1Meta],
    ["actions/workflows/308650093/runs?head_sha=bc1c54f91f72ae6272c7d78860e585e3e4631dec", [run1Meta]],
    ["actions/runs/46313277922/attempts/1/jobs", fullPrJobs],
  ]);
  const hist1 = readHistory((p) => routes1.get(p), 46313277922, 1, run1Meta.head_sha);
  assert.equal(hist1.latestFailure, 0);
  verifyReceipts(hist1.currentReceipts, fullScopes(), "pull_request");

  // 2) Real docs PR run 46309518366 (contains `db tests · isolated ${{ matrix.shard }}/2 = skipped`) must pass!
  const run2Meta = {
    id: 46309518366,
    run_attempt: 1,
    workflow_id: 308650093,
    event: "pull_request",
    head_sha: "8dded8cce0c4d2ac84dd7dbc96fdd7874c94256b",
    path: ".github/workflows/ci.yml",
  };
  const routes2 = new Map([
    ["actions/runs/46309518366", run2Meta],
    ["actions/workflows/308650093/runs?head_sha=8dded8cce0c4d2ac84dd7dbc96fdd7874c94256b", [run2Meta]],
    ["actions/runs/46309518366/attempts/1/jobs", docsPrJobs],
  ]);
  const hist2 = readHistory((p) => routes2.get(p), 46309518366, 1, run2Meta.head_sha);
  assert.equal(hist2.latestFailure, 0);
  verifyReceipts(hist2.currentReceipts, docsScopes(), "pull_request");

  // 3) Negative: PR run where `main buildcache` actually executed (success, in_progress, or executed step) MUST fail!
  for (const executedBuildcache of [
    { name: "main buildcache", conclusion: "success", steps: [] },
    { name: "main buildcache", status: "in_progress", conclusion: null, steps: [] },
    {
      name: "main buildcache",
      conclusion: "skipped",
      steps: [{ name: "Refresh runtime OCI buildcache", conclusion: "success" }],
    },
  ]) {
    const tampered = fullPrJobs.map((j) =>
      j.name === "main buildcache" ? executedBuildcache : j,
    );
    assert.throws(
      () => verifyReceipts(toMap(tampered), fullScopes(), "pull_request"),
      /main buildcache/,
    );
  }

  // 4) Negative: DB enabled (`run_db_tests=true`) with unexpanded skipped matrix or missing real shard MUST fail!
  assert.throws(
    () => verifyReceipts(toMap(docsPrJobs), fullScopes(), "pull_request"),
    /unexpanded DB matrix|missing successful receipt/i,
  );
  for (const dbLeaf of [
    "db tests · service Postgres",
    "db tests · isolated 1/2",
    "db tests · isolated 2/2",
  ]) {
    for (const badConclusion of ["failure", "cancelled", "skipped"]) {
      const tampered = fullPrJobs.map((j) =>
        j.name === dbLeaf ? { ...j, conclusion: badConclusion } : j,
      );
      assert.throws(() => verifyReceipts(toMap(tampered), fullScopes(), "pull_request"));
    }
    const missing = fullPrJobs.filter((j) => j.name !== dbLeaf);
    assert.throws(() => verifyReceipts(toMap(missing), fullScopes(), "pull_request"));
  }

  // 5) Unexpected extra shard or duplicate job in same attempt is still rejected.
  assert.throws(
    () =>
      verifyReceipts(
        toMap([...fullPrJobs, { name: "unit tests · 5/4", conclusion: "success", steps: [] }]),
        fullScopes(),
        "pull_request",
      ),
    /unexpected job/i,
  );
  const dupRoutes = new Map([
    ["actions/runs/46313277922", run1Meta],
    ["actions/workflows/308650093/runs?head_sha=bc1c54f91f72ae6272c7d78860e585e3e4631dec", [run1Meta]],
    ["actions/runs/46313277922/attempts/1/jobs", [...fullPrJobs, fullPrJobs[0]]],
  ]);
  assert.throws(
    () => readHistory((p) => dupRoutes.get(p), 46313277922, 1, run1Meta.head_sha),
    /duplicate job name/i,
  );
});

test("breaking-change-approved waives prior oasdiff-only failure on the same head_sha", () => {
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

test("same-head reruns classify both SaaS breaking steps and still require approval for ordinary failures", () => {
  const approval = (name, created_at) => ({
    label: { name },
    event: "labeled",
    actor: { login: "owner" },
    created_at,
  });
  const breakingLabel = "breaking-change-approved";
  const rerunLabel = "ci-test-rerun-approved";
  const late = "2026-11-29T01:00:05Z";
  const early = "2026-11-29T00:59:59Z";
  const steps = [
    "oasdiff breaking（事件基线）",
    "oasdiff breaking（SaaS 消费面）",
    "Report and enforce SaaS consumer compatibility",
  ];

  function historyWithFailures(failedSteps) {
    const current = {
      id: 31,
      run_attempt: 1,
      workflow_id: 7,
      event: "pull_request",
      head_sha: "head",
      path: ".github/workflows/ci.yml",
    };
    const prior = {
      ...current,
      id: 30,
      status: "completed",
      conclusion: "failure",
    };
    const priorJobs = makeHealthyLeafJobs().map((job) =>
      job.name === "contracts · drift · lint · breaking"
        ? {
            ...job,
            conclusion: "failure",
            completed_at: TIME,
            steps: failedSteps.map((name) => ({
              name,
              conclusion: "failure",
              completed_at: TIME,
            })),
          }
        : job,
    );
    const routes = new Map([
      ["actions/runs/31", current],
      ["actions/workflows/7/runs?head_sha=head", [prior, current]],
      ["actions/runs/30/attempts/1/jobs", priorJobs],
      ["actions/runs/31/attempts/1/jobs", makeHealthyLeafJobs()],
    ]);
    return readHistory((path) => routes.get(path), 31, 1, "head");
  }

  const waiver = (history, ...events) =>
    ciHistory.resolvePriorFailureWaiver(
      { head: { sha: "head" }, labels: events.map(({ label }) => label) },
      events,
      "head",
      history,
    );
  for (const failed of [steps, ...steps.slice(1).map((step) => [step])]) {
    const history = historyWithFailures(failed);
    assert.equal(
      waiver(history, approval(breakingLabel, late)),
      breakingLabel + " by @owner",
    );
    assert.equal(history.latestFailure, 0);
    assert.equal(history.latestBreakingFailure, Date.parse(TIME));
    assert.throws(
      () => waiver(history),
      /breaking-change-approved must remain present/,
    );
    assert.throws(
      () => waiver(history, approval(breakingLabel, early)),
      /breaking-change-approved must remain present/,
    );
  }
  for (const ordinary of [
    "Prepare SaaS consumer comparison and producer diff（每个 PR）",
    "Read SaaS migration approval",
    "oasdiff breaking（SaaS 消费面已获批豁免）",
    "Upload producer contract diff（每个 PR）",
  ]) {
    const history = historyWithFailures([...steps, ordinary]);
    assert.equal(history.latestFailure, Date.parse(TIME));
    assert.throws(
      () => waiver(history, approval(breakingLabel, late)),
      /ci-test-rerun-approved must remain present/,
    );
    assert.equal(
      waiver(history, approval(rerunLabel, late)),
      rerunLabel + " by @owner",
    );
  }
});

test("empty job attempts require explicit API cancellation proof and concurrency-cancelled unexpanded matrix fixture does not poison same-head reruns", async () => {
  const scopes = fullScopes();
  const cancelledFixtureRaw = await readFile(
    new URL(
      "scripts/fixtures/ci-history/cancelled-unexpanded-matrix-jobs.json",
      repositoryRoot,
    ),
    "utf8",
  );
  const cancelledMatrixJobs = JSON.parse(cancelledFixtureRaw).jobs;

  // 1) Prior run 39 had attempt 1 queued-cancelled (0 jobs, proven via attempts/1 API) and attempt 2 setup-only failure;
  // 2) Prior run 40 was concurrency-cancelled with unexpanded matrix jobs (`steps: []`, `conclusion: "cancelled"`)
  //    and scope-cancellation guard cascade (gain-saas#281 pattern);
  // 3) Current run 41 had attempt 1 proven cancelled via attempts/1 API and attempt 2 healthy!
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
  const run40CancelledMatrix = {
    id: 40,
    run_attempt: 1,
    workflow_id: 7,
    event: "pull_request",
    head_sha: "head",
    status: "completed",
    conclusion: "cancelled",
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
  const routes = new Map([
    ["actions/runs/41", run41Current],
    [
      "actions/workflows/7/runs?head_sha=head",
      [run39, run40CancelledMatrix, run41Current],
    ],
    [
      "actions/runs/39/attempts/1",
      { id: 39, run_attempt: 1, status: "completed", conclusion: "cancelled" },
    ],
    ["actions/runs/39/attempts/1/jobs", []],
    [
      "actions/runs/39/attempts/2/jobs",
      [makeJob("unit tests · 1/4", "Install (frozen lockfile)")],
    ],
    ["actions/runs/40/attempts/1/jobs", cancelledMatrixJobs],
    [
      "actions/runs/41/attempts/1",
      { id: 41, run_attempt: 1, status: "completed", conclusion: "cancelled" },
    ],
    ["actions/runs/41/attempts/1/jobs", []],
    ["actions/runs/41/attempts/2/jobs", makeHealthyLeafJobs(scopes)],
  ]);

  const history = readHistory((p) => {
    if (!routes.has(p)) throw new Error(`missing route ${p}`);
    return routes.get(p);
  }, 41, 2, "head");
  assert.equal(history.latestFailure, 0);
  assert.equal(history.latestBreakingFailure ?? 0, 0);
  verifyReceipts(history.currentReceipts, scopes, "pull_request");

  // Negative A: empty prior attempt (`n < run_attempt`) WITHOUT API cancellation proof (missing route or conclusion=failure/null) MUST fail closed!
  for (const unprovedAttempt1 of [
    undefined,
    { id: 41, run_attempt: 1, status: "completed", conclusion: "failure" },
    { id: 41, run_attempt: 1, status: "in_progress", conclusion: null },
  ]) {
    const badRoutes = new Map(routes);
    if (unprovedAttempt1 === undefined) {
      badRoutes.delete("actions/runs/41/attempts/1");
    } else {
      badRoutes.set("actions/runs/41/attempts/1", unprovedAttempt1);
    }
    assert.throws(
      () =>
        readHistory(
          (p) => {
            if (!badRoutes.has(p)) throw new Error(`missing route ${p}`);
            return badRoutes.get(p);
          },
          41,
          2,
          "head",
        ),
      /cancellation proof/i,
    );
  }

  // Negative B: if `renderer visual scope` was NOT cancelled (e.g. skipped or succeeded), `Fail closed when renderer scope evaluation did not succeed` STILL counts as a required failure!
  const nonCancelledScopeJobs = [
    { name: "renderer visual scope", conclusion: "skipped", steps: [] },
    cancelledMatrixJobs.find((j) => j.name === "build · lint · attestation"),
  ];
  const nonCancelledRoutes = new Map(routes);
  nonCancelledRoutes.set("actions/runs/40/attempts/1/jobs", nonCancelledScopeJobs);
  const nonCancelledHist = readHistory(
    (p) => nonCancelledRoutes.get(p),
    41,
    2,
    "head",
  );
  assert.ok(nonCancelledHist.latestFailure > 0);

  // Negative C: newer unfinished same-event PR run supersedes current run and fails closed.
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
  assert.throws(
    () => readHistory((p) => routes.get(p), 41, 2, "head"),
    /superseded|unfinished/i,
  );
});

test("a platform timeout reported as a cancelled job still needs a later rerun approval", async () => {
  // Real check-run annotations from the P8 rehearsal timeout (#1200, job exceeded timeout-minutes).
  const timeoutAnnotations = JSON.parse(
    await readFile(new URL("./fixtures/ci-timeout-annotations-pr1200.json", import.meta.url), "utf8"),
  );
  const cancelAnnotations = [{ annotation_level: "failure", message: "The operation was canceled." }];
  assert.equal(isTimeoutAnnotationSet(timeoutAnnotations), true);
  assert.equal(isTimeoutAnnotationSet(cancelAnnotations), false);
  assert.throws(() => isTimeoutAnnotationSet(null), /annotations must be an array/);

  const interrupted = {
    id: 501,
    name: "db tests · service Postgres",
    conclusion: "cancelled",
    completed_at: TIME,
    steps: [
      { name: "Set up job", conclusion: "success", started_at: TIME, completed_at: TIME },
      {
        name: "Service-backed DB tests",
        conclusion: "cancelled",
        started_at: TIME,
        completed_at: TIME,
      },
    ],
  };
  // Without annotation evidence a cancelled job with an interrupted step cannot be judged.
  assert.throws(() => failureTime(interrupted), /cannot classify cancelled job/);
  assert.equal(failureTime(interrupted, { timedOut: () => true }), Date.parse(TIME));
  assert.equal(failureTime(interrupted, { timedOut: () => false }), 0);
  // A step that was cancelled before it started is not an interrupted execution.
  const neverStarted = {
    ...interrupted,
    steps: [{ name: "Service-backed DB tests", conclusion: "cancelled", completed_at: TIME }],
  };
  assert.equal(failureTime(neverStarted), 0);

  const current = {
    id: 9,
    run_attempt: 2,
    workflow_id: 7,
    head_sha: "head",
    run_number: 20,
    path: ".github/workflows/ci.yml",
  };
  const routes = new Map([
    ["actions/runs/9", current],
    ["actions/workflows/7/runs?head_sha=head", [current]],
    ["actions/runs/9/attempts/1/jobs", [interrupted]],
    [
      "actions/runs/9/attempts/2/jobs",
      [{ name: "db tests · service Postgres", conclusion: "success", steps: [] }],
    ],
    ["check-runs/501/annotations", timeoutAnnotations],
  ]);
  const get = (path) => {
    assert.ok(routes.has(path), path);
    return routes.get(path);
  };
  assert.equal(readHistory(get, 9, 2, "head").latestFailure, Date.parse(TIME));
  routes.set("check-runs/501/annotations", cancelAnnotations);
  assert.equal(readHistory(get, 9, 2, "head").latestFailure, 0);
  // (B-1) A failed setup or post step in the same timed-out job must not hide the timeout.
  routes.set("check-runs/501/annotations", timeoutAnnotations);
  interrupted.steps.push({
    name: "Post Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    conclusion: "failure",
    started_at: TIME,
    completed_at: TIME,
  });
  assert.equal(readHistory(get, 9, 2, "head").latestFailure, Date.parse(TIME));
  assert.equal(failureTime(interrupted, { timedOut: () => true }), Date.parse(TIME));
  interrupted.steps.pop();
  routes.delete("check-runs/501/annotations");
  assert.throws(() => readHistory(get, 9, 2, "head"), /check-runs\/501\/annotations/);
});
