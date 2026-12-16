/** Error identities retained for existing operation receipts and workflow history. */
export class BudgetStoreUnavailableError extends Error {
  readonly code = 'BUDGET_STORE_UNAVAILABLE';

  constructor(reason = 'authoritative budget store unavailable') {
    super(reason);
    this.name = 'BudgetStoreUnavailableError';
  }
}
export class BudgetAccountUnavailableError extends Error {
  readonly code = 'BUDGET_ACCOUNT_UNAVAILABLE';

  constructor(public readonly accountKey: string) {
    super(`budget account unavailable: ${accountKey}`);
    this.name = 'BudgetAccountUnavailableError';
  }
}
/** A previous physical operation is still unresolved; reopening would permit an unsafe retry. */
export class BudgetUnsettledOperationsError extends Error {
  readonly code = 'BUDGET_UNSETTLED_OPERATIONS';

  constructor(public readonly accountKey: string) {
    super(`budget account has unresolved operations: ${accountKey}`);
    this.name = 'BudgetUnsettledOperationsError';
  }
}
export class BudgetOperationReplayError extends Error {
  readonly code = 'BUDGET_OPERATION_REPLAY_UNAVAILABLE';

  /**
   * 'remnant': the operation was found at reservation — an earlier attempt left it without a
   * durable result, so it says nothing about the upstream right now. 'live': this attempt's own
   * wire already ran and its result could not be stored or settled, which is a storage or ledger
   * fault now. Defaults to 'live', so any site that forgets to say stays fail-closed.
   */
  constructor(
    public readonly operationKey: string,
    public readonly origin: 'remnant' | 'live' = 'live',
  ) {
    super(`budget operation already exists without a durable result: ${operationKey}`);
    this.name = 'BudgetOperationReplayError';
  }
}

export class BudgetExceededError extends Error {
  readonly code = 'BUDGET_EXCEEDED';

  constructor(
    public readonly accountKey: string,
    public readonly neededMicrousd: bigint,
    public readonly remainingMicrousd: bigint,
  ) {
    super(
      `budget exceeded for account ${accountKey}: need ${neededMicrousd} microusd, remaining ${remainingMicrousd} microusd`,
    );
    this.name = 'BudgetExceededError';
  }
}
