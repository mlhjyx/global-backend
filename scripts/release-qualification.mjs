import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  checkAuthorization,
  withSnapshot,
} from "./release-qualification-authorization.mjs";
export { checkAuthorization };
import { sourceIdentity } from "./temporal-native-publication.mjs";

const REPO = "mlhjyx/global-backend";
const MAIN_RULESET_ID = 18617745;
const CI = ".github/workflows/ci.yml";
const SHA = /^[0-9a-f]{40}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const TARGETS = new Map([
  ["runtime", ["ghcr.io/mlhjyx/global-backend", "publish-runtime-image.yml"]],
  [
    "temporal",
    [
      "ghcr.io/mlhjyx/global-temporal-platform",
      "publish-temporal-platform-image.yml",
    ],
  ],
]);

function requireFact(condition, message) {
  if (!condition) throw new Error(message);
}
function one(items, message) {
  requireFact(items.length === 1, message);
  return items[0];
}
function positiveId(id) {
  return Number.isSafeInteger(id) && id > 0;
}
function completed(item) {
  return item?.status === "completed" && item.conclusion === "success";
}

export function checkDispatch(dispatch, target, main) {
  requireFact(
    dispatch.repository === REPO &&
      dispatch.event === "workflow_dispatch" &&
      dispatch.ref === "refs/heads/main" &&
      SHA.test(target) &&
      SHA.test(main) &&
      dispatch.sha === main,
    "dispatch must be from this repository's current main",
  );
}

export function checkMainSuccessor(target, main, pulls) {
  requireFact(
    SHA.test(target) && SHA.test(main) && target !== main,
    "authorization requires a later main commit",
  );
  command("git", ["merge-base", "--is-ancestor", target, main]);
  const parents = command("git", ["show", "-s", "--format=%P", main]).trim();
  requireFact(SHA.test(parents), "expected a single-parent squash result");
  one(
    pulls.filter(
      (pr) =>
        pr.state === "closed" &&
        Number.isFinite(Date.parse(pr.merged_at)) &&
        pr.merge_commit_sha === main &&
        pr.base?.ref === "main" &&
        pr.base?.repo?.full_name === REPO &&
        SHA.test(pr.head?.sha) &&
        pr.head.sha !== main,
    ),
    "authorization commit must be a merged main PR result",
  );
}

function checkProtectedRules(rules, contexts) {
  assert.deepEqual(
    rules.map((rule) => rule.type).sort(),
    ["deletion", "non_fast_forward", "pull_request", "required_status_checks"],
    "unexpected main protection rules",
  );
  const pr = one(
    rules.filter((r) => r.type === "pull_request"),
    "expected one main PR rule",
  );
  assert.deepEqual(
    pr.parameters.allowed_merge_methods,
    ["squash"],
    "main must allow squash only",
  );
  const rule = one(
    rules.filter((r) => r.type === "required_status_checks"),
    "expected one main status rule",
  );
  requireFact(
    rule.parameters.strict_required_status_checks_policy === true,
    "wrong main strict policy",
  );
  const checks = rule.parameters.required_status_checks;
  requireFact(
    checks.every((c) => c.integration_id === 15368),
    "wrong required App",
  );
  assert.deepEqual(
    checks.map((c) => c.context).sort(),
    [...contexts].sort(),
    "required contexts differ",
  );
}

export function checkRules(effectiveRules, contexts, detail) {
  // Bind the detail response to the ruleset actually protecting main.
  requireFact(
    effectiveRules.length > 0 &&
      effectiveRules.every(
        (rule) =>
          rule.ruleset_id === MAIN_RULESET_ID &&
          rule.ruleset_source_type === "Repository" &&
          rule.ruleset_source === REPO,
      ),
    "main rules must all come from this repository's protect-main ruleset",
  );
  checkProtectedRules(effectiveRules, contexts);
  requireFact(
    detail.id === MAIN_RULESET_ID &&
      detail.source === REPO &&
      detail.source_type === "Repository" &&
      detail.target === "branch" &&
      detail.enforcement === "active",
    "wrong main ruleset detail",
  );
  checkProtectedRules(detail.rules, contexts);
  const bypassReason = "只读身份无法验证绕过名单（需具备写权限的可信来源）";
  requireFact(Array.isArray(detail.bypass_actors), bypassReason);
  requireFact(detail.bypass_actors.length === 0, "绕过名单非空");
}

