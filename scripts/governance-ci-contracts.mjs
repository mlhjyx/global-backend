import { isDeepStrictEqual } from "node:util";
import { readWorkflowYaml } from "./governance-ci-downgrade.mjs";
import {
  SHA_40,
  asArray,
  isNonEmptyString,
  isObject,
  issue,
  result,
  uniqueStrings,
} from "./governance-evidence-provider-contracts.mjs";

// Matrix expansion is bounded by the Actions limit. Unknown shapes still
// contribute a potential name instead of dropping the job from the index.
const MATRIX_LIMIT = 256;
const MAX_CHECK_NAMES = 10_000;
const UNKNOWN = Symbol("unknown check name segment");

function workflowJobs(text) {
  const document = readWorkflowYaml(text, { typed: true });
  if (!isObject(document?.jobs)) throw new Error("expected a jobs mapping");
  const jobs = new Map();
  for (const [id, job] of Object.entries(document.jobs)) {
    if (!isObject(job) || (job.steps !== undefined && !Array.isArray(job.steps))) {
      throw new Error(`job ${id} is not a mapping with an optional steps sequence`);
    }
    jobs.set(id, {
      id,
      name: job.name,
      condition: Object.hasOwn(job, "if") ? String(job.if) : null,
      needs: job.needs === undefined ? [] : Array.isArray(job.needs) ? job.needs : [job.needs],
      continueOnError: Object.hasOwn(job, "continue-on-error"),
      stepContinueOnError: (job.steps ?? []).some((step) => step && Object.hasOwn(step, "continue-on-error")),
      hasMatrixExclude: isObject(job.strategy?.matrix) && Object.hasOwn(job.strategy.matrix, "exclude"),
      matrix: job.strategy?.matrix,
      uses: job.uses,
    });
  }
  const events = typeof document.on === "string" ? [document.on] :
    Array.isArray(document.on) ? document.on : Object.keys(document.on ?? {});
  return { jobs, events };
}

function normalizeMatrixRow(row) {
  if (!isObject(row)) throw new Error("unsupported matrix row");
  const entries = Object.entries(row).map(([key, value]) => [key.toLowerCase(), value]);
  const normalized = Object.fromEntries(entries);
  if (Object.keys(normalized).length !== entries.length) throw new Error("duplicate matrix key");
  return normalized;
}

function matrixHasUnknownValue(value) {
  if (typeof value === "string") return value.includes("${{");
  if (typeof value === "number") return !Number.isSafeInteger(value);
  if (value === null || typeof value !== "object") return false;
  return Object.entries(value).some(([key, item]) =>
    key.includes("${{") || matrixHasUnknownValue(item),
  );
}

function matrixRows(matrix) {
  if (matrix === undefined) return [{}];
  if (matrixHasUnknownValue(matrix)) throw new Error("dynamic or unsupported matrix value");
  const { include = [], exclude = [], ...axes } = normalizeMatrixRow(matrix);
  if (!Array.isArray(include) || !Array.isArray(exclude)) throw new Error("unsupported matrix include/exclude");
  let originals = [{}];
  for (const [axis, values] of Object.entries(axes)) {
    if (!Array.isArray(values) || values.length === 0 || originals.length * values.length > MATRIX_LIMIT) {
      throw new Error("unsupported matrix axis");
    }
    originals = originals.flatMap((row) => values.map((value) => ({ ...row, [axis]: value })));
  }
  const exclusions = exclude.map(normalizeMatrixRow);
  originals = originals.filter((row) => !exclusions.some((rule) =>
    Object.entries(rule).every(([key, value]) => Object.hasOwn(row, key) && isDeepStrictEqual(row[key], value)),
  ));
  if (Object.keys(axes).length === 0 && include.length) originals = [];

  const rows = originals.map((row) => ({ ...row }));
  for (const entry of include) {
    const addition = normalizeMatrixRow(entry);
    let applied = false;
    originals.forEach((original, index) => {
      if (Object.entries(addition).every(([key, value]) =>
        !Object.hasOwn(original, key) || isDeepStrictEqual(original[key], value),
      )) {
        rows[index] = { ...rows[index], ...addition };
        applied = true;
      }
    });
    if (!applied) rows.push(addition);
    if (rows.length > MATRIX_LIMIT) throw new Error("matrix exceeds Actions limit");
  }
  return rows;
}

