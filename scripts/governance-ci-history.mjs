#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const AGGREGATE_JOB_NAME = "build · typecheck · test";
export const OPTIONAL_NON_PR_JOBS = Object.freeze(new Set(["main buildcache"]));
export const RERUN_APPROVAL_LABEL = "ci-test-rerun-approved";
export const BREAKING_WAIVER_LABEL = "breaking-change-approved";
export const BREAKING_STEP_NAME = "oasdiff breaking（事件基线）";
export const SCOPE_KEYS = Object.freeze([
  "run_code",
  "run_db_tests",
  "run_oci",
  "run_visual",
  "run_temporal_go",
]);

export const SETUP_STEPS = Object.freeze(
  new Set([
    "Set up job",
    "Complete job",
    "Initialize containers",
    "Stop containers",
    "Checkout",
    "Post Checkout",
    "Install (frozen lockfile)",
    "Pre-pull pgvector image（platform-signed-revocation 使用 --pull=never）",
    "Refresh runtime OCI buildcache",
    "Refresh manufacturer MinIO buildcache",
    "Build oasdiff/oasdiff-action/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b",
    "Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "Post Run actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1",
    "Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    "Post Run actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1",
    "Run pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413",
    "Post Run pnpm/action-setup@ea17c68df8912ef543352723c149a84f56e3d413",
  ]),
);

export const REQUIRED_STEPS = Object.freeze(
  new Set([
    "Detect heavy-gate inputs（renderer visual · Temporal server · OCI runtime）",
    "ADR-003 platform_shared boundary & Outbox PG NOTIFY wakeup on PostgreSQL",
    "API Postgres suite coverage gate（G15）",
    "Build API",
    "Build API（部分单测读取 apps/api/dist 产物）",
    "Build and inspect immutable OCI runtime",
    "Build 契约包（@global/api 依赖其 dist d.ts，DQ-1）",
    "Build（nest build = tsc 全量类型检查）",
    "ContractGraph extractor tests and deterministic full-repository gate",
    "DB test manifest spec",
    "Development candidate trust and conservative budget contracts",
    "Discovery company materialization activation on PostgreSQL",
    "Discovery run pool cap on PostgreSQL",
    "Docs freshness spec",
    "Docs governance（structure · links · status · evidence）",
    "Docs-only fast path（契约面未变化）",
    "Drift check（提交的 openapi.json 必须与代码一致且被跟踪）",
    "Export OpenAPI（code-first 单一真值）",
    "Fail closed when any parallel build or test lane did not succeed",
    "Fail closed when renderer scope evaluation did not succeed",
    "File and complexity budget gate（G9）",
    "Generate and verify API build attestation",
    "Generic operation artifact subject RLS on PostgreSQL",
    "Governance tables read-only for app_user on PostgreSQL",
    "Isolated DB tests（self-provisioned pgvector）",
    "Lint（eslint flat config，typescript-eslint）",
    "Manufacturer HTML producer, Broker, PostgreSQL and MinIO contract",
    "Market candidate generation controlled protocol on PostgreSQL",
    "Market candidate persistence and feedback on PostgreSQL",
    "Memory control transaction tests",
    "Migrate service database",
    "Migration integrity gate（G2）",
    "Module dependency boundary gate（G16）",
    "Native Temporal reader server（verified modules · offline race · build）",
    "Platform schedule config internal_db Kill Switch & ACL on PostgreSQL",
    "Prisma drift gate（datamodel ⇄ migrations，基线允许清单）",
    "Prisma generate",
    "Prisma generate（build/test 依赖 @prisma/client 类型）",
    "Prisma generate（multilingual smoke 依赖 apps/api/dist 类型）",
    "Prisma generate（test 依赖 @prisma/client 类型）",
    "Publish breaking comparison report",
    "RLS catalog gate（G5）",
    "Raw SQL parameter types on PostgreSQL",
    "Raw source company-site policy on PostgreSQL",
    "Read immutable base contract",
    "Record breaking change approval",
    "Renderer contract tests",
    "Renderer fixture Astro build matrix",
    "Renderer multilingual smoke build",
    "Renderer qualified component visual regression（375 · 768 · 1440）",
    "Renderer read-only OCI smoke",
    "Run-event seq advisory lock on PostgreSQL",
    "Runtime lease principal PostgreSQL permissions",
    "Sanctions operator refresh on PostgreSQL",
    "Service-backed DB tests",
    "Site Builder isolated zero-dispatch evaluation boundary",
    "Spectral lint（error 级即失败）",
    "Suppression lock Prisma PostgreSQL semantics",
    "Test（vitest 纯单测）",
    "Unsafe raw SQL gate（G17）",
    "Validate scope outputs",
    "Verify build and test steps left the tree clean",
    "Verify unit tests left the tree clean",
    "Worker fail-closed runtime smoke",
    "app_user table privileges on PostgreSQL",
    "oasdiff breaking（事件基线）",
  ]),
);

