import {
  CAPPED_DISCOVERY_FIT_COMPANIES,
  MAX_CONTACT_DISCOVERY_COMPANIES,
  MAX_DISCOVERY_ENRICH_COMPANIES,
  MAX_DISCOVERY_PLAN_QUERIES,
  MAX_DISCOVERY_PROFILE_COMPANIES,
  MAX_EMAIL_GUESS_CONTACTS,
  MAX_ENRICH_CONTACTS_PER_REQUEST,
} from './execution-envelope';

/** Per-task ceilings used by the model gateway, ToolBroker and reservation store. */
export const STATELESS_TASK_HARD_LIMITS = Object.freeze({
  maxPlanQueries: MAX_DISCOVERY_PLAN_QUERIES,
  maxDiscoveryCompanies: CAPPED_DISCOVERY_FIT_COMPANIES,
  maxProfileCompanies: MAX_DISCOVERY_PROFILE_COMPANIES,
  maxEnrichCompanies: MAX_DISCOVERY_ENRICH_COMPANIES,
  maxContactsPerRequest: MAX_ENRICH_CONTACTS_PER_REQUEST,
  maxContactDiscoveryCompanies: MAX_CONTACT_DISCOVERY_COMPANIES,
  maxEmailGuessContacts: MAX_EMAIL_GUESS_CONTACTS,
  maxModelOutputTokens: 32_768,
  defaultModelTimeoutMs: 120_000,
  defaultToolTimeoutMs: 60_000,
  maxToolCallsPerTask: 2_000,
  maxModelCallsPerTask: 1_000,
  maxOperationsPerAccount: 3_000,
  /**
   * Dedicated per-company stateless technical safety valves for Async L2
   * contact discovery & enrichment (`enrichStreamingTopKCompany`) in bypass mode.
   * Decoupled from L0+L1 so large 500-company discovery runs can complete 100%
   * of their matched companies while still tripping immediately on any single-company
   * runaway loop.
   */
  maxStreamingL2ToolCallsPerCompany: 300,
  maxStreamingL2ModelCallsPerCompany: 100,
  maxStreamingL2OperationsPerCompany: 500,
  /** Cross-stage cumulative ceilings because L1 and L2 share the run key. */
  maxStreamingRunToolCalls: 120_000,
  maxStreamingRunModelCalls: 60_000,
  /** Per-company L1 fit safety valves. These prevent a large candidate set
   * from exhausting the run-wide counter while keeping each company bounded. */
  maxStreamingL1ToolCallsPerCompany: 40,
  maxStreamingL1ModelCallsPerCompany: 20,
  /** Absolute ceilings for the explicit streaming-L1 run grant. */
  maxStreamingL1RunToolCalls: 100_000,
  maxStreamingL1RunModelCalls: 50_000,
} as const);

export class TechnicalTaskLimitExceededError extends Error {
  readonly code = 'TECHNICAL_TASK_LIMIT_EXCEEDED' as const;

  constructor(
    public readonly limitName: string,
    public readonly observed: number,
    public readonly maximum: number,
  ) {
    super(
      `technical task limit exceeded (${limitName}): observed ${observed} > max ${maximum}`,
    );
    this.name = 'TechnicalTaskLimitExceededError';
  }
}

export function assertStatelessModelCallLimits(input: {
  readonly taskId: string;
  readonly maxTokens?: number;
  readonly taskMaxOutputTokens?: number;
}): void {
  const hardMaximum =
    input.taskMaxOutputTokens !== undefined &&
    Number.isSafeInteger(input.taskMaxOutputTokens) &&
    input.taskMaxOutputTokens > 0
      ? Math.min(
          input.taskMaxOutputTokens,
          STATELESS_TASK_HARD_LIMITS.maxModelOutputTokens,
        )
      : STATELESS_TASK_HARD_LIMITS.maxModelOutputTokens;
  if (
    input.maxTokens !== undefined &&
    (!Number.isSafeInteger(input.maxTokens) ||
      input.maxTokens < 1 ||
      input.maxTokens > hardMaximum)
  ) {
    throw new TechnicalTaskLimitExceededError(
      `model.maxTokens(${input.taskId})`,
      input.maxTokens,
      hardMaximum,
    );
  }
}

export function assertTaskCallLimit(
  kind: 'tool' | 'model',
  observedCount: number,
  maximum?: number,
  limitName = `${kind}.callsPerTask`,
): void {
  const limit =
    maximum ??
    (kind === 'tool'
      ? STATELESS_TASK_HARD_LIMITS.maxToolCallsPerTask
      : STATELESS_TASK_HARD_LIMITS.maxModelCallsPerTask);
  if (observedCount > limit) {
    throw new TechnicalTaskLimitExceededError(
      limitName,
      observedCount,
      limit,
    );
  }
}