function displayValue(value) {
  if (value === null) return "";
  if (typeof value === "string" && !value.includes("${{")) return value;
  if (typeof value === "boolean" || (typeof value === "number" && Number.isSafeInteger(value))) {
    return String(value);
  }
  return UNKNOWN;
}

// A name is represented by literal fragments interspersed with unknown
// expression values. Preserve literal text even when an expression is dynamic.
function displayName(job, row) {
  if (job.name === undefined || job.name === "") {
    if (job.matrix === undefined) return [job.id];
    if (row === null) return [job.id, UNKNOWN];
    const values = Object.values(row).map(displayValue);
    if (!values.length) return [job.id];
    return [job.id, " (", ...values.flatMap((value, index) => index ? [", ", value] : [value]), ")"];
  }
  if (typeof job.name !== "string") return [UNKNOWN];
  const parts = [];
  let end = 0;
  // Consume quoted expression strings as units, including any `}}` inside.
  const expression = /\$\{\{((?:'[^']*'|[^'])*?)\}\}/g;
  for (const match of job.name.matchAll(expression)) {
    const literal = job.name.slice(end, match.index);
    if (literal.includes("${{")) return [UNKNOWN];
    parts.push(literal);
    const matrixKey = /^matrix(?:\.([\w-]+)|\['([\w-]+)'\])$/i.exec(match[1].trim());
    const key = (matrixKey?.[1] ?? matrixKey?.[2])?.toLowerCase();
    parts.push(key && row && Object.hasOwn(row, key) ? displayValue(row[key]) : UNKNOWN);
    end = match.index + match[0].length;
  }
  const remainder = job.name.slice(end);
  if (remainder.includes("${{")) return [UNKNOWN];
  return [...parts, remainder];
}

function jobNames(job) {
  try {
    return matrixRows(job.matrix).map((row) => displayName(job, row));
  } catch {
    return [displayName(job, null)];
  }
}

function couldMatchName(parts, name) {
  name = name.toLowerCase();
  const literals = parts.reduce((groups, part) => {
    if (part === UNKNOWN) groups.push("");
    else groups[groups.length - 1] += part;
    return groups;
  }, [""]).map((literal) => literal.toLowerCase());
  if (literals.length === 1) return literals[0] === name;
  const prefix = literals[0];
  const suffix = literals.at(-1);
  if (!name.startsWith(prefix) || !name.endsWith(suffix)) return false;
  let offset = prefix.length;
  for (const literal of literals.slice(1, -1)) {
    const index = name.indexOf(literal, offset);
    if (index < 0) return false;
    offset = index + literal.length;
  }
  return offset <= name.length - suffix.length;
}