const DB_SHARD_NAMES = Object.freeze([
  "db tests · service Postgres",
  "db tests · isolated 1/2",
  "db tests · isolated 2/2",
]);

export function validateWorkflowStepClassification(ciText) {
  for (const step of SETUP_STEPS) {
    assert.ok(
      !REQUIRED_STEPS.has(step),
      `step overlaps SETUP_STEPS and REQUIRED_STEPS: ${step}`,
    );
  }
  const lines = String(ciText ?? "").split(/\r?\n/);
  const jobsStart = lines.findIndex((line) => /^jobs:\s*$/.test(line));
  assert.notEqual(jobsStart, -1, "ci.yml missing jobs: block");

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
    if (pendingStep.uses) {
      if (pendingStep.uses.startsWith("oasdiff/oasdiff-action/")) {
        const buildName = `Build ${pendingStep.uses}`;
        assert.ok(
          SETUP_STEPS.has(buildName),
          `ci.yml Docker action step in ${currentJobId} must register "${buildName}" in SETUP_STEPS`,
        );
      }
      if (
        pendingStep.uses.startsWith("actions/checkout@") ||
        pendingStep.uses.startsWith("actions/setup-node@") ||
        pendingStep.uses.startsWith("pnpm/action-setup@")
      ) {
        const postName = pendingStep.name
          ? `Post ${pendingStep.name}`
          : `Post Run ${pendingStep.uses}`;
        assert.ok(
          SETUP_STEPS.has(postName),
          `ci.yml post-action step "${postName}" in ${currentJobId} must be registered in SETUP_STEPS`,
        );
      }
    }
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
      pendingStep = { [key]: raw.replace(/\s+#.*$/, "").trim() };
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
}

export function failureBreakdown(job) {
  if (job.name === AGGREGATE_JOB_NAME) {
    return { requiredFailure: 0, breakingFailure: 0 };
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const failed = steps.filter(
    (step) => step.conclusion === "failure" || step.conclusion === "timed_out",
  );
  let requiredFailure = 0;
  let breakingFailure = 0;

  if (failed.length === 0) {
    if (["success", "skipped", "cancelled"].includes(job.conclusion)) {
      return { requiredFailure: 0, breakingFailure: 0 };
    }
    // Job-level timeout can mark the running step cancelled while job.conclusion is failure/timed_out.
    const timedOutCancelled = steps.filter(
      (step) => step.conclusion === "cancelled" && !SETUP_STEPS.has(step.name),
    );
    assert.ok(
      timedOutCancelled.length > 0,
      `unclassified job failure (${job.conclusion}) in ${job.name}`,
    );
    for (const step of timedOutCancelled) {
      assert.ok(
        REQUIRED_STEPS.has(step.name),
        `unclassified cancelled step ${step.name} in ${job.name}`,
      );
      const time = Date.parse(step.completed_at ?? job.completed_at);
      assert.ok(Number.isFinite(time), "missing failure completion time");
      if (step.name === BREAKING_STEP_NAME) {
        breakingFailure = Math.max(breakingFailure, time);
      } else {
        requiredFailure = Math.max(requiredFailure, time);
      }
    }
    return { requiredFailure, breakingFailure };
  }

  for (const step of failed) {
    if (SETUP_STEPS.has(step.name)) continue;
    assert.ok(
      REQUIRED_STEPS.has(step.name),
      `unclassified failing step ${step.name} in ${job.name}`,
    );
    const time = Date.parse(step.completed_at);
    assert.ok(Number.isFinite(time), "missing failure completion time");
    if (step.name === BREAKING_STEP_NAME) {
      breakingFailure = Math.max(breakingFailure, time);
    } else {
      requiredFailure = Math.max(requiredFailure, time);
    }
  }
  return { requiredFailure, breakingFailure };
}

export function failureTime(job) {
  const { requiredFailure, breakingFailure } = failureBreakdown(job);
  return Math.max(requiredFailure, breakingFailure);
}

export function labelApprovalAfter(pr, events, sha, labelName, failure) {
  const latest = events
    .filter(
      (event) =>
        event?.label?.name === labelName &&
        ["labeled", "unlabeled"].includes(event.event),
    )
    .at(-1);
  assert.ok(
    pr?.head?.sha === sha &&
      Array.isArray(pr?.labels) &&
      pr.labels.some((item) => item?.name === labelName) &&
      latest?.event === "labeled" &&
      typeof latest.actor?.login === "string" &&
      latest.actor.login.length > 0 &&
      Date.parse(latest.created_at) > failure,
    `${labelName} must remain present on ${sha} and be applied strictly after the latest failed step`,
  );
  return latest.actor.login;
}

export function approvalAfterFailure(pr, events, sha, failure) {
  return labelApprovalAfter(pr, events, sha, RERUN_APPROVAL_LABEL, failure);
}

export function resolvePriorFailureWaiver(pr, events, sha, history) {
  const reqFail = history.latestFailure ?? 0;
  const brkFail = history.latestBreakingFailure ?? 0;
  const overallLatest = Math.max(reqFail, brkFail);
  if (overallLatest === 0) return null;

  const hasRerunLabel =
    Array.isArray(pr?.labels) &&
    pr.labels.some((item) => item?.name === RERUN_APPROVAL_LABEL);
  if (hasRerunLabel || reqFail > 0) {
    const actor = labelApprovalAfter(
      pr,
      events,
      sha,
      RERUN_APPROVAL_LABEL,
      overallLatest,
    );
    return `${RERUN_APPROVAL_LABEL} by @${actor}`;
  }

  // Only oasdiff breaking failed in an earlier run/attempt and contracts now passed:
  // a post-failure breaking-change-approved label on this exact head waives it.
  const actor = labelApprovalAfter(
    pr,
    events,
    sha,
    BREAKING_WAIVER_LABEL,
    brkFail,
  );
  return `${BREAKING_WAIVER_LABEL} by @${actor}`;
}

export function parseScopeOutputs(rawScopes, dbScopeEnv) {
  assert.ok(
    typeof rawScopes === "string" && rawScopes.trim().length > 0,
    "missing SCOPE_OUTPUTS JSON",
  );
  let parsed;
  try {
    parsed = JSON.parse(rawScopes);
  } catch {
    assert.fail("invalid SCOPE_OUTPUTS JSON");
  }
  assert.ok(parsed && typeof parsed === "object" && !Array.isArray(parsed), "SCOPE_OUTPUTS must be an object");
  const normalized = {};
  for (const key of SCOPE_KEYS) {
    const val = parsed[key];
    assert.ok(
      val === "true" || val === "false",
      `invalid scope boolean ${key}=${String(val)}`,
    );
    normalized[key] = val;
  }
  if (dbScopeEnv !== undefined) {
    assert.equal(
      normalized.run_db_tests,
      dbScopeEnv,
      `DB_SCOPE (${dbScopeEnv}) does not match SCOPE_OUTPUTS.run_db_tests (${normalized.run_db_tests})`,
    );
  }
  return normalized;
}

function expectedLeafStepPlan(scopes, eventName) {
  for (const key of SCOPE_KEYS) {
    assert.ok(
      scopes?.[key] === "true" || scopes?.[key] === "false",
      `invalid scope boolean ${key}=${String(scopes?.[key])}`,
    );
  }
  const hasBaseDiff = eventName === "pull_request" || eventName === "push";
  const plan = new Map([
    [
      "renderer visual scope",
      [
        "Detect heavy-gate inputs（renderer visual · Temporal server · OCI runtime）",
        "Validate scope outputs",
      ],
    ],
    [
      "build · lint · attestation",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        "Docs governance（structure · links · status · evidence）",
        ...(scopes.run_code === "true"
          ? [
              "Lint（eslint flat config，typescript-eslint）",
              "Build 契约包（@global/api 依赖其 dist d.ts，DQ-1）",
              "Build（nest build = tsc 全量类型检查）",
              "Site Builder isolated zero-dispatch evaluation boundary",
              "Generate and verify API build attestation",
            ]
          : []),
        "Verify build and test steps left the tree clean",
      ],
    ],
    ...[1, 2, 3, 4].map((shard) => [
      `unit tests · ${shard}/4`,
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_code === "true"
          ? ["Test（vitest 纯单测）", "Verify unit tests left the tree clean"]
          : []),
      ],
    ]),
    [
      "postgres semantics · permissions",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_db_tests === "true"
          ? [
              "Prisma drift gate（datamodel ⇄ migrations，基线允许清单）",
              "Migration integrity gate（G2）",
              "RLS catalog gate（G5）",
            ]
          : []),
        ...(scopes.run_code === "true"
          ? [
              "Runtime lease principal PostgreSQL permissions",
              "Raw SQL parameter types on PostgreSQL",
              "app_user table privileges on PostgreSQL",
            ]
          : []),
      ],
    ],
    [
      "postgres disposable · activation & pool cap",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_code === "true"
          ? [
              "Discovery company materialization activation on PostgreSQL",
              "Discovery run pool cap on PostgreSQL",
            ]
          : []),
      ],
    ],
    [
      "manufacturer HTML · MinIO",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_code === "true"
          ? ["Manufacturer HTML producer, Broker, PostgreSQL and MinIO contract"]
          : []),
      ],
    ],
    [
      "OCI runtime image · smokes",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_oci === "true"
          ? [
              "Build and inspect immutable OCI runtime",
              "Worker fail-closed runtime smoke",
              "Renderer read-only OCI smoke",
            ]
          : []),
      ],
    ],
    [
      "renderer visual · qualified",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        "Renderer contract tests",
        ...(scopes.run_visual === "true"
          ? [
              "Renderer fixture Astro build matrix",
              "Renderer qualified component visual regression（375 · 768 · 1440）",
              "Renderer multilingual smoke build",
            ]
          : []),
      ],
    ],
    [
      "temporal reader · Go race",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_temporal_go === "true"
          ? ["Native Temporal reader server（verified modules · offline race · build）"]
          : []),
      ],
    ],
    [
      "contracts · drift · lint · breaking",
      [
        "Fail closed when renderer scope evaluation did not succeed",
        ...(scopes.run_code === "false"
          ? ["Docs-only fast path（契约面未变化）"]
          : [
              "Export OpenAPI（code-first 单一真值）",
              "Drift check（提交的 openapi.json 必须与代码一致且被跟踪）",
              "Spectral lint（error 级即失败）",
            ]),
        ...(hasBaseDiff
          ? [
              "Read immutable base contract",
              ...(scopes.run_code === "true"
                ? [
                    "oasdiff breaking（事件基线）",
                    "Publish breaking comparison report",
                  ]
                : []),
            ]
          : []),
      ],
    ],
  ]);

  if (scopes.run_db_tests === "true") {
    plan.set("db tests · service Postgres", [
      "Fail closed when renderer scope evaluation did not succeed",
      "DB test manifest spec",
      "Docs freshness spec",
      "Service-backed DB tests",
    ]);
    for (const shard of [1, 2]) {
      plan.set(`db tests · isolated ${shard}/2`, [
        "Fail closed when renderer scope evaluation did not succeed",
        "Isolated DB tests（self-provisioned pgvector）",
      ]);
    }
  }

  return plan;
}

