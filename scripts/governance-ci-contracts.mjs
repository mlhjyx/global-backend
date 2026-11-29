import {
  SHA_40,
  asArray,
  isNonEmptyString,
  isObject,
  issue,
  result,
  uniqueStrings,
} from "./governance-evidence-provider-contracts.mjs";

function yamlScalar(value) {
  const trimmed = String(value ?? "").trim();
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1);
  }
  return trimmed;
}

function yamlJobNeeds(value) {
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
 * Parse only the stable, indentation-delimited GitHub Actions job surface that
 * governance needs. This deliberately ignores step-level `name`/`if` keys and
 * fails closed later when a required context cannot be tied to one exact job.
 */
function workflowJobs(text) {
  const lines = String(text).split(/\r?\n/);
  const jobs = new Map();
  const jobsIndex = lines.findIndex((line) => /^jobs:\s*(?:#.*)?$/.test(line));
  if (jobsIndex < 0) return jobs;

  let current = null;
  let collectingNeeds = false;
  let inSteps = false;
  let inStrategy = false;
  for (let index = jobsIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line && !/^\s/.test(line)) break;
    const jobMatch = line.match(/^ {2}([A-Za-z0-9_-]+):\s*(?:#.*)?$/);
    if (jobMatch) {
      current = {
        id: jobMatch[1],
        name: null,
        condition: null,
        continueOnError: null,
        stepContinueOnError: null,
        hasMatrixExclude: false,
        needs: [],
      };
      jobs.set(current.id, current);
      collectingNeeds = false;
      inSteps = false;
      inStrategy = false;
      continue;
    }
    if (!current) continue;
    const propertyMatch = line.match(/^ {4}([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
    if (propertyMatch) {
      const [, key, value] = propertyMatch;
      collectingNeeds = key === "needs" && !value;
      inSteps = key === "steps";
      inStrategy = key === "strategy";
      if (key === "name") current.name = yamlScalar(value);
      if (key === "if") current.condition = yamlScalar(value) || "<multiline>";
      if (key === "continue-on-error") {
        current.continueOnError = yamlScalar(value) || "<multiline>";
      }
      if (key === "needs" && value) current.needs = yamlJobNeeds(value);
      continue;
    }
    if (inStrategy) {
      if (/^ {8}exclude:/.test(line)) {
        current.hasMatrixExclude = true;
      }
      continue;
    }
    if (inSteps) {
      const stepContinueMatch = line.match(
        /^ {6,8}(?:-\s*)?continue-on-error:\s*(.*?)\s*$/,
      );
      if (stepContinueMatch) {
        current.stepContinueOnError =
          yamlScalar(stepContinueMatch[1]) || "<multiline>";
      }
      continue;
    }
    if (collectingNeeds) {
      const needMatch = line.match(/^ {6}-\s*(.+?)\s*$/);
      if (needMatch) {
        current.needs = [...current.needs, yamlScalar(needMatch[1])];
        continue;
      }
    }
    if (/^ {0,4}\S/.test(line)) collectingNeeds = false;
  }
  return jobs;
}

function effectiveJobContextName(job) {
  return job.name ?? job.id;
}

function workflowContextNames(workflows) {
  const names = new Set();
  for (const text of workflows.values()) {
    for (const job of workflowJobs(text).values()) {
      names.add(effectiveJobContextName(job));
    }
  }
  return names;
}

function allWorkflowJobMatches(workflows, contextName) {
  const matches = [];
  for (const [workflowPath, text] of workflows.entries()) {
    for (const job of workflowJobs(text).values()) {
      if (effectiveJobContextName(job) === contextName) {
        matches.push({ workflowPath, job });
      }
    }
  }
  return matches;
}

function workflowDeclaresEvent(text, eventName) {
  const lines = String(text).split(/\r?\n/);
  const onIndex = lines.findIndex((line) => /^on:\s*/.test(line));
  if (onIndex < 0) return false;
  const inline = lines[onIndex].replace(/^on:\s*/, "").trim();
  if (inline) {
    return new RegExp(`(?:^|[\\s,\\[])${eventName}(?:$|[\\s,\\]])`).test(
      inline,
    );
  }
  for (let index = onIndex + 1; index < lines.length; index += 1) {
    const line = lines[index];
    if (line && !/^\s/.test(line)) break;
    if (new RegExp(`^ {2}${eventName}:`).test(line)) return true;
  }
  return false;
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
    if (dependency && requiredContexts.includes(dependency.name)) {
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
      dependency.continueOnError !== null ||
      dependency.stepContinueOnError !== null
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
        return !subJob || !requiredContexts.includes(subJob.name);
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
  const implemented = workflowContextNames(workflows);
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
    const workflow = implementation
      ? workflows.get(implementation.workflow)
      : undefined;
    if (!implementation || !workflow) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_IMPLEMENTATION_MISSING",
          `required context has no declared workflow implementation: ${contextName}`,
        ),
      );
    }
    if (!implemented.has(contextName) || !workflowContextNames(new Map([["declared", workflow ?? ""]])).has(contextName)) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_NOT_IMPLEMENTED",
          `required context is not implemented by a workflow: ${contextName}`,
        ),
      );
    }
    if (
      workflow &&
      !workflowDeclaresEvent(workflow, implementation.event)
    ) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_EVENT_MISSING",
          `${implementation.workflow} does not declare ${implementation.event} for ${contextName}`,
        ),
      );
    }
    const globalMatches = allWorkflowJobMatches(workflows, contextName);
    if (globalMatches.length > 1) {
      issues.push(
        issue(
          "REQUIRED_CONTEXT_JOB_AMBIGUOUS",
          `multiple workflow jobs (${globalMatches.map((item) => `${item.workflowPath}:${item.job.id}`).join(", ")}) produce required context ${contextName}`,
        ),
      );
    }
    if (workflow) {
      const jobs = workflowJobs(workflow);
      const matches = [...jobs.values()].filter(
        (job) => effectiveJobContextName(job) === contextName,
      );
      if (matches.length === 1 && globalMatches.length === 1) {
        const [job] = matches;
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
        if (job.continueOnError !== null || job.stepContinueOnError !== null) {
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
          jobs,
          requiredContexts,
          issues,
        );
      }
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