function indexWorkflowChecks(workflows, issues) {
  const parsed = new Map();
  for (const [path, text] of workflows) {
    try {
      parsed.set(path, workflowJobs(text));
    } catch {
      issues.push(issue("REQUIRED_CONTEXT_WORKFLOW_UNPARSEABLE",
        `cannot read job names in ${path}`));
    }
  }

  const checks = [];
  function visit(workflowPath, job, prefix, chain) {
    for (const name of jobNames(job)) {
      if (checks.length >= MAX_CHECK_NAMES) throw new Error("workflow check index exceeds limit");
      const parts = [...prefix, ...name];
      if (job.uses === undefined) {
        checks.push({ workflowPath, job, parts, reusable: chain.length > 1 });
        continue;
      }
      // A skipped call can report its own name, while a called job reports
      // the caller and callee names joined by " / ".
      checks.push({ workflowPath, job, parts, reusable: true });
      const local = typeof job.uses === "string" &&
        /^\.\/(\.github\/workflows\/[^/]+\.ya?ml)$/.exec(job.uses)?.[1];
      const target = parsed.get(local);
      const childPrefix = [...parts, " / "];
      if (!target || chain.includes(local) || chain.length >= 10) {
        checks.push({ workflowPath, job, parts: [...childPrefix, UNKNOWN], reusable: true });
        continue;
      }
      for (const calledJob of target.jobs.values()) {
        visit(workflowPath, calledJob, childPrefix, [...chain, local]);
      }
    }
  }

  try {
    for (const [workflowPath, { jobs, events }] of parsed) {
      if (events.length === 1 && events[0] === "workflow_call") continue;
      for (const job of jobs.values()) visit(workflowPath, job, [], [workflowPath]);
    }
  } catch {
    issues.push(issue("REQUIRED_CONTEXT_WORKFLOW_UNPARSEABLE", "cannot enumerate workflow check names within Actions limits"));
  }
  return { parsed, checks };
}

function workflowPinsNodeMajor(text, nodeMajor) {
  return (
    /uses:\s*actions\/setup-node@[^\s]+/.test(String(text)) &&
    new RegExp(
      `^\\s*node-version:\\s*["']?${nodeMajor}(?:\\.x)?["']?\\s*(?:#.*)?$`,
      "m",
    ).test(String(text))
  );
}

function workflowActions(text) {
  const actions = [];
  for (const line of String(text).split(/\r?\n/)) {
    const match = line.match(
      /^\s*(?:-\s*)?uses:\s*([^\s#]+)(?:\s+#\s*(\S+))?\s*$/,
    );
    if (!match) continue;
    const reference = match[1];
    const separator = reference.lastIndexOf("@");
    actions.push({
      action: separator > 0 ? reference.slice(0, separator) : reference,
      revision: separator > 0 ? reference.slice(separator + 1) : "",
      version: match[2] ?? null,
    });
  }
  return actions;
}

function codeownerRules(text) {
  return String(text)
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"))
    .map((line) => line.split(/\s+/).join(" "));
}

function validateWorkflowActionPins(policy, workflows, issues) {
  const pins = asArray(policy?.workflow_action_pins);
  const identities = pins.map((pin) => `${pin?.workflow}\0${pin?.action}`);
  if (
    pins.length === 0 ||
    pins.some(
      (pin) =>
        !isObject(pin) ||
        !isNonEmptyString(pin.workflow) ||
        !/^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)+$/.test(pin.action ?? "") ||
        !SHA_40.test(pin.revision ?? "") ||
        !/^v[0-9]+(?:\.[0-9]+){0,2}$/.test(pin.version ?? ""),
    ) ||
    !uniqueStrings(identities)
  ) {
    issues.push(
      issue(
        "WORKFLOW_ACTION_PIN_POLICY_INVALID",
        "workflow_action_pins must contain unique workflow/action pairs with a full revision and version comment",
      ),
    );
  }

  for (const pin of pins) {
    if (!isObject(pin) || !isNonEmptyString(pin.workflow)) continue;
    const actions = workflowActions(workflows.get(pin.workflow) ?? "");
    const declared = actions.find((item) => item.action === pin.action);
    if (!declared) {
      issues.push(
        issue(
          "WORKFLOW_ACTION_PIN_MISSING",
          `${pin.workflow} does not use required action ${pin.action}`,
        ),
      );
    } else if (
      declared.revision !== pin.revision ||
      declared.version !== pin.version ||
      !SHA_40.test(declared.revision)
    ) {
      issues.push(
        issue(
          "WORKFLOW_ACTION_UNPINNED",
          `${pin.workflow} must pin ${pin.action} to ${pin.revision} with comment ${pin.version}`,
        ),
      );
    }
  }

  for (const [workflowPath, workflow] of workflows) {
    for (const declared of workflowActions(workflow)) {
      if (declared.action.startsWith("./")) continue;
      const matchingPin = pins.find(
        (pin) =>
          pin?.workflow === workflowPath &&
          pin?.action === declared.action &&
          pin?.revision === declared.revision &&
          pin?.version === declared.version,
      );
      if (!SHA_40.test(declared.revision) || !matchingPin) {
        issues.push(
          issue(
            "WORKFLOW_ACTION_UNPINNED",
            `${workflowPath} contains an unapproved action reference ${declared.action}@${declared.revision}`,
          ),
        );
      }
    }
  }
}

function validateCodeownerProtection(policy, repositoryContext, issues) {
  const requirements = policy?.codeowner_requirements;
  const patterns = asArray(requirements?.terminal_patterns);
  if (
    !isObject(requirements) ||
    !/^@[A-Za-z0-9_.-]+$/.test(requirements.owner ?? "") ||
    patterns.length === 0 ||
    patterns.some((pattern) => !isNonEmptyString(pattern)) ||
    !uniqueStrings(patterns)
  ) {
    issues.push(
      issue(
        "CODEOWNER_POLICY_INVALID",
        "codeowner_requirements must define one owner and unique terminal patterns",
      ),
    );
    return;
  }
  const expected = patterns.map((pattern) => `${pattern} ${requirements.owner}`);
  const actualRules = codeownerRules(repositoryContext?.codeowners);
  const terminalRules = actualRules.slice(-expected.length);
  if (
    terminalRules.length !== expected.length ||
    expected.some((rule, index) => terminalRules[index] !== rule)
  ) {
    issues.push(
      issue(
        "CODEOWNER_PROTECTION_MISSING",
        "CODEOWNERS must end with the complete governance ownership block so later rules cannot override it",
      ),
    );
  }
}

function isValidInternalNeedsList(value) {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length === 0) return false;
  return value.every((item) => isNonEmptyString(item)) && uniqueStrings(value);
}

