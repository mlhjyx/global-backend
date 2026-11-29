#!/usr/bin/env node
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

export const AGGREGATE_JOB_NAME = "build · typecheck · test";
export const RERUN_APPROVAL_LABEL = "ci-test-rerun-approved";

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

export function failureTime(job) {
  if (job.name === AGGREGATE_JOB_NAME) return 0; // Reports leaf failures; never a test.
  const steps = Array.isArray(job.steps) ? job.steps : [];
  const failed = steps.filter(
    (step) => step.conclusion === "failure" || step.conclusion === "timed_out",
  );
  if (failed.length === 0) {
    if (["success", "skipped", "cancelled"].includes(job.conclusion)) {
      return 0;
    }
    // Job-level timeout can mark the running step cancelled while job.conclusion is failure/timed_out.
    const timedOutCancelled = steps.filter(
      (step) => step.conclusion === "cancelled" && !SETUP_STEPS.has(step.name),
    );
    assert.ok(
      timedOutCancelled.length > 0,
      `unclassified job failure (${job.conclusion}) in ${job.name}`,
    );
    let timeoutLast = 0;
    for (const step of timedOutCancelled) {
      assert.ok(
        REQUIRED_STEPS.has(step.name),
        `unclassified cancelled step ${step.name} in ${job.name}`,
      );
      const time = Date.parse(step.completed_at ?? job.completed_at);
      assert.ok(Number.isFinite(time), "missing failure completion time");
      timeoutLast = Math.max(timeoutLast, time);
    }
    return timeoutLast;
  }

  let last = 0;
  for (const step of failed) {
    if (SETUP_STEPS.has(step.name)) continue;
    assert.ok(
      REQUIRED_STEPS.has(step.name),
      `unclassified failing step ${step.name} in ${job.name}`,
    );
    const time = Date.parse(step.completed_at);
    assert.ok(Number.isFinite(time), "missing failure completion time");
    last = Math.max(last, time);
  }
  return last;
}

export function approvalAfterFailure(pr, events, sha, failure) {
  const latest = events
    .filter(
      (event) =>
        event?.label?.name === RERUN_APPROVAL_LABEL &&
        ["labeled", "unlabeled"].includes(event.event),
    )
    .at(-1);
  assert.ok(
    pr?.head?.sha === sha &&
      Array.isArray(pr?.labels) &&
      pr.labels.some((item) => item?.name === RERUN_APPROVAL_LABEL) &&
      latest?.event === "labeled" &&
      typeof latest.actor?.login === "string" &&
      latest.actor.login.length > 0 &&
      Date.parse(latest.created_at) > failure,
    `${RERUN_APPROVAL_LABEL} must remain present on ${sha} and be applied strictly after the latest failed required step`,
  );
  return latest.actor.login;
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
  const currentJobs = new Map();
  for (const candidate of runs) {
    assert.ok(
      candidate.head_sha === sha &&
        candidate.workflow_id === run.workflow_id &&
        Number.isSafeInteger(candidate.run_attempt) &&
        candidate.run_attempt >= 1,
      "invalid workflow run entry in history",
    );
    assert.ok(
      candidate.id === id || candidate.status === "completed",
      "another workflow run for this head is unfinished",
    );
    for (let n = 1; n <= candidate.run_attempt; n += 1) {
      const jobs = get(
        `actions/runs/${candidate.id}/attempts/${n}/jobs`,
        "jobs",
      );
      const isCancelledPriorRun =
        candidate.id !== id && candidate.conclusion === "cancelled";
      assert.ok(
        jobs.length > 0 || isCancelledPriorRun,
        `missing job history for run ${candidate.id} attempt ${n}`,
      );
      for (const job of jobs) {
        if (candidate.id === id && n === attempt) {
          currentJobs.set(job.name, job.conclusion);
          continue;
        }
        latestFailure = Math.max(latestFailure, failureTime(job));
      }
    }
  }
  return { latestFailure, currentJobs };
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
  const { latestFailure, currentJobs } = readHistory(
    get,
    Number(env.GITHUB_RUN_ID),
    Number(env.GITHUB_RUN_ATTEMPT),
    env.HEAD_SHA,
  );
  const expected = Array.from(
    { length: 4 },
    (_, index) => `unit tests · ${index + 1}/4`,
  );
  const dbShards = [
    "db tests · service Postgres",
    "db tests · isolated 1/2",
    "db tests · isolated 2/2",
  ];
  if (env.DB_SCOPE === "true") {
    expected.push(...dbShards);
  } else {
    for (const name of dbShards) {
      const state = currentJobs.get(name);
      assert.ok(
        state === undefined || state === "skipped",
        `unexpected non-skipped DB job ${name}=${state} when DB_SCOPE=false`,
      );
    }
  }
  for (const name of expected) {
    assert.equal(
      currentJobs.get(name),
      "success",
      `missing successful receipt for ${name}`,
    );
  }

  let message = `No earlier required test failure for ${env.HEAD_SHA}`;
  if (latestFailure > 0) {
    assert.ok(
      env.PR_NUMBER,
      "previous required test failure on non-PR run cannot be waived",
    );
    const events = get(`issues/${env.PR_NUMBER}/timeline`, "timeline");
    const actor = approvalAfterFailure(
      get(`pulls/${env.PR_NUMBER}`),
      events,
      env.HEAD_SHA,
      latestFailure,
    );
    message = `${RERUN_APPROVAL_LABEL} by @${actor} for ${env.HEAD_SHA}, last failure ${new Date(latestFailure).toISOString()}`;
  }
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${message}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main(process.env);
}
