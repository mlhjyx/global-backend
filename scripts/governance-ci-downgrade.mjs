#!/usr/bin/env node
/**
 * Trusted-base CI & test gate downgrade detector (PR 4a foundation).
 *
 * Self-contained Node 22 ESM module with zero non-builtin imports so it can be
 * extracted from `base.sha` into `$RUNNER_TEMP/governance-ci-downgrade.mjs` and
 * executed before `pnpm install` without touching candidate `node_modules`.
 */
import { execFileSync } from "node:child_process";
import { appendFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

const SHA_40 = /^[0-9a-f]{40}$/;
const ZERO_SHA = "0000000000000000000000000000000000000000";

const TEST_FILE_PATTERN =
  /(?:\.(?:spec|test)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:tests?|__tests__)\/.*\.(?:[cm]?[jt]sx?|py|go)$)/;

const PROTECTED_WORKFLOW_JOBS = new Map([
  [
    ".github/workflows/ci.yml",
    new Set([
      "renderer-visual-scope",
      "build-test-oci",
      "build-test-renderer",
      "build-test-temporal-go",
      "build-test",
      "contracts",
    ]),
  ],
  [".github/workflows/security.yml", new Set(["secret-scan"])],
  [".github/workflows/governance.yml", new Set(["governance"])],
]);

function createCleanGitEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith("GIT_") && value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

function yamlScalar(value) {
  const trimmed = String(value ?? "")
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

function yamlInlineList(value) {
  const scalar = yamlScalar(value);
  if (!scalar) return [];
  if (scalar.startsWith("[") && scalar.endsWith("]")) {
    return scalar
      .slice(1, -1)
      .split(",")
      .map(yamlScalar)
      .filter(Boolean);
  }
  return [scalar];
}

/**
 * Strip comments and string literals from JS/TS/Go/Python test files so
 * modifier detection inspects actual code tokens rather than comments or
 * test fixture strings. Template expressions `${...}` remain visible.
 */
export function stripCommentsAndStrings(source, path = "") {
  const text = String(source ?? "");
  if (path.endsWith(".py")) {
    return text
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, ""))
      .join("\n")
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  }

  let out = "";
  let i = 0;
  const stack = [];
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    const mode = stack.at(-1) ?? "code";

    if (mode === "code" || mode === "template_expr") {
      if (ch === "/" && next === "/") {
        while (i < text.length && text[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
          if (text[i] === "\n") out += "\n";
          i += 1;
        }
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        out += '""';
        const quote = ch;
        i += 1;
        while (i < text.length && text[i] !== quote) {
          if (text[i] === "\\") i += 1;
          if (text[i] === "\n") out += "\n";
          i += 1;
        }
        i += 1;
        continue;
      }
      if (ch === "`") {
        out += "``";
        if (path.endsWith(".go")) {
          i += 1;
          while (i < text.length && text[i] !== "`") {
            if (text[i] === "\n") out += "\n";
            i += 1;
          }
          i += 1;
          continue;
        }
        stack.push("template");
        i += 1;
        continue;
      }
      if (mode === "template_expr") {
        if (ch === "{") {
          stack.push("template_expr");
        } else if (ch === "}") {
          stack.pop();
          i += 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    if (mode === "template") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += " ";
        stack.push("template_expr");
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === "\n") out += "\n";
      i += 1;
    }
  }
  return out;
}