function isDirectRequiredJob(job, requiredContexts) {
  if (job.uses !== undefined) return false;
  const names = jobNames(job);
  return names.length === 1 && !names[0].includes(UNKNOWN) &&
    requiredContexts.includes(names[0].join(""));
}

function validateJobNeeds(
  implementation,
  job,
  jobs,
  requiredContexts,
  issues,
) {
  const allowedInternalNeeds = asArray(implementation.allowed_internal_needs);
  const allowedSet = new Set(allowedInternalNeeds);
  for (const dependencyId of job.needs) {
    const dependency = jobs.get(dependencyId);
    if (dependency && isDirectRequiredJob(dependency, requiredContexts)) {
      continue;
    }
    if (!dependency || !allowedSet.has(dependencyId)) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_NEEDS_UNPROTECTED",
          `${implementation.workflow} job ${job.id} depends on non-required job ${dependencyId}`,
        ),
      );
      continue;
    }
    const scopedDb = job.id === "build-test" &&
      ["db-tests-service", "db-tests-isolated"].includes(dependencyId);
    const expectedCondition = scopedDb
      ? "${{ !cancelled() && needs.renderer-visual-scope.outputs.run_db_tests != 'false' }}"
      : "${{ !cancelled() }}";
    if (dependency.condition !== expectedCondition) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_INTERNAL_NEED_CONDITIONAL",
          `${implementation.workflow} internal dependency ${dependencyId} of ${job.id} must use exact invariant if: ${expectedCondition}`,
        ),
      );
    }
    if (
      dependency.continueOnError ||
      dependency.stepContinueOnError
    ) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_INTERNAL_NEED_CONTINUE_ON_ERROR",
          `${implementation.workflow} internal dependency ${dependencyId} of ${job.id} must not set continue-on-error`,
        ),
      );
    }
    if (dependency.hasMatrixExclude) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_INTERNAL_NEED_MATRIX_EXCLUDE",
          `${implementation.workflow} internal dependency ${dependencyId} of ${job.id} must not set strategy.matrix.exclude`,
        ),
      );
    }
    const invalidSubDep =
      dependency.needs.length === 0 ||
      dependency.needs.some((subId) => {
        const subJob = jobs.get(subId);
        return !subJob || !isDirectRequiredJob(subJob, requiredContexts);
      });
    if (invalidSubDep) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_NEEDS_UNPROTECTED",
          `${implementation.workflow} internal dependency ${dependencyId} of ${job.id} must depend only on required context jobs`,
        ),
      );
    }
  }
  for (const declaredInternal of allowedInternalNeeds) {
    if (!job.needs.includes(declaredInternal)) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_INTERNAL_NEED_UNUSED",
          `${implementation.workflow} job ${job.id} declares allowed_internal_needs entry ${declaredInternal} not present in needs`,
        ),
      );
    }
  }
}

