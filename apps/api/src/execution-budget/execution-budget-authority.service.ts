import { randomUUID } from 'node:crypto';
import { Injectable } from '@nestjs/common';
import { operationKey, type OperationIdentity } from '../execution-limits/operation-identity';
import { isScopeUuid } from '../execution-limits/task-call-scope';
import { ExecutionBudgetGrantError } from './execution-budget-authority.types';
import { parseExecutionBudgetBinding, type ExecutionBudgetBinding } from './execution-budget-binding';
export type { ExecutionBudgetBinding } from './execution-budget-binding';

type DraftScope = Readonly<{
  workspaceId: string;
  operation: OperationIdentity;
}>;

/** Compatibility boundary for campaign and outreach draft wire formats only. */
@Injectable()
export class ExecutionBudgetAuthorityService {
  prepareDraft(input: {
    readonly identity: { readonly workspaceId: string };
    readonly scope: OperationIdentity;
    readonly compactJws?: string;
  }): DraftScope {
    const { workspaceId } = input.identity;
    const { purpose, subjectType, subjectId, requestSha256 } = input.scope;
    if (!isScopeUuid(workspaceId) || typeof subjectId !== 'string' || !subjectId.trim() || !/^[0-9a-f]{64}$/.test(requestSha256) ||
        !((purpose === 'campaign.plan' && subjectType === 'campaign') ||
          (purpose === 'outreach.draft' && subjectType === 'lead'))) {
      throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH');
    }
    const operation = Object.freeze({ purpose, subjectType, subjectId, requestSha256 });
    try {
      operationKey(operation);
    } catch (error) {
      if (!(error instanceof TypeError)) throw error;
      throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_INVALID');
    }
    return Object.freeze({ workspaceId: workspaceId.toLowerCase(), operation });
  }

  bindDraft({ workspaceId, operation }: DraftScope): ExecutionBudgetBinding {
    return parseExecutionBudgetBinding({
      ...operation,
      authorityId: randomUUID(),
      scopeKey: workspaceId,
      accountKey: operationKey(operation),
      replay: false,
    }, { scopeKey: workspaceId, purpose: operation.purpose, subjectType: operation.subjectType });
  }
}