export function verifyReceipts(receipts, scopes, eventName = "pull_request") {
  assert.ok(receipts instanceof Map, "receipts must be a Map");
  const plan = expectedLeafStepPlan(scopes, eventName);
  const dbShardSet = new Set(DB_SHARD_NAMES);

  for (const name of receipts.keys()) {
    if (name === AGGREGATE_JOB_NAME) continue;
    if (OPTIONAL_NON_PR_JOBS.has(name)) {
      assert.notEqual(
        eventName,
        "pull_request",
        `unexpected non-PR job ${name} in pull_request run`,
      );
      continue;
    }
    assert.ok(
      plan.has(name) || dbShardSet.has(name),
      `unexpected job receipt in run: ${name}`,
    );
  }

  if (scopes.run_db_tests === "false") {
    for (const dbName of DB_SHARD_NAMES) {
      const dbJob = receipts.get(dbName);
      assert.ok(
        dbJob === undefined || dbJob.conclusion === "skipped",
        `unexpected non-skipped DB job ${dbName}=${dbJob?.conclusion} when run_db_tests=false`,
      );
    }
  }

  for (const [jobName, requiredStepNames] of plan.entries()) {
    const job = receipts.get(jobName);
    assert.ok(
      job && job.conclusion === "success",
      `missing successful receipt for ${jobName} (got ${job?.conclusion})`,
    );
    const steps = Array.isArray(job.steps) ? job.steps : [];
    const stepByName = new Map();
    for (const step of steps) {
      if (typeof step?.name === "string") {
        stepByName.set(step.name, step);
      }
    }
    for (const stepName of requiredStepNames) {
      const step = stepByName.get(stepName);
      assert.ok(
        step && step.conclusion === "success",
        `required step "${stepName}" in "${jobName}" must execute with conclusion=success (got ${step?.conclusion})`,
      );
    }
  }
}

