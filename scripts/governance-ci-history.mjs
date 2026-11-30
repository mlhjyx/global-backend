#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const AGGREGATE_JOB_NAME = "build · typecheck · test";
export const SCOPE_JOB_NAME = "renderer visual scope";
export const SCOPE_GUARD_STEP_NAME =
  "Fail closed when renderer scope evaluation did not succeed";
export const OPTIONAL_NON_PR_JOBS = Object.freeze(new Set(["main buildcache"]));
export const RERUN_APPROVAL_LABEL = "ci-test-rerun-approved";
export const BREAKING_WAIVER_LABEL = "breaking-change-approved";
export const BREAKING_STEP_NAMES = new Set([
  "oasdiff breaking（事件基线）",
  "oasdiff breaking（SaaS 消费面）",
  "Report and enforce SaaS consumer compatibility",
]);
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
    "Prepare SaaS consumer comparison and producer diff（每个 PR）",
    "Prisma drift gate（datamodel ⇄ migrations，基线允许清单）",
    "Prisma generate",
    "Prisma generate（build/test 依赖 @prisma/client 类型）",
    "Prisma generate（multilingual smoke 依赖 apps/api/dist 类型）",
    "Prisma generate（test 依赖 @prisma/client 类型）",
    "Publish breaking comparison report",
    "RLS catalog gate（G5）",
    "Raw SQL parameter types on PostgreSQL",
    "Raw source company-site policy on PostgreSQL",
    "Read SaaS migration approval",
    "Read immutable base contract",
    "Record breaking change approval",
    "Report and enforce SaaS consumer compatibility",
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
    "Upload producer contract diff（每个 PR）",
    "Validate scope outputs",
    "Verify build and test steps left the tree clean",
    "Verify unit tests left the tree clean",
    "Worker fail-closed runtime smoke",
    "app_user table privileges on PostgreSQL",
    "oasdiff breaking（SaaS 消费面）",
    "oasdiff breaking（SaaS 消费面已获批豁免）",
    "oasdiff breaking（事件基线）",
    "oasdiff breaking（已获批豁免比较）",
  ]),
);

export const REQUIRED_CURRENT_JOBS = Object.freeze([
  "renderer visual scope",
  "build · lint · attestation",
  "unit tests · 1/4",
  "unit tests · 2/4",
  "unit tests · 3/4",
  "unit tests · 4/4",
  "postgres semantics · permissions",
  "postgres disposable · activation & pool cap",
  "manufacturer HTML · MinIO",
  "OCI runtime image · smokes",
  "renderer visual · qualified",
  "temporal reader · Go race",
  "contracts · drift · lint · breaking",
]);

const DB_SHARD_NAMES = Object.freeze([
  "db tests · service Postgres",
  "db tests · isolated 1/2",
  "db tests · isolated 2/2",
]);

const UNEXPANDED_DB_MATRIX_NAME = "db tests · isolated ${{ matrix.shard }}/2";
const UNEXPANDED_UNIT_MATRIX_NAME = "unit tests · ${{ matrix.shard }}/4";