export function checkRun(run, workflow, workflowId, sha, event = "push") {
  requireFact(
    completed(run) &&
      run.event === event &&
      (event === "push" ||
        (workflow === CI &&
          ["schedule", "workflow_dispatch"].includes(event))) &&
      run.head_branch === "main" &&
      run.head_sha === sha &&
      run.repository?.full_name === REPO &&
      run.head_repository?.full_name === REPO &&
      run.path === workflow &&
      run.workflow_id === workflowId &&
      positiveId(workflowId) &&
      positiveId(run.id) &&
      positiveId(run.run_attempt) &&
      positiveId(run.check_suite_id),
    "wrong push workflow, repository, SHA, attempt or conclusion",
  );
}

const AGGREGATE_JOB_NAME = "build · typecheck · test";
const AGGREGATE_STEP = "Require base checks and scoped results";
const LEAF_JOBS = [
  { name: "CI scope", steps: ["Select scoped checks"] },
  {
    name: "API build and contracts",
    steps: [
      "Install (frozen lockfile)",
      "Build contracts",
      "Prisma generate",
      "Build API (including typecheck)",
      "ESLint",
      "Unsafe raw SQL gate（G17）",
      "Export OpenAPI",
      "Check OpenAPI drift",
    ],
  },
  {
    name: "Database checks",
    scope: "run_db",
    steps: [
      "Install (frozen lockfile)",
      "Prisma generate",
      "Prisma drift gate",
      "Migration integrity gate（G2）",
      "RLS catalog gate（G5）",
    ],
  },
  {
    name: "Runtime image build and startup",
    scope: "run_oci",
    steps: [
      "Build and inspect immutable OCI runtime",
      "Worker fail-closed runtime smoke",
    ],
  },
  {
    name: "Temporal Go build",
    scope: "run_temporal_go",
    steps: ["Build Temporal server"],
  },
];
const SCOPE_KEYS = LEAF_JOBS.flatMap(({ scope }) => (scope ? [scope] : []));
const MAIN_CACHE_JOB = "main buildcache";

function parseScopeOutputs(json) {
  const outputs = JSON.parse(json);
  requireFact(
    outputs &&
      typeof outputs === "object" &&
      Object.keys(outputs).length === SCOPE_KEYS.length &&
      SCOPE_KEYS.every((key) => ["true", "false"].includes(outputs[key])),
    "invalid CI scope outputs",
  );
  return outputs;
}

export function requiredSteps(name) {
  switch (name) {
    case AGGREGATE_JOB_NAME:
      return [[AGGREGATE_STEP, "success"]];
    case "gitleaks 密钥扫描":
      return [
        ["Prepare trusted scanner policy", "success"],
        ["Gitleaks", "success"],
        [
          "Verify trusted scanner fails closed with comments disabled",
          "success",
        ],
      ];
    default:
      throw new Error("no execution policy for " + name);
  }
}

function checkSteps(job, steps) {
  for (const [name, conclusion] of steps) {
    const receipt = one(
      job.steps.filter((s) => s.name === name),
      "missing or ambiguous step " + name,
    );
    requireFact(
      receipt.status === "completed" && receipt.conclusion === conclusion,
      "wrong step conclusion " + name,
    );
  }
}

export function checkContext(name, run, jobs, checks, steps) {
  const job = one(
    jobs.filter((j) => j.name === name),
    "missing or ambiguous job " + name,
  );
  const check = one(
    checks.filter((c) => c.id === job.id),
    "missing or ambiguous check " + name,
  );
  const url =
    "https://github.com/" + REPO + "/actions/runs/" + run.id + "/job/" + job.id;
  requireFact(
    completed(job) &&
      job.run_id === run.id &&
      job.run_attempt === run.run_attempt &&
      job.head_sha === run.head_sha &&
      job.head_branch === "main" &&
      positiveId(job.id) &&
      completed(check) &&
      check.name === name &&
      check.app?.id === 15368 &&
      check.head_sha === run.head_sha &&
      check.check_suite?.id === run.check_suite_id &&
      check.details_url === url,
    "wrong attempt, App or check binding for " + name,
  );
  checkSteps(job, steps);
  return {
    name,
    conclusion: check.conclusion,
    run_id: check.id,
    url,
    attempt: run.run_attempt,
    scope_skipped: steps
      .filter(([, state]) => state === "skipped")
      .map(([step]) => step),
  };
}