export function readHistory(get, id, attempt, sha) {
  const run = get(`actions/runs/${id}`);
  assert.ok(
    run.path === ".github/workflows/ci.yml" &&
      run.head_sha === sha &&
      run.run_attempt === attempt,
    "current workflow run metadata mismatch",
  );
  const runs = get(
    `actions/workflows/${run.workflow_id}/runs?head_sha=${sha}`,
    "workflow_runs",
  );
  assert.ok(
    runs.some((candidate) => candidate.id === id && candidate.run_attempt === attempt),
    "missing current run in workflow history",
  );
  let latestFailure = 0;
  let latestBreakingFailure = 0;
  const currentJobs = new Map();
  const currentReceipts = new Map();
  for (const candidate of runs) {
    assert.ok(
      candidate.head_sha === sha &&
        candidate.workflow_id === run.workflow_id &&
        Number.isSafeInteger(candidate.run_attempt) &&
        candidate.run_attempt >= 1,
      "invalid workflow run entry in history",
    );
    if (candidate.id !== id && candidate.status !== "completed") {
      const sameTriggerEvent =
        !candidate.event || !run.event || candidate.event === run.event;
      assert.ok(
        !sameTriggerEvent || candidate.id < id,
        `current run ${id} is superseded by newer unfinished workflow run ${candidate.id}`,
      );
    }
    for (let n = 1; n <= candidate.run_attempt; n += 1) {
      const jobs = get(
        `actions/runs/${candidate.id}/attempts/${n}/jobs`,
        "jobs",
      );
      const isCurrentAttempt = candidate.id === id && n === attempt;
      const mayBeQueuedCancelledEmpty =
        !isCurrentAttempt &&
        (candidate.conclusion === "cancelled" ||
          candidate.status !== "completed" ||
          n < candidate.run_attempt);
      assert.ok(
        jobs.length > 0 || mayBeQueuedCancelledEmpty,
        `missing job history for run ${candidate.id} attempt ${n}`,
      );
      const seenInAttempt = new Set();
      for (const job of jobs) {
        assert.ok(
          typeof job?.name === "string" && job.name.length > 0,
          `job entry missing name in run ${candidate.id} attempt ${n}`,
        );
        assert.ok(
          !seenInAttempt.has(job.name),
          `duplicate job name ${job.name} in run ${candidate.id} attempt ${n}`,
        );
        seenInAttempt.add(job.name);

        if (candidate.id === id) {
          if (n < attempt) {
            const { requiredFailure, breakingFailure } = failureBreakdown(job);
            latestFailure = Math.max(latestFailure, requiredFailure);
            latestBreakingFailure = Math.max(latestBreakingFailure, breakingFailure);
          }
          if (job.name !== AGGREGATE_JOB_NAME) {
            currentJobs.set(job.name, job.conclusion);
            currentReceipts.set(job.name, job);
          }
          continue;
        }
        const { requiredFailure, breakingFailure } = failureBreakdown(job);
        latestFailure = Math.max(latestFailure, requiredFailure);
        latestBreakingFailure = Math.max(latestBreakingFailure, breakingFailure);
      }
    }
  }
  return { latestFailure, latestBreakingFailure, currentJobs, currentReceipts };
}

