export type ExecutionBudgetGrantErrorCode =
  | 'EXECUTION_BUDGET_GRANT_REQUIRED'
  | 'EXECUTION_BUDGET_GRANT_INVALID'
  | 'EXECUTION_BUDGET_GRANT_EXPIRED'
  | 'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH'
  | 'EXECUTION_BUDGET_GRANT_REUSED'
  | 'EXECUTION_BUDGET_AUTHORITY_REVOKED'
  | 'EXECUTION_BUDGET_AUTHORITY_EXHAUSTED'
  | 'EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE';

export class ExecutionBudgetGrantError extends Error {
  constructor(public readonly code: ExecutionBudgetGrantErrorCode) {
    super(code);
    this.name = 'ExecutionBudgetGrantError';
  }
}

export function executionBudgetGrantErrorHttpStatus(
  code: ExecutionBudgetGrantErrorCode,
): 402 | 403 | 409 | 503 {
  switch (code) {
    case 'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH':
    case 'EXECUTION_BUDGET_AUTHORITY_REVOKED':
      return 403;
    case 'EXECUTION_BUDGET_GRANT_REUSED':
      return 409;
    case 'EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE':
      return 503;
    case 'EXECUTION_BUDGET_GRANT_REQUIRED':
    case 'EXECUTION_BUDGET_GRANT_INVALID':
    case 'EXECUTION_BUDGET_GRANT_EXPIRED':
    case 'EXECUTION_BUDGET_AUTHORITY_EXHAUSTED':
      return 402;
  }
}