function cleanStepScalar(raw) {
  const trimmed = String(raw ?? "")
    .replace(/\s+#.*$/, "")
    .trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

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
  const applyField = (target, key, rawValue) => {
    const val = cleanStepScalar(rawValue);
    if (key === "name" && val) {
      target.name = val;
    } else if (key === "uses" && val) {
      target.uses = val;
    } else if (key === "run") {
      target.hasRun = true;
      target.runHint = val;
    }
  };

  const checkPending = () => {
    if (!pendingStep || currentJobId === "build-test") {
      pendingStep = null;
      return;
    }
    if (pendingStep.hasRun && !pendingStep.name) {
      assert.fail(
        `ci.yml job ${currentJobId} has an unnamed run step (${pendingStep.runHint || "<multiline>"}); give it an explicit name and register it in SETUP_STEPS or REQUIRED_STEPS`,
      );
    }
    const runtimeName =
      pendingStep.name ??
      (pendingStep.uses ? `Run ${pendingStep.uses}` : null);
    assert.ok(
      runtimeName,
      `step in ${currentJobId} has neither name nor uses`,
    );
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
    if (line && !/^\s/.test(line) && !line.startsWith("#")) break;
    if (/^\s*#/.test(line)) continue;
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
    const itemMatch = line.match(/^ {6}-\s*([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
    if (itemMatch) {
      checkPending();
      pendingStep = { name: null, uses: null, hasRun: false, runHint: "" };
      applyField(pendingStep, itemMatch[1], itemMatch[2]);
      continue;
    }
    if (pendingStep) {
      const subMatch = line.match(/^ {8}([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
      if (subMatch) {
        applyField(pendingStep, subMatch[1], subMatch[2]);
      }
    }
  }
  checkPending();
}

function hasZeroExecutedSteps(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  return steps.every((step) => step?.conclusion === "skipped");
}

// GitHub reports a job that hit `timeout-minutes` as conclusion "cancelled" in both the
// Jobs and Check Runs APIs; only the check-run annotations distinguish it from a manual or
// concurrency cancellation. Both carry "The operation was canceled."; a timeout adds this.
export const JOB_TIMEOUT_ANNOTATION = /has exceeded the maximum execution time/;

export function isTimeoutAnnotationSet(annotations) {
  assert.ok(Array.isArray(annotations), "check-run annotations must be an array");
  return annotations.some(
    (entry) => typeof entry?.message === "string" && JOB_TIMEOUT_ANNOTATION.test(entry.message),
  );
}

function startedCancelledSteps(steps) {
  return steps.filter(
    (step) =>
      step.conclusion === "cancelled" &&
      !SETUP_STEPS.has(step.name) &&
      typeof step.started_at === "string" &&
      step.started_at.length > 0,
  );
}

export function failureBreakdown(job, options = {}) {
  if (job.name === AGGREGATE_JOB_NAME) {
    return { requiredFailure: 0, breakingFailure: 0 };
  }
  const steps = Array.isArray(job.steps) ? job.steps : [];
  if (job.conclusion === "cancelled" && steps.length === 0) {
    return { requiredFailure: 0, breakingFailure: 0 };
  }
  const failed = steps.filter(
    (step) => step.conclusion === "failure" || step.conclusion === "timed_out",
  );
  let requiredFailure = 0;
  let breakingFailure = 0;

  if (failed.length === 0) {
    let timedOutCancelled;
    if (job.conclusion === "cancelled") {
      // A cancelled job whose executed step was interrupted may be a platform timeout,
      // which must not recover without a later rerun approval. Classify it from the
      // job's check-run annotations; without that evidence the history cannot be judged.
      const interrupted = startedCancelledSteps(steps);
      if (interrupted.length === 0) {
        return { requiredFailure: 0, breakingFailure: 0 };
      }
      assert.equal(
        typeof options.timedOut,
        "function",
        `cannot classify cancelled job ${job.name} without its check-run annotations`,
      );
      if (!options.timedOut(job)) {
        return { requiredFailure: 0, breakingFailure: 0 };
      }
      timedOutCancelled = interrupted;
    } else if (["success", "skipped"].includes(job.conclusion)) {
      return { requiredFailure: 0, breakingFailure: 0 };
    } else {
      // Job-level timeout can mark the running step cancelled while job.conclusion is failure/timed_out.
      timedOutCancelled = steps.filter(
        (step) => step.conclusion === "cancelled" && !SETUP_STEPS.has(step.name),
      );
    }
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
      if (BREAKING_STEP_NAMES.has(step.name)) {
        breakingFailure = Math.max(breakingFailure, time);
      } else {
        requiredFailure = Math.max(requiredFailure, time);
      }
    }
    return { requiredFailure, breakingFailure };
  }

  for (const step of failed) {
    if (SETUP_STEPS.has(step.name)) continue;
    // Concurrency cancellation race: if `renderer visual scope` itself was cancelled
    // without failing a step, a downstream job entering step 1 before workflow-wide
    // cancellation settles fails `SCOPE_GUARD_STEP_NAME` purely due to cancellation.
    if (
      options.scopeCancelled === true &&
      step.name === SCOPE_GUARD_STEP_NAME
    ) {
      continue;
    }
    assert.ok(
      REQUIRED_STEPS.has(step.name),
      `unclassified failing step ${step.name} in ${job.name}`,
    );
    const time = Date.parse(step.completed_at);
    assert.ok(Number.isFinite(time), "missing failure completion time");
    if (BREAKING_STEP_NAMES.has(step.name)) {
      breakingFailure = Math.max(breakingFailure, time);
    } else {
      requiredFailure = Math.max(requiredFailure, time);
    }
  }
  return { requiredFailure, breakingFailure };
}

export function failureTime(job, options = {}) {
  const { requiredFailure, breakingFailure } = failureBreakdown(job, options);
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

  // Only breaking checks failed in an earlier run/attempt and contracts now passed:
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
  assert.ok(
    parsed && typeof parsed === "object" && !Array.isArray(parsed),
    "SCOPE_OUTPUTS must be an object",
  );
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

/**
 * Verifies current-run logical job conclusions and matrix shard completeness
 * without reading per-step receipts from the Jobs API (per r2 M2/B2 disposition:
 * key step execution and >0 test count are enforced statically + inside leaf jobs).
 */
export function verifyReceipts(receipts, scopes, eventName = "pull_request") {
  assert.ok(receipts instanceof Map, "receipts must be a Map");
  for (const key of SCOPE_KEYS) {
    assert.ok(
      scopes?.[key] === "true" || scopes?.[key] === "false",
      `invalid scope boolean ${key}=${String(scopes?.[key])}`,
    );
  }

  const requiredSet = new Set(REQUIRED_CURRENT_JOBS);
  const dbShardSet = new Set(DB_SHARD_NAMES);

  for (const [name, job] of receipts.entries()) {
    if (name === AGGREGATE_JOB_NAME) continue;
    if (OPTIONAL_NON_PR_JOBS.has(name)) {
      if (eventName === "pull_request") {
        assert.ok(
          job?.conclusion === "skipped" && hasZeroExecutedSteps(job),
          `non-PR job ${name} must be skipped without executed steps in pull_request run (got conclusion=${job?.conclusion})`,
        );
      }
      continue;
    }
    if (name === UNEXPANDED_DB_MATRIX_NAME) {
      assert.ok(
        scopes.run_db_tests === "false" &&
          job?.conclusion === "skipped" &&
          hasZeroExecutedSteps(job),
        `unexpanded DB matrix record ${name}=${job?.conclusion} is only valid when run_db_tests=false`,
      );
      continue;
    }
    assert.ok(
      requiredSet.has(name) || dbShardSet.has(name),
      `unexpected job receipt in run: ${name}`,
    );
  }

  if (scopes.run_db_tests === "false") {
    for (const dbName of DB_SHARD_NAMES) {
      const dbJob = receipts.get(dbName);
      assert.ok(
        dbJob === undefined ||
          (dbJob.conclusion === "skipped" && hasZeroExecutedSteps(dbJob)),
        `unexpected non-skipped DB job ${dbName}=${dbJob?.conclusion} when run_db_tests=false`,
      );
    }
  } else {
    for (const dbName of DB_SHARD_NAMES) {
      const dbJob = receipts.get(dbName);
      assert.ok(
        dbJob && dbJob.conclusion === "success",
        `missing successful receipt for ${dbName} when run_db_tests=true (got ${dbJob?.conclusion})`,
      );
    }
  }

  for (const jobName of REQUIRED_CURRENT_JOBS) {
    const job = receipts.get(jobName);
    assert.ok(
      job && job.conclusion === "success",
      `missing successful receipt for ${jobName} (got ${job?.conclusion})`,
    );
  }
}

function isProvenCancelledAttempt(get, candidate, attemptNumber) {
  if (
    attemptNumber === candidate.run_attempt &&
    candidate.status === "completed" &&
    candidate.conclusion === "cancelled"
  ) {
    return true;
  }
  let attemptMeta;
  try {
    attemptMeta = get(`actions/runs/${candidate.id}/attempts/${attemptNumber}`);
  } catch {
    return false;
  }
  return (
    Boolean(attemptMeta) &&
    attemptMeta.id === candidate.id &&
    attemptMeta.run_attempt === attemptNumber &&
    attemptMeta.status === "completed" &&
    attemptMeta.conclusion === "cancelled"
  );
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
    runs.some(
      (candidate) => candidate.id === id && candidate.run_attempt === attempt,
    ),
    "missing current run in workflow history",
  );
  let latestFailure = 0;
  let latestBreakingFailure = 0;
  const currentJobs = new Map();
  const currentReceipts = new Map();
  const timedOut = (job) => {
    assert.ok(Number.isSafeInteger(job?.id), `cancelled job ${job?.name} has no check-run id`);
    return isTimeoutAnnotationSet(get(`check-runs/${job.id}/annotations?per_page=100`));
  };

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
      if (jobs.length === 0) {
        assert.ok(
          !isCurrentAttempt && isProvenCancelledAttempt(get, candidate, n),
          `missing job history without cancellation proof for run ${candidate.id} attempt ${n}`,
        );
        continue;
      }

      const scopeJob = jobs.find((job) => job?.name === SCOPE_JOB_NAME);
      const scopeCancelled =
        scopeJob?.conclusion === "cancelled" &&
        failureTime(scopeJob, { timedOut }) === 0;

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
            const { requiredFailure, breakingFailure } = failureBreakdown(job, {
              scopeCancelled,
              timedOut,
            });
            latestFailure = Math.max(latestFailure, requiredFailure);
            latestBreakingFailure = Math.max(
              latestBreakingFailure,
              breakingFailure,
            );
          }
          if (job.name !== AGGREGATE_JOB_NAME) {
            if (
              n < attempt &&
              (job.name === UNEXPANDED_DB_MATRIX_NAME ||
                job.name === UNEXPANDED_UNIT_MATRIX_NAME) &&
              job.conclusion === "cancelled" &&
              hasZeroExecutedSteps(job)
            ) {
              continue;
            }
            if (job.name.startsWith("db tests · isolated ") && job.name !== UNEXPANDED_DB_MATRIX_NAME) {
              currentJobs.delete(UNEXPANDED_DB_MATRIX_NAME);
              currentReceipts.delete(UNEXPANDED_DB_MATRIX_NAME);
            }
            if (job.name.startsWith("unit tests · ") && job.name !== UNEXPANDED_UNIT_MATRIX_NAME) {
              currentJobs.delete(UNEXPANDED_UNIT_MATRIX_NAME);
              currentReceipts.delete(UNEXPANDED_UNIT_MATRIX_NAME);
            }
            currentJobs.set(job.name, job.conclusion);
            currentReceipts.set(job.name, job);
          }
          continue;
        }
        const { requiredFailure, breakingFailure } = failureBreakdown(job, {
          scopeCancelled,
          timedOut,
        });
        latestFailure = Math.max(latestFailure, requiredFailure);
        latestBreakingFailure = Math.max(
          latestBreakingFailure,
          breakingFailure,
        );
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