function command(program, args, binary = false) {
  try {
    return execFileSync(program, args, {
      encoding: binary ? null : "utf8",
      timeout: 120000,
      stdio: ["ignore", "pipe", "pipe"],
      maxBuffer: 16 * 1024 * 1024,
    });
  } catch {
    throw new Error(program + " read failed: " + args.slice(0, 3).join(" "));
  }
}
function api(path, pages = false) {
  const args = ["api", "repos/" + REPO + "/" + path];
  if (pages) args.push("--paginate", "--slurp");
  return JSON.parse(command("gh", args));
}

// Gather named execution receipts for each leaf of the aggregate, including
// explicit skipped jobs for paths outside the three scoped checks.
function verifyReceipts(jobs, scopes, event) {
  const leaves = [
    ...LEAF_JOBS,
    { name: MAIN_CACHE_JOB, steps: ["Refresh runtime OCI buildcache"] },
  ];
  const expectedNames = new Set([
    AGGREGATE_JOB_NAME,
    ...leaves.map(({ name }) => name),
  ]);
  requireFact(
    jobs.every(({ name }) => expectedNames.has(name)),
    "unexpected CI lane",
  );

  for (const { name, steps, scope } of leaves) {
    const job = one(
      jobs.filter((entry) => entry.name === name),
      "missing or duplicate CI lane " + name,
    );
    const skipped =
      scopes[scope] === "false" ||
      (name === MAIN_CACHE_JOB && event !== "push");
    if (skipped) {
      requireFact(
        job.conclusion === "skipped" &&
          (job.steps ?? []).every(({ conclusion }) => conclusion === "skipped"),
        "unexpected execution of scoped-out CI lane " + name,
      );
    } else {
      requireFact(completed(job), "CI lane did not succeed: " + name);
      checkSteps(
        job,
        steps.map((step) => [step, "success"]),
      );
    }
  }
}

export function pageRows(pages, key) {
  const rows = pages.flatMap((page) => page[key]);
  requireFact(
    pages.length > 0 &&
      pages.every(
        (page) => Array.isArray(page[key]) && page.total_count === rows.length,
      ) &&
      rows.every((row) => positiveId(row.id)) &&
      new Set(rows.map((row) => row.id)).size === rows.length,
    "incomplete API pagination for " + key,
  );
  return rows;
}

export function checkPriorAttempt(run, attempt, jobs, names) {
  const required =
    run.path === CI
      ? new Set([
          ...names,
          ...LEAF_JOBS.map(({ name }) => name),
          MAIN_CACHE_JOB,
        ])
      : names;
  for (const name of required)
    one(
      jobs.filter((job) => job.name === name),
      "incomplete prior attempt: " + name,
    );
  for (const job of jobs) {
    requireFact(
      job.run_id === run.id &&
        job.run_attempt === attempt &&
        job.head_sha === run.head_sha &&
        job.head_branch === "main" &&
        job.status === "completed",
      "wrong prior attempt binding",
    );
    requireFact(
      ["success", "skipped"].includes(job.conclusion) &&
        (job.conclusion === "skipped" ||
          (Array.isArray(job.steps) && job.steps.length > 0)) &&
        (job.steps ?? []).every((step) =>
          ["success", "skipped", "neutral"].includes(step.conclusion),
        ),
      "prior attempt " + attempt + " failed: " + job.name,
    );
  }
}

function workflowRuns(endpoint, sha, event) {
  return pageRows(
    api(
      endpoint +
        "/runs?event=" +
        event +
        "&branch=main&head_sha=" +
        sha +
        "&per_page=100",
      true,
    ),
    "workflow_runs",
  );
}