function main(env) {
  const get = (path, key) => {
    const paged = Boolean(key);
    const suffix = paged ? `${path.includes("?") ? "&" : "?"}per_page=100` : "";
    const args = [
      "api",
      ...(paged ? ["--paginate", "--slurp"] : []),
      `repos/${env.GITHUB_REPOSITORY}/${path}${suffix}`,
    ];
    const data = JSON.parse(
      execFileSync("gh", args, {
        encoding: "utf8",
        maxBuffer: 64 * 1024 * 1024,
      }),
    );
    if (!paged) return data;
    if (key === "timeline") return data.flat();
    const rows = data.flatMap((page) => page[key]);
    assert.ok(
      rows.length === data[0].total_count &&
        new Set(rows.map((row) => row.id)).size === rows.length,
      "incomplete API pagination",
    );
    return rows;
  };

  assert.ok(
    env.DB_SCOPE === "true" || env.DB_SCOPE === "false",
    `invalid DB_SCOPE: ${env.DB_SCOPE}`,
  );
  const scopes = parseScopeOutputs(env.SCOPE_OUTPUTS, env.DB_SCOPE);
  const eventName = env.EVENT_NAME || "pull_request";
  const history = readHistory(
    get,
    Number(env.GITHUB_RUN_ID),
    Number(env.GITHUB_RUN_ATTEMPT),
    env.HEAD_SHA,
  );
  verifyReceipts(history.currentReceipts, scopes, eventName);

  const overallFailure = Math.max(
    history.latestFailure,
    history.latestBreakingFailure,
  );
  let message = `No earlier required test failure for ${env.HEAD_SHA}`;
  if (overallFailure > 0) {
    assert.ok(
      env.PR_NUMBER,
      "previous required test failure on non-PR run cannot be waived",
    );
    const events = get(`issues/${env.PR_NUMBER}/timeline`, "timeline");
    const waiverSummary = resolvePriorFailureWaiver(
      get(`pulls/${env.PR_NUMBER}`),
      events,
      env.HEAD_SHA,
      history,
    );
    message = `${waiverSummary} for ${env.HEAD_SHA}, last failure ${new Date(overallFailure).toISOString()}`;
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env);
}
