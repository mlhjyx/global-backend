#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const AGGREGATE_JOB_NAME = "build · typecheck · test";
export const SCOPE_GUARD_STEP_NAME =
  "Fail closed when renderer scope evaluation did not succeed";
export const OPTIONAL_NON_PR_JOBS = Object.freeze(new Set(["main buildcache"]));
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

function hasZeroExecutedSteps(job) {
  const steps = Array.isArray(job?.steps) ? job.steps : [];
  return steps.every((step) => step?.conclusion === "skipped");
}

function latestBreakingFailureIn(job) {
  if (job.name !== "contracts · drift · lint · breaking") return 0;
  assert.ok(Array.isArray(job.steps), "missing historical contract steps");
  let latest = 0;
  for (const step of job.steps) {
    if (
      BREAKING_STEP_NAMES.has(step.name) &&
      ["failure", "timed_out"].includes(step.conclusion)
    ) {
      const time = Date.parse(step.completed_at);
      assert.ok(Number.isFinite(time), "missing contract failure completion time");
      latest = Math.max(latest, time);
    }
  }
  return latest;
}

function labelApprovalAfter(pr, events, sha, failure) {
  const labelName = BREAKING_WAIVER_LABEL;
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

export function resolvePriorFailureWaiver(pr, events, sha, history) {
  if (!history.latestBreakingFailure) return null;
  const actor = labelApprovalAfter(pr, events, sha, history.latestBreakingFailure);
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
      if (jobs.length === 0) {
        assert.ok(
          !isCurrentAttempt && isProvenCancelledAttempt(get, candidate, n),
          `missing job history without cancellation proof for run ${candidate.id} attempt ${n}`,
        );
        continue;
      }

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

        if (!isCurrentAttempt) {
          latestBreakingFailure = Math.max(latestBreakingFailure, latestBreakingFailureIn(job));
        }
        if (candidate.id === id) {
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
        }
      }
    }
  }
  return { latestBreakingFailure, currentJobs, currentReceipts };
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

  let message = `No earlier breaking contract failure for ${env.HEAD_SHA}`;
  if (history.latestBreakingFailure > 0) {
    assert.ok(
      env.PR_NUMBER,
      "previous breaking contract failure on non-PR run cannot be waived",
    );
    const events = get(`issues/${env.PR_NUMBER}/timeline`, "timeline");
    const waiverSummary = resolvePriorFailureWaiver(
      get(`pulls/${env.PR_NUMBER}`),
      events,
      env.HEAD_SHA,
      history,
    );
    message = `${waiverSummary} for ${env.HEAD_SHA}, last failure ${new Date(history.latestBreakingFailure).toISOString()}`;
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env);
}