const MODIFIER_PATTERNS = Object.freeze([
  [".skip", /\.\s*skip\s*(?:\(|\.|``)/g],
  [".only", /\.\s*only\s*(?:\(|\.|``)/g],
  ["skipIf", /(?:\.\s*skipIf|\bskipIf)\s*\(/g],
  ["fixme", /\.\s*fixme\s*\(/g],
  ["x-disabled", /\b(?:xit|xdescribe|xtest)\s*\(/g],
  ["f-focused", /\b(?:fit|fdescribe)\s*\(/g],
  ["py-skip", /(?:@(?:unittest|pytest\.mark)\.skip(?:If|Unless)?\b|\bskipTest\s*\()/g],
]);

function countModifiers(source, path) {
  const stripped = stripCommentsAndStrings(source, path);
  const counts = new Map();
  for (const [label, regex] of MODIFIER_PATTERNS) {
    const matches = stripped.match(regex);
    counts.set(label, matches ? matches.length : 0);
  }
  return counts;
}

export function isTestFilePath(path) {
  return TEST_FILE_PATTERN.test(path);
}

export function detectTestChanges(path, oldSource, newSource) {
  if (!isTestFilePath(path)) return [];
  if (newSource === null || newSource === undefined) {
    return ["test file deleted"];
  }
  const before = countModifiers(oldSource ?? "", path);
  const after = countModifiers(newSource, path);
  const findings = [];
  for (const [label, newCount] of after.entries()) {
    const oldCount = before.get(label) ?? 0;
    if (newCount > oldCount) {
      findings.push(`new test modifier ${label} (${oldCount} -> ${newCount})`);
    }
  }
  return findings;
}

function isApprovedAggregatorUpgrade(oldCond, newCond) {
  return oldCond === "${{ !cancelled() }}" && newCond === "${{ always() }}";
}

export function detectPolicyChanges(before, after) {
  if (!before || typeof before !== "object") return [];
  if (!after || typeof after !== "object") {
    return ["required-contexts.json deleted or invalid"];
  }
  const findings = [];
  const afterRequired = new Set(after.required_contexts ?? []);
  for (const name of before.required_contexts ?? []) {
    if (!afterRequired.has(name)) {
      findings.push(`required context removed: ${name}`);
    }
  }

  const afterImpls = new Map(
    (after.context_implementations ?? []).map((item) => [item.name, item]),
  );
  for (const prior of before.context_implementations ?? []) {
    const next = afterImpls.get(prior.name);
    if (!next) {
      findings.push(`context implementation removed: ${prior.name}`);
      continue;
    }
    for (const key of ["event", "workflow"]) {
      if ((prior[key] ?? null) !== (next[key] ?? null)) {
        findings.push(`${prior.name} changed ${key}`);
      }
    }
    const oldIf = prior.allowed_job_if ?? null;
    const newIf = next.allowed_job_if ?? null;
    if (oldIf !== newIf && !isApprovedAggregatorUpgrade(oldIf, newIf)) {
      findings.push(`${prior.name} changed allowed_job_if (${oldIf} -> ${newIf})`);
    }
    const nextNeeds = new Set(next.allowed_internal_needs ?? []);
    for (const dep of prior.allowed_internal_needs ?? []) {
      if (!nextNeeds.has(dep)) {
        findings.push(`${prior.name} removed internal need: ${dep}`);
      }
    }
  }

  const nextPatterns = new Set(
    after.codeowner_requirements?.terminal_patterns ?? [],
  );
  for (const pattern of before.codeowner_requirements?.terminal_patterns ?? []) {
    if (!nextPatterns.has(pattern)) {
      findings.push(`CODEOWNERS terminal pattern removed: ${pattern}`);
    }
  }

  const oldRuleset = before.external_ruleset_requirements;
  const newRuleset = after.external_ruleset_requirements;
  if (oldRuleset && typeof oldRuleset === "object") {
    if (
      !newRuleset ||
      typeof newRuleset !== "object" ||
      (oldRuleset.dismiss_stale_reviews === true &&
        newRuleset.dismiss_stale_reviews !== true) ||
      (oldRuleset.require_conversation_resolution === true &&
        newRuleset.require_conversation_resolution !== true) ||
      (oldRuleset.allow_force_push === false &&
        newRuleset.allow_force_push !== false) ||
      (oldRuleset.allow_deletion === false &&
        newRuleset.allow_deletion !== false) ||
      Number(newRuleset.required_approving_reviews ?? -1) <
        Number(oldRuleset.required_approving_reviews ?? 0) ||
      (oldRuleset.require_code_owner_review === true &&
        newRuleset.require_code_owner_review !== true)
    ) {
      findings.push("external_ruleset_requirements weakened");
    }
  }

  return findings;
}

export function parseWorkflowSurface(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const jobs = new Map();
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobsIndex < 0) return { hasJobsKey: false, jobs };

  let currentJob = null;
  let mode = null; // "needs" | "job_if" | "steps"
  let currentStep = null;
  let stepBlockKey = null; // "if" | "run"

  const flushStep = () => {
    if (currentJob && currentStep) {
      currentJob.steps.push(currentStep);
      currentStep = null;
      stepBlockKey = null;
    }
  };

  for (let i = jobsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && !/^\s/.test(line) && !line.startsWith("#")) break;
    if (/^\s*(?:#.*)?$/.test(line)) {
      if (currentStep && stepBlockKey === "run") {
        currentStep.run += "\n";
      }
      continue;
    }

    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (jobMatch) {
      flushStep();
      currentJob = {
        id: jobMatch[1],
        name: null,
        ifCondition: null,
        continueOnError: null,
        needs: [],
        steps: [],
      };
      jobs.set(currentJob.id, currentJob);
      mode = null;
      continue;
    }
    if (!currentJob) continue;

    const jobProp = line.match(/^ {4}([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
    if (jobProp) {
      flushStep();
      const [, key, rawValue] = jobProp;
      mode = null;
      if (key === "name") {
        currentJob.name = yamlScalar(rawValue);
      } else if (key === "if") {
        if (rawValue === ">" || rawValue === ">-" || rawValue === "|" || rawValue === "|-") {
          currentJob.ifCondition = "";
          mode = "job_if";
        } else {
          currentJob.ifCondition = yamlScalar(rawValue);
        }
      } else if (key === "continue-on-error") {
        currentJob.continueOnError = yamlScalar(rawValue);
      } else if (key === "needs") {
        if (rawValue) {
          currentJob.needs = yamlInlineList(rawValue);
        } else {
          mode = "needs";
        }
      } else if (key === "steps") {
        mode = "steps";
      }
      continue;
    }

    if (mode === "needs") {
      const needItem = line.match(/^ {6}-\s*(.+?)\s*$/);
      if (needItem) {
        currentJob.needs.push(yamlScalar(needItem[1]));
      }
      continue;
    }

    if (mode === "job_if") {
      if (/^ {6,}\S/.test(line)) {
        currentJob.ifCondition = `${currentJob.ifCondition} ${line.trim()}`.trim();
      }
      continue;
    }

    if (mode === "steps") {
      const stepStart = line.match(/^ {6}-\s*([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
      if (stepStart) {
        flushStep();
        currentStep = {
          name: null,
          uses: null,
          ifCondition: null,
          continueOnError: null,
          run: "",
        };
        const [, key, rawValue] = stepStart;
        applyStepField(currentStep, key, rawValue, (block) => {
          stepBlockKey = block;
        });
        continue;
      }
      if (!currentStep) continue;
      if (stepBlockKey && /^ {10,}\S/.test(line)) {
        if (stepBlockKey === "if") {
          currentStep.ifCondition = `${currentStep.ifCondition} ${line.trim()}`.trim();
        } else if (stepBlockKey === "run") {
          currentStep.run += `${line.slice(10)}\n`;
        }
        continue;
      }
      const stepProp = line.match(/^ {8}([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
      if (stepProp) {
        stepBlockKey = null;
        const [, key, rawValue] = stepProp;
        applyStepField(currentStep, key, rawValue, (block) => {
          stepBlockKey = block;
        });
      }
    }
  }
  flushStep();
  return { hasJobsKey: true, jobs };
}

function applyStepField(step, key, rawValue, setBlock) {
  if (key === "name") {
    step.name = yamlScalar(rawValue);
  } else if (key === "uses") {
    step.uses = yamlScalar(rawValue);
  } else if (key === "continue-on-error") {
    step.continueOnError = yamlScalar(rawValue);
  } else if (key === "if") {
    if (rawValue === ">" || rawValue === ">-" || rawValue === "|" || rawValue === "|-") {
      step.ifCondition = "";
      setBlock("if");
    } else {
      step.ifCondition = yamlScalar(rawValue);
    }
  } else if (key === "run") {
    if (rawValue === "|" || rawValue === "|-" || rawValue === ">" || rawValue === ">-") {
      step.run = "";
      setBlock("run");
    } else {
      step.run = yamlScalar(rawValue);
    }
  }
}

function countSoftErrors(jobs) {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.continueOnError !== null && job.continueOnError !== "false") {
      count += 1;
    }
    for (const step of job.steps) {
      if (step.continueOnError !== null && step.continueOnError !== "false") {
        count += 1;
      }
    }
  }
  return count;
}

function extractNeedsResultRefs(jobTextOrSteps) {
  const refs = new Set();
  for (const step of jobTextOrSteps) {
    const combined = `${step.ifCondition ?? ""}\n${step.run ?? ""}`;
    for (const match of combined.matchAll(/needs\.([A-Za-z0-9_-]+)\.result/g)) {
      refs.add(match[1]);
    }
  }
  return refs;
}

export function detectWorkflowChanges(beforeText, afterText, path = ".github/workflows/ci.yml") {
  if (beforeText !== null && (afterText === null || afterText === undefined)) {
    return ["workflow deleted"];
  }
  const before = parseWorkflowSurface(beforeText ?? "");
  const after = parseWorkflowSurface(afterText ?? "");
  if (before.hasJobsKey && (!after.hasJobsKey || after.jobs.size === 0)) {
    return ["workflow jobs block removed or unreadable"];
  }

  const findings = [];
  if (countSoftErrors(after.jobs) > countSoftErrors(before.jobs)) {
    findings.push("new continue-on-error introduced");
  }

  const protectedIds = PROTECTED_WORKFLOW_JOBS.get(path) ?? new Set(["build-test"]);
  for (const jobId of protectedIds) {
    const oldJob = before.jobs.get(jobId);
    if (!oldJob) continue;
    const newJob = after.jobs.get(jobId);
    if (!newJob) {
      findings.push(`protected job removed: ${jobId}`);
      continue;
    }
    if (
      oldJob.ifCondition !== newJob.ifCondition &&
      !(jobId === "build-test" && isApprovedAggregatorUpgrade(oldJob.ifCondition, newJob.ifCondition))
    ) {
      findings.push(
        `protected job ${jobId} condition changed (${oldJob.ifCondition} -> ${newJob.ifCondition})`,
      );
    }
    const newNeeds = new Set(newJob.needs);
    for (const dep of oldJob.needs) {
      if (!newNeeds.has(dep)) {
        findings.push(`protected job ${jobId} removed dependency: ${dep}`);
      }
    }
  }

  const oldAgg = before.jobs.get("build-test");
  const newAgg = after.jobs.get("build-test");
  if (oldAgg && newAgg) {
    const newStepNames = new Set(
      newAgg.steps.map((step) => step.name).filter(Boolean),
    );
    for (const step of oldAgg.steps) {
      if (step.name && !newStepNames.has(step.name)) {
        findings.push(`aggregate decision step removed: ${step.name}`);
      }
    }
    const oldRefs = extractNeedsResultRefs(oldAgg.steps);
    const newRefs = extractNeedsResultRefs(newAgg.steps);
    for (const ref of oldRefs) {
      if (!newRefs.has(ref)) {
        findings.push(`aggregate decision dropped needs.${ref}.result check`);
      }
    }
    const hadCancelStep = oldAgg.steps.some(
      (step) =>
        /\bcancelled\(\)/.test(step.ifCondition ?? "") &&
        step.run.includes("exit 1"),
    );
    const hasCancelStep = newAgg.steps.some(
      (step) =>
        /\bcancelled\(\)/.test(step.ifCondition ?? "") &&
        step.run.includes("exit 1"),
    );
    if (hadCancelStep && !hasCancelStep) {
      findings.push("aggregate decision dropped cancellation check");
    }
    const oldRun = oldAgg.steps.map((step) => step.run).join("\n");
    const newRun = newAgg.steps.map((step) => step.run).join("\n");
    if (oldRun.includes("exit 1") && !newRun.includes("exit 1")) {
      findings.push("aggregate decision dropped non-zero failure exit");
    }
    if (
      oldRun.includes("!= \"success\"") &&
      !newRun.includes("!= \"success\"")
    ) {
      findings.push("aggregate decision dropped strict success predicate");
    }
  }

  if (path === ".github/workflows/governance.yml") {
    const oldGov = before.jobs.get("governance");
    const newGov = after.jobs.get("governance");
    if (oldGov && newGov) {
      const hadDetector = oldGov.steps.some(
        (step) => step.name === "Compare candidate gates with the event base",
      );
      const hasDetector = newGov.steps.some(
        (step) =>
          step.name === "Compare candidate gates with the event base" &&
          step.run.includes("governance-ci-downgrade.mjs"),
      );
      if (hadDetector && !hasDetector) {
        findings.push("governance downgrade detector step removed or bypassed");
      }
    }
  }

  return findings;
}

export function compareGitTrees(base, head, { repoRoot = process.cwd() } = {}) {
  const cwd = resolve(repoRoot);
  const env = createCleanGitEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });

  for (const sha of [base, head]) {
    if (!SHA_40.test(sha ?? "") || sha === ZERO_SHA) {
      throw new Error(`expected non-zero 40-char Git commit SHA, got: ${sha}`);
    }
    git("cat-file", "-e", `${sha}^{commit}`);
  }

  const rawDiff = git(
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    head,
    "--",
  ).toString("utf8");
  const parts = rawDiff.split("\0");
  if (parts.at(-1) === "") parts.pop();

  const findings = [];
  for (let index = 0; index < parts.length; index += 2) {
    const status = parts[index];
    const path = parts[index + 1];
    if (!status || !path) {
      throw new Error("malformed git diff --name-status -z output");
    }
    const isWorkflow =
      path.startsWith(".github/workflows/") &&
      (path.endsWith(".yml") || path.endsWith(".yaml"));
    const isPolicy = path === ".github/required-contexts.json";
    const isTest = isTestFilePath(path);
    if (!isWorkflow && !isPolicy && !isTest) continue;

    if (status === "T") {
      findings.push(`${JSON.stringify(path)} file type changed (status=T)`);
      continue;
    }
    const oldText =
      status !== "A" ? git("show", `${base}:${path}`).toString("utf8") : null;
    const newText =
      status !== "D" ? git("show", `${head}:${path}`).toString("utf8") : null;

    let fileIssues = [];
    if (isPolicy) {
      try {
        fileIssues = detectPolicyChanges(
          oldText !== null ? JSON.parse(oldText) : null,
          newText !== null ? JSON.parse(newText) : null,
        );
      } catch {
        fileIssues = ["required-contexts.json deleted or invalid JSON"];
      }
    } else if (isWorkflow) {
      fileIssues = detectWorkflowChanges(oldText, newText, path);
    } else {
      fileIssues = detectTestChanges(path, oldText, newText);
    }

    for (const detail of fileIssues) {
      findings.push(`${JSON.stringify(path)} ${detail}`);
    }
  }
  return findings;
}

export function main(argv = process.argv.slice(2)) {
  let base = null;
  let head = null;
  let repoRoot = process.cwd();
  let reportOnly = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--report-only") {
      reportOnly = true;
    } else if (arg === "--repo") {
      const val = argv[i + 1];
      if (!val) throw new Error("--repo requires a directory argument");
      repoRoot = val;
      i += 1;
    } else if (!arg.startsWith("--") && base === null) {
      base = arg;
    } else if (!arg.startsWith("--") && head === null) {
      head = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!base || !head) {
    throw new Error(
      "usage: governance-ci-downgrade.mjs <base_sha> <head_sha> [--repo <dir>] [--report-only]",
    );
  }

  const findings = compareGitTrees(base, head, { repoRoot });
  const header = `gate integrity ${base}..${head}, findings=${findings.length}${reportOnly ? " (report-only)" : ""}`;
  console.log([header, ...findings].join("\n"));

  if (process.env.GITHUB_STEP_SUMMARY && (findings.length > 0 || reportOnly)) {
    const summaryLines = [
      `### Gate Integrity (${reportOnly ? "report-only bootstrap" : "enforced"})`,
      `- range: \`${base}..${head}\``,
      `- findings: \`${findings.length}\``,
      ...findings.map((item) => `  - ${item}`),
      "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines.join("\n"));
  }

  return findings.length > 0 && !reportOnly ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