export function readRun(
  run,
  workflow,
  workflowId,
  sha,
  names,
  event,
  read = api,
) {
  checkRun(run, workflow, workflowId, sha, event);
  const attemptJobs = (attempt) =>
    pageRows(
      read(
        "actions/runs/" +
          run.id +
          "/attempts/" +
          attempt +
          "/jobs?per_page=100",
        true,
      ),
      "jobs",
    );
  for (let attempt = 1; attempt < run.run_attempt; attempt++) {
    const prior = read("actions/runs/" + run.id + "/attempts/" + attempt);
    requireFact(
      completed(prior) && prior.id === run.id && prior.run_attempt === attempt,
      "prior workflow attempt " +
        attempt +
        " failed or mismatched for run " +
        run.id,
    );
    checkRun(prior, workflow, workflowId, sha, event);
    checkPriorAttempt(run, attempt, attemptJobs(attempt), names);
  }
  const jobs = attemptJobs(run.run_attempt);
  const checks = pageRows(
    read(
      "check-suites/" +
        run.check_suite_id +
        "/check-runs?filter=all&per_page=100",
      true,
    ),
    "check_runs",
  );
  let scopes = {};
  if (workflow === CI) {
    const aggregate = checkContext(
      AGGREGATE_JOB_NAME,
      run,
      jobs,
      checks,
      requiredSteps(AGGREGATE_JOB_NAME),
    );
    const log = command("gh", [
      "api",
      "--allow-escape-sequences",
      "repos/" + REPO + "/actions/jobs/" + aggregate.run_id + "/logs",
    ]);
    const outputs = [
      ...log.matchAll(/^\S+Z CI scope: (\{[^}]{1,512}\})\r?$/gm),
    ];
    requireFact(outputs.length > 0, "no aggregate scope outputs");
    scopes = parseScopeOutputs(outputs[0][1]);
    for (const [, json] of outputs)
      assert.deepEqual(parseScopeOutputs(json), scopes);
    for (const job of jobs) {
      requireFact(
        job.status === "completed" &&
          job.run_attempt === run.run_attempt &&
          job.run_id === run.id &&
          job.head_sha === sha &&
          job.head_branch === "main",
        "stale CI lane",
      );
    }
    verifyReceipts(jobs, scopes, event);
  }
  const contexts = names.map((name) =>
    checkContext(name, run, jobs, checks, requiredSteps(name)),
  );
  const current = read("actions/runs/" + run.id);
  checkRun(current, workflow, workflowId, sha, event);
  requireFact(
    current.id === run.id &&
      current.check_suite_id === run.check_suite_id &&
      current.run_attempt === run.run_attempt,
    "run was retried during readback",
  );
  return {
    workflow,
    event,
    run: run.html_url,
    attempt: run.run_attempt,
    scopes,
    contexts,
  };
}

export function fullReleaseScope(scopes) {
  return SCOPE_KEYS.every((key) => scopes[key] === "true");
}

function readPush(workflow, sha, names) {
  const endpoint = "actions/workflows/" + workflow.split("/").at(-1);
  const workflowId = api(endpoint).id;
  const run = one(
    workflowRuns(endpoint, sha, "push"),
    "expected exactly one push run for " + workflow,
  );
  const push = readRun(run, workflow, workflowId, sha, names, "push");
  if (workflow !== CI) return push;
  return requireFullExecution(
    push,
    (event) => workflowRuns(endpoint, sha, event),
    (candidate, event) =>
      readRun(candidate, workflow, workflowId, sha, names, event),
  );
}

export function requireFullExecution(push, candidates, verify) {
  if (fullReleaseScope(push.scopes)) return push;
  // Signed context IDs always come from the push, including after supplementation.
  let fullExecution;
  for (const event of ["workflow_dispatch", "schedule"]) {
    for (const candidate of candidates(event)) {
      const full = verify(candidate, event);
      requireFact(fullReleaseScope(full.scopes), "partial execution scope");
      fullExecution ??= full;
    }
  }
  requireFact(fullExecution, "missing verified full CI on target main SHA");
  return { ...push, full_execution: fullExecution };
}

export function checkImage(kind, sha, expected, digest, labels, sourceDigest) {
  requireFact(
    DIGEST.test(expected) && digest === expected,
    "registry digest differs from requested digest",
  );
  requireFact(
    labels?.["org.opencontainers.image.revision"] === sha,
    "OCI revision mismatch",
  );
  if (kind === "runtime") {
    requireFact(
      Number.isFinite(Date.parse(labels["org.opencontainers.image.created"])),
      "missing OCI created label",
    );
  } else {
    requireFact(
      kind === "temporal" &&
        DIGEST.test(sourceDigest) &&
        labels["io.global.temporal.native.source-digest"] === sourceDigest &&
        labels["io.global.temporal.native.role"] ===
          "native-reader-authorization" &&
        labels["org.opencontainers.image.source"] ===
          "https://github.com/" + REPO,
      "Temporal native labels mismatch",
    );
  }
}