export function validateRequiredContexts(
  policy,
  workflows = new Map(),
  repositoryContext = {},
) {
  const issues = [];
  if (!isObject(policy) || policy.schema_version !== "required-contexts/v1") {
    issues.push(
      issue(
        "REQUIRED_CONTEXT_POLICY_INVALID",
        "schema_version must equal required-contexts/v1",
      ),
    );
  }
  const requiredContexts = asArray(policy?.required_contexts);
  if (
    requiredContexts.length === 0 ||
    requiredContexts.some((name) => !isNonEmptyString(name)) ||
    !uniqueStrings(requiredContexts)
  ) {
    issues.push(
      issue(
        "REQUIRED_CONTEXTS_INVALID",
        "required_contexts must contain unique non-empty names",
      ),
    );
  }
  const ruleset = policy?.external_ruleset_requirements;
  if (
    !isObject(ruleset) ||
    ruleset.review_model !== "SELF_REVIEW_WITH_REQUIRED_CHECKS" ||
    !Number.isInteger(ruleset.required_approving_reviews) ||
    ruleset.required_approving_reviews !== 0 ||
    ruleset.require_code_owner_review !== false ||
    ruleset.dismiss_stale_reviews !== true ||
    ruleset.require_conversation_resolution !== true ||
    ruleset.allow_force_push !== false ||
    ruleset.allow_deletion !== false ||
    !isNonEmptyString(ruleset.user_authorization) ||
    !isNonEmptyString(ruleset.merge_evidence)
  ) {
    issues.push(
      issue(
        "EXTERNAL_RULESET_REQUIREMENTS_UNSAFE",
        "external ruleset requirements must declare SELF_REVIEW_WITH_REQUIRED_CHECKS (0 approvals, no CODEOWNERS requirement) and retain conversation and history protections",
      ),
    );
  }
  const { parsed, checks } = indexWorkflowChecks(workflows, issues);
  const implemented = new Set(checks.filter(({ parts }) => !parts.includes(UNKNOWN))
    .map(({ parts }) => parts.join("")));
  const implementations = asArray(policy?.context_implementations);
  const implementationNames = implementations.map((item) => item?.name);
  if (
    implementations.length !== requiredContexts.length ||
    implementations.some(
      (item) =>
        !isObject(item) ||
        !isNonEmptyString(item.name) ||
        !isNonEmptyString(item.workflow) ||
        !isNonEmptyString(item.event) ||
        (item.allowed_job_if !== undefined &&
          !isNonEmptyString(item.allowed_job_if)) ||
        !isValidInternalNeedsList(item.allowed_internal_needs),
    ) ||
    !uniqueStrings(implementationNames)
  ) {
    issues.push(
      issue(
        "REQUIRED_CONTEXT_IMPLEMENTATIONS_INVALID",
        "each required context needs one unique workflow/event implementation",
      ),
    );
  }
  const implementationsByName = new Map(
    implementations
      .filter((item) => isObject(item) && isNonEmptyString(item.name))
      .map((item) => [item.name, item]),
  );
  for (const contextName of requiredContexts) {
    const implementation = implementationsByName.get(contextName);
    const workflow = parsed.get(implementation?.workflow);
    if (!implementation || !workflow) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_IMPLEMENTATION_MISSING",
          `required context has no declared workflow implementation: ${contextName}`,
        ),
      );
    }
    const globalMatches = [];
    for (const check of checks) {
      if (!couldMatchName(check.parts, contextName)) continue;
      if (check.parts.includes(UNKNOWN)) {
        issues.push(issue("REQUIRED_CONTEXT_JOB_NAME_UNRESOLVED",
          `${check.workflowPath} job ${check.job.id} could produce required context ${contextName}`));
      } else {
        globalMatches.push(check);
      }
    }
    const match = globalMatches.find((check) =>
      check.workflowPath === implementation?.workflow && !check.reusable && check.parts.join("") === contextName,
    );
    if (!match) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_NOT_IMPLEMENTED",
          `required context is not implemented by its declared workflow: ${contextName}`,
        ),
      );
    }
    if (workflow && !workflow.events.includes(implementation.event)) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_EVENT_MISSING",
          `${implementation.workflow} does not declare ${implementation.event} for ${contextName}`,
        ),
      );
    }
    if (globalMatches.length > 1) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_JOB_AMBIGUOUS",
          `multiple workflow jobs (${globalMatches.map((item) => `${item.workflowPath}:${item.job.id}`).join(", ")}) produce required context ${contextName}`,
        ),
      );
    }
    if (match && globalMatches.length === 1) {
      const { job } = match;
      const allowedCondition = implementation.allowed_job_if ?? null;
      if (job.condition !== null && job.condition !== allowedCondition) {
        issues.push(
          issue(
            "REQUIRED_CONTEXT_JOB_CONDITIONAL",
            `${implementation.workflow} job ${job.id} uses job-level if and can report a skipped required context`,
          ),
        );
      }
      if (allowedCondition !== null && job.condition !== allowedCondition) {
        issues.push(
          issue(
            "REQUIRED_CONTEXT_JOB_CONDITION_DRIFT",
            `${implementation.workflow} job ${job.id} does not use its exact approved invariant condition`,
          ),
        );
      }
      if (job.continueOnError || job.stepContinueOnError) {
        issues.push(
          issue(
            "REQUIRED_CONTEXT_CONTINUE_ON_ERROR",
            `${implementation.workflow} job ${job.id} uses continue-on-error and cannot be a required context`,
          ),
        );
      }
      validateJobNeeds(
        implementation,
        job,
        workflow.jobs,
        requiredContexts,
        issues,
      );
    }
  }
  const runtimeRequirements = asArray(policy?.workflow_runtime_requirements);
  const runtimeWorkflowPaths = runtimeRequirements.map(
    (requirement) => requirement?.workflow,
  );
  if (
    runtimeRequirements.length === 0 ||
    runtimeRequirements.some(
      (requirement) =>
        !isObject(requirement) ||
        !isNonEmptyString(requirement.workflow) ||
        !Number.isInteger(requirement.node_major) ||
        requirement.node_major < 20,
    ) ||
    !uniqueStrings(runtimeWorkflowPaths)
  ) {
    issues.push(
      issue(
        "WORKFLOW_RUNTIME_REQUIREMENTS_INVALID",
        "workflow_runtime_requirements must pin unique workflow paths to supported Node majors",
      ),
    );
  }
  for (const requirement of runtimeRequirements) {
    if (
      isObject(requirement) &&
      isNonEmptyString(requirement.workflow) &&
      Number.isInteger(requirement.node_major) &&
      !workflowPinsNodeMajor(
        workflows.get(requirement.workflow) ?? "",
        requirement.node_major,
      )
    ) {
      issues.push(
        issue(
          "WORKFLOW_NODE_RUNTIME_UNPINNED",
          `${requirement.workflow} must pin Node ${requirement.node_major} with actions/setup-node`,
        ),
      );
    }
  }
  validateWorkflowActionPins(policy, workflows, issues);
  validateCodeownerProtection(policy, repositoryContext, issues);
  return result(issues, {
    implemented_contexts: Object.freeze([...implemented].sort()),
  });
}
