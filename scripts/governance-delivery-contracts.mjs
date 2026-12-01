import {
  DELIVERY_STATES,
  DEV_FAST_LANE_EVIDENCE_PREFIX,
  PROMOTION_STATES,
  asArray,
  isNonEmptyString,
  isObject,
  issue,
  normalizedRepoPath,
  result,
  uniqueStrings,
  validateRuntimeEvidence,
} from "./governance-evidence-provider-contracts.mjs";

function validateTraceIdentifierList(
  issues,
  values,
  allowed,
  code,
  chainId,
) {
  if (!Array.isArray(values) || values.length === 0) {
    issues.push(issue(code, `${chainId} must contain at least one reference`));
    return;
  }
  for (const value of values) {
    if (!allowed.has(value)) {
      issues.push(issue(code, `${chainId} references missing ${value}`));
    }
  }
}

export function validateTraceability(traceability, context = {}) {
  const issues = [];
  if (
    !isObject(traceability) ||
    traceability.schema_version !== "delivery-traceability/v1"
  ) {
    issues.push(
      issue(
        "TRACE_SCHEMA_INVALID",
        "schema_version must equal delivery-traceability/v1",
      ),
    );
  }
  const chains = asArray(traceability?.chains);
  if (chains.length === 0) {
    issues.push(issue("TRACE_CHAINS_EMPTY", "chains must not be empty"));
  }
  const chainIds = chains.map((chain) => chain?.chain_id);
  if (!uniqueStrings(chainIds)) {
    issues.push(issue("TRACE_CHAIN_DUPLICATE", "chain_id values must be unique"));
  }

  for (const [index, chain] of chains.entries()) {
    const chainId = chain?.chain_id ?? `chains[${index}]`;
    if (!isObject(chain) || !isNonEmptyString(chain.chain_id)) {
      issues.push(issue("TRACE_CHAIN_ID_INVALID", `${chainId} has no chain_id`));
      continue;
    }
    if (!context.capability_ids?.has(chain.capability_id)) {
      issues.push(
        issue(
          "TRACE_CAPABILITY_MISSING",
          `${chainId} references missing capability ${chain.capability_id}`,
        ),
      );
    }
    validateTraceIdentifierList(
      issues,
      chain.object_ids,
      context.object_ids ?? new Set(),
      "TRACE_OBJECT_MISSING",
      chainId,
    );
    validateTraceIdentifierList(
      issues,
      chain.operation_ids,
      context.operation_ids ?? new Set(),
      "TRACE_OPERATION_MISSING",
      chainId,
    );
    validateTraceIdentifierList(
      issues,
      chain.scenario_ids,
      context.scenario_ids ?? new Set(),
      "TRACE_SCENARIO_MISSING",
      chainId,
    );
    if (!DELIVERY_STATES.has(chain.delivery_state)) {
      issues.push(
        issue("TRACE_DELIVERY_STATE_INVALID", `${chainId} delivery_state is invalid`),
      );
    }
    const requiredEvidenceKinds = asArray(chain.required_evidence_kinds);
    if (
      requiredEvidenceKinds.length === 0 ||
      requiredEvidenceKinds.some((kind) => !isNonEmptyString(kind)) ||
      !uniqueStrings(requiredEvidenceKinds)
    ) {
      issues.push(
        issue(
          "TRACE_EVIDENCE_KINDS_INVALID",
          `${chainId} must declare unique required_evidence_kinds`,
        ),
      );
    }
    if (
      requiredEvidenceKinds.some(
        (kind) =>
          isNonEmptyString(kind) &&
          kind.startsWith(DEV_FAST_LANE_EVIDENCE_PREFIX),
      )
    ) {
      issues.push(
        issue(
          "TRACE_FAST_LANE_EVIDENCE_KIND_FORBIDDEN",
          `${chainId} cannot require development fast-lane evidence`,
        ),
      );
    }

    for (const codePath of asArray(chain.code_paths)) {
      const normalized = normalizedRepoPath(codePath);
      if (!normalized || !context.existing_paths?.has(normalized)) {
        issues.push(
          issue("TRACE_CODE_MISSING", `${chainId} code path is missing: ${codePath}`),
        );
      }
    }
    if (asArray(chain.code_paths).length === 0) {
      issues.push(issue("TRACE_CODE_MISSING", `${chainId} has no code path`));
    }
    for (const testPath of asArray(chain.test_paths)) {
      const normalized = normalizedRepoPath(testPath);
      if (
        !normalized ||
        !/(?:^|\/)[^/]*(?:spec|test)\.[cm]?[jt]sx?$/.test(normalized) ||
        !context.existing_paths?.has(normalized)
      ) {
        issues.push(
          issue("TRACE_TEST_MISSING", `${chainId} test path is missing: ${testPath}`),
        );
      }
    }
    if (asArray(chain.test_paths).length === 0) {
      issues.push(issue("TRACE_TEST_MISSING", `${chainId} has no test path`));
    }

    const freshPassingEvidenceKinds = new Set();
    for (const evidenceId of asArray(chain.evidence_ids)) {
      const evidence = context.evidence_by_id?.get(evidenceId);
      if (!evidence) {
        issues.push(
          issue(
            "TRACE_EVIDENCE_MISSING",
            `${chainId} references missing evidence ${evidenceId}`,
          ),
        );
        continue;
      }
      const evidenceResult = validateRuntimeEvidence(evidence, {
        now: context.now,
      });
      if (!requiredEvidenceKinds.includes(evidence.evidence_kind)) {
        issues.push(
          issue(
            "TRACE_EVIDENCE_KIND_UNEXPECTED",
            `${chainId}/${evidenceId} has unexpected kind ${evidence.evidence_kind}`,
          ),
        );
      } else if (evidenceResult.eligible_for_promotion) {
        freshPassingEvidenceKinds.add(evidence.evidence_kind);
      }
      for (const evidenceIssue of evidenceResult.issues) {
        issues.push(
          issue(
            "TRACE_EVIDENCE_INVALID",
            `${chainId}/${evidenceId}: ${evidenceIssue.message}`,
          ),
        );
      }
    }

    if (PROMOTION_STATES.has(chain.delivery_state)) {
      const missingEvidenceKinds = requiredEvidenceKinds.filter(
        (kind) => !freshPassingEvidenceKinds.has(kind),
      );
      if (missingEvidenceKinds.length > 0) {
        issues.push(
          issue(
            "TRACE_FRESH_EVIDENCE_REQUIRED",
            `${chainId} cannot enter ${chain.delivery_state} without fresh PASS evidence for ${missingEvidenceKinds.join(", ")}`,
          ),
        );
      }
      issues.push(
        issue(
          "TRACE_PROMOTION_REQUIRES_PRODUCT_AUTHORIZATION",
          `${chainId} cannot enter ${chain.delivery_state} through the image publication pipeline`,
        ),
      );
    }
  }
  return result(issues, { chain_count: chains.length });
}
