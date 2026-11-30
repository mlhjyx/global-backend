import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
  AGGREGATE_JOB_NAME,
  SCOPE_GUARD_STEP_NAME,
  parseScopeOutputs,
  verifyReceipts,
} from "./governance-ci-history.mjs";
import { validateReleaseAuthorization } from "./release-authorization.mjs";
import { validateRuntimeEvidence } from "./governance-evidence-provider-contracts.mjs";
import { sourceIdentity } from "./temporal-native-publication.mjs";

const REPO = "mlhjyx/global-backend";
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
      dispatch.sha === target &&
      main === target,
    "dispatch must be from this repository's current main at target SHA",
  );
}

export function checkRules(rules, contexts) {
  const rule = one(
    rules.filter((r) => r.type === "required_status_checks"),
    "expected one effective main status rule",
  );
  requireFact(
    rule.ruleset_id === 18617745 &&
      rule.ruleset_source === REPO &&
      rule.parameters.strict_required_status_checks_policy === true,
    "wrong main ruleset or strict policy",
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

export function checkRun(run, workflow, workflowId, sha) {
  requireFact(
    completed(run) &&
      run.event === "push" &&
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

// Key execution receipts per required context. A scoped skip must be present
// as a skipped step and agree with the actual aggregate's validated outputs.
export function requiredSteps(name, scopes) {
  const steps = [];
  const add = (names, scope) => {
    if (scope)
      requireFact(
        ["true", "false"].includes(scopes[scope]),
        "unknown scope " + scope,
      );
    for (const step of names)
      steps.push([
        step,
        scope && scopes[scope] === "false" ? "skipped" : "success",
      ]);
  };
  switch (name) {
    case "renderer visual scope":
      add([
        "Detect heavy-gate inputs（renderer visual · Temporal server · OCI runtime）",
        "Validate scope outputs",
      ]);
      break;
    case "OCI runtime image · smokes":
      add([SCOPE_GUARD_STEP_NAME]);
      add(
        [
          "Build and inspect immutable OCI runtime",
          "Worker fail-closed runtime smoke",
          "Renderer read-only OCI smoke",
        ],
        "run_oci",
      );
      break;
    case "renderer visual · qualified":
      add([SCOPE_GUARD_STEP_NAME, "Renderer contract tests"]);
      add(
        [
          "Renderer fixture Astro build matrix",
          "Renderer qualified component visual regression（375 · 768 · 1440）",
          "Renderer multilingual smoke build",
        ],
        "run_visual",
      );
      break;
    case "temporal reader · Go race":
      add([SCOPE_GUARD_STEP_NAME]);
      add(
        [
          "Native Temporal reader server（verified modules · offline race · build）",
        ],
        "run_temporal_go",
      );
      break;
    case AGGREGATE_JOB_NAME:
      add([
        SCOPE_GUARD_STEP_NAME,
        "Fail closed when any parallel build or test lane did not succeed",
        "Verify same-head run history and matrix receipts",
      ]);
      break;
    case "contracts · drift · lint · breaking":
      add([SCOPE_GUARD_STEP_NAME, "Read immutable base contract"]);
      add(
        [
          "Drift check（提交的 openapi.json 必须与代码一致且被跟踪）",
          "Export OpenAPI（code-first 单一真值）",
          "Spectral lint（error 级即失败）",
          "oasdiff breaking（事件基线）",
          "Publish breaking comparison report",
        ],
        "run_code",
      );
      if (scopes.run_code === "false")
        add(["Docs-only fast path（契约面未变化）"]);
      break;
    case "gitleaks 密钥扫描":
      add([
        "Prepare trusted scanner policy",
        "Gitleaks",
        "Verify trusted scanner fails closed with comments disabled",
      ]);
      break;
    case "governance · traceability · release":
      add([
        "Compare candidate gates with the event base",
        "Verify gate decisions",
        "Verify governance contracts and mutation tests",
        "Agent-team controller stdlib unittests",
      ]);
      break;
    default:
      throw new Error("no execution policy for " + name);
  }
  return steps;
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

// The same reviewed execution contract is used by the CI topology tests.
const LEAF_JOBS = new Map([
  ["build · lint · attestation", "build-test-core"],
  ["postgres semantics · permissions", "build-test-pg"],
  ["postgres disposable · activation & pool cap", "build-test-pg-disposable"],
  ["manufacturer HTML · MinIO", "build-test-manufacturer"],
  ["db tests · service Postgres", "db-tests-service"],
  ...[1, 2, 3, 4].map((n) => ["unit tests · " + n + "/4", "build-test-unit"]),
  ...[1, 2].map((n) => [
    "db tests · isolated " + n + "/2",
    "db-tests-isolated",
  ]),
]);

export function checkLeaf(job, scopes, contracts) {
  const id = LEAF_JOBS.get(job.name);
  if (!id) return;
  // verifyReceipts has already proven any whole-job DB skip has zero steps.
  if (id.startsWith("db-tests-") && scopes.run_db_tests === "false") return;
  const steps = contracts[id].steps.filter((s) => !s.step.startsWith("uses:"));
  for (const entry of steps) {
    const run =
      entry.if === null ||
      entry.if
        .split(" || ")
        .map((term) => {
          const match =
            /^needs\.renderer-visual-scope\.outputs\.(run_\w+) (==|!=) '(true|false)'$/.exec(
              term,
            );
          requireFact(
            match && ["true", "false"].includes(scopes[match[1]]),
            "unknown leaf step condition",
          );
          return match[2] === "=="
            ? scopes[match[1]] === match[3]
            : scopes[match[1]] !== match[3];
        })
        .some(Boolean);
    checkSteps(job, [[entry.step, run ? "success" : "skipped"]]);
  }
}

function readPush(workflow, sha, names) {
  const endpoint = "actions/workflows/" + workflow.split("/").at(-1);
  const workflowId = api(endpoint).id;
  const matches = api(
    endpoint + "/runs?event=push&branch=main&head_sha=" + sha + "&per_page=100",
    true,
  ).flatMap((page) => page.workflow_runs);
  const run = one(matches, "expected exactly one push run for " + workflow);
  checkRun(run, workflow, workflowId, sha);
  const jobs = api(
    "actions/runs/" +
      run.id +
      "/attempts/" +
      run.run_attempt +
      "/jobs?per_page=100",
    true,
  ).flatMap((page) => page.jobs);
  const checks = api(
    "check-suites/" +
      run.check_suite_id +
      "/check-runs?filter=all&per_page=100",
    true,
  ).flatMap((page) => page.check_runs);
  let scopes = {};
  if (workflow === CI) {
    const aggregate = checkContext(
      AGGREGATE_JOB_NAME,
      run,
      jobs,
      checks,
      requiredSteps(AGGREGATE_JOB_NAME, {}),
    );
    const log = command("gh", [
      "api",
      "--allow-escape-sequences",
      "repos/" + REPO + "/actions/jobs/" + aggregate.run_id + "/logs",
    ]);
    const outputs = [
      ...log.matchAll(/^\S+Z   SCOPE_OUTPUTS: (\{[^}]{1,512}\})\r?$/gm),
    ];
    requireFact(outputs.length > 0, "no aggregate scope outputs");
    scopes = parseScopeOutputs(outputs[0][1]);
    for (const [, json] of outputs)
      assert.deepEqual(parseScopeOutputs(json), scopes);
    const byName = new Map(jobs.map((j) => [j.name, j]));
    requireFact(byName.size === jobs.length, "duplicate CI lane");
    verifyReceipts(byName, scopes, "push");
    const leafContracts = JSON.parse(
      readFileSync("scripts/fixtures/ci-required-leaf-steps.json", "utf8"),
    ).jobs;
    for (const job of jobs) {
      requireFact(
        job.run_attempt === run.run_attempt &&
          job.run_id === run.id &&
          job.head_sha === sha,
        "stale CI lane",
      );
      checkLeaf(job, scopes, leafContracts);
    }
  }
  const contexts = names.map((name) =>
    checkContext(name, run, jobs, checks, requiredSteps(name, scopes)),
  );
  const current = api("actions/runs/" + run.id);
  checkRun(current, workflow, workflowId, sha);
  requireFact(
    current.run_attempt === run.run_attempt,
    "run was retried during readback",
  );
  return {
    workflow,
    run: run.html_url,
    attempt: run.run_attempt,
    scopes,
    contexts,
  };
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
    kind === "temporal" ? await sourceIdentity(process.cwd(), sha) : null;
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

function records(directory, suffix) {
  return readdirSync(directory)
    .filter((f) => f.endsWith(suffix))
    .map((f) => JSON.parse(readFileSync(directory + "/" + f, "utf8")));
}
export function checkAuthorization(sha, digest, contexts) {
  const bundle = one(
    records("docs/releases", ".release.json").filter(
      (b) =>
        b.implementation_commit === sha &&
        b.source?.repository === REPO &&
        b.external_provenance?.status === "OWNER_SIGNED",
    ),
    "missing or ambiguous OWNER_SIGNED release bundle for SHA",
  );
  const { issues, authorization } = validateReleaseAuthorization(bundle);
  requireFact(
    !issues.length,
    "release authorization invalid: " + issues.map((i) => i.code).join(","),
  );
  const signed = authorization.machine_check.contexts;
  requireFact(
    contexts.length > 0 && signed.length === contexts.length,
    "missing live push checks for signed receipt",
  );
  for (const { name, run_id, url, conclusion } of contexts) {
    const receipt = one(
      signed.filter((c) => c.name === name),
      "ambiguous signed context",
    );
    requireFact(
      receipt.run_id === run_id &&
        receipt.url === url &&
        receipt.conclusion === conclusion,
      "signed check differs from live push check " + name,
    );
  }
  const evidence = records("docs/evidence/runtime", ".json");
  requireFact(
    bundle.evidence_ids?.length > 0,
    "release bundle lacks RuntimeEvidence",
  );
  for (const id of bundle.evidence_ids) {
    const item = one(
      evidence.filter((e) => e.evidence_id === id),
      "missing RuntimeEvidence",
    );
    requireFact(
      validateRuntimeEvidence(item).eligible_for_promotion &&
        item.commit === sha &&
        item.environment === bundle.environment &&
        item.artifact_digest === digest,
      "RuntimeEvidence binding or freshness invalid",
    );
  }
  return bundle.release_id;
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
  await observe("dispatch", () => {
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
      command("git", ["rev-parse", "HEAD"]).trim() === sha,
      "checkout mismatch",
    );
    return mainSha;
  });
  await observe("ruleset", () => {
    checkRules(api("rules/branches/main"), policy.required_contexts);
    return policy.external_ruleset_requirements.ruleset_id;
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
  await observe("authorization", () => {
    const release = checkAuthorization(sha, digest, contexts);
    assert.deepEqual(
      contexts.map((c) => c.name).sort(),
      [...policy.required_contexts].sort(),
    );
    return release;
  });
  await observe("main_at_end", () => {
    requireFact(head() === sha, "main moved or historical target");
    return sha;
  });
  report.qualified =
    Object.values(report.checks).every((c) => c.status === "PASS") &&
    report.patrol.status === "PASS";
  console.log(JSON.stringify(report, null, 2));
  if (!report.qualified) process.exitCode = 1;
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href)
  await main();