export async function readImage(kind, sha, expected) {
  requireFact(
    SHA.test(sha) && DIGEST.test(expected) && TARGETS.has(kind),
    "invalid target",
  );
  const [image, signer] = TARGETS.get(kind);
  const inspect = ["buildx", "imagetools", "inspect"];
  const manifest = command(
    "docker",
    [...inspect, "--raw", image + ":" + sha],
    true,
  );
  const digest =
    "sha256:" + createHash("sha256").update(manifest).digest("hex");
  requireFact(
    digest === expected && DIGEST.test(JSON.parse(manifest).config?.digest),
    "unexpected SHA tag digest or manifest type",
  );
  const ref = image + "@" + digest;
  const config = JSON.parse(
    command("docker", [...inspect, "--format", "{{json .Image}}", ref]),
  );
  const native =
    kind === "temporal"
      ? await withSnapshot(sha, ["infra/temporal-platform"], (root) =>
          sourceIdentity(root, sha),
        )
      : null;
  checkImage(
    kind,
    sha,
    expected,
    digest,
    config.config?.Labels,
    native?.sourceDigest,
  );
  command("gh", [
    "attestation",
    "verify",
    "oci://" + ref,
    "--repo",
    REPO,
    "--bundle-from-oci",
    "--signer-workflow",
    REPO + "/.github/workflows/" + signer,
    "--signer-digest",
    sha,
    "--source-ref",
    "refs/heads/main",
    "--source-digest",
    sha,
    "--deny-self-hosted-runners",
  ]);
  return { ref, revision: sha, signer };
}

// PR 6e has no deployed trusted producer/receipt contract yet. Operator input
// cannot stand in for a verified dual-main patrol.
export function patrolStatus() {
  return { status: "MISSING", message: "缺巡检回执，资格不成立" };
}

async function main() {
  const [sha, kind, digest] = process.argv.slice(2);
  requireFact(
    SHA.test(sha) && TARGETS.has(kind) && DIGEST.test(digest),
    "usage: release-qualification.mjs <sha> <runtime|temporal> <sha256:digest>",
  );
  const report = {
    mode: "dry-run",
    sha,
    kind,
    digest,
    checks: {},
    patrol: patrolStatus(),
  };
  async function observe(name, fn) {
    try {
      const evidence = await fn();
      report.checks[name] = { status: "PASS", evidence };
      return evidence;
    } catch (error) {
      report.checks[name] = { status: "BLOCKED", reason: error.message };
    }
  }
  const head = () => api("git/ref/heads/main").object.sha;
  const policy = JSON.parse(
    readFileSync(".github/required-contexts.json", "utf8"),
  );
  const authoritySha = await observe("dispatch", () => {
    const mainSha = head();
    checkDispatch(
      {
        repository: process.env.GITHUB_REPOSITORY,
        event: process.env.GITHUB_EVENT_NAME,
        sha: process.env.GITHUB_SHA,
        ref: process.env.GITHUB_REF,
      },
      sha,
      mainSha,
    );
    requireFact(
      command("git", ["rev-parse", "HEAD"]).trim() === mainSha,
      "checkout mismatch",
    );
    checkMainSuccessor(
      sha,
      mainSha,
      api("commits/" + mainSha + "/pulls?per_page=100"),
    );
    return mainSha;
  });
  await observe("ruleset", () => {
    const rules = api("rules/branches/main");
    const detail = api("rulesets/" + MAIN_RULESET_ID);
    checkRules(rules, policy.required_contexts, detail);
    return detail.id;
  });
  const contexts = [];
  for (const workflow of new Set(
    policy.context_implementations.map((c) => c.workflow),
  )) {
    const names = policy.context_implementations
      .filter((c) => c.workflow === workflow)
      .map((c) => c.name);
    const push = await observe(workflow, () => readPush(workflow, sha, names));
    if (push) contexts.push(...push.contexts);
  }
  await observe("registry", () => readImage(kind, sha, digest));
  await observe("authorization", async () => {
    requireFact(
      authoritySha && report.checks.ruleset.status === "PASS",
      "unverified protected main authorization source",
    );
    requireFact(
      report.checks.registry.status === "PASS",
      "missing attested image for evidence",
    );
    const release = await checkAuthorization(
      authoritySha,
      sha,
      digest,
      contexts,
    );
    assert.deepEqual(
      contexts.map((c) => c.name).sort(),
      [...policy.required_contexts].sort(),
    );
    return release;
  });
  await observe("main_at_end", () => {
    requireFact(
      head() === authoritySha,
      "authorization main moved during readback",
    );
    return authoritySha;
  });
  report.qualified =
    Object.values(report.checks).every((c) => c.status === "PASS") &&
    report.patrol.status === "PASS";
  console.log(JSON.stringify(report, null, 2));
  if (!report.qualified) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
