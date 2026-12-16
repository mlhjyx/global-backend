import type { AiContext, ModelResult } from '../model-gateway/types';
import type { TypedProjectionSchema } from '../durable-results/durable-result-strategy';
import { parseExecutionBudgetBinding } from './execution-budget-binding';
import type { ExecutionBudgetBinding } from './execution-budget-authority.service';

/** Preserve the draft task key for existing durable result consumers. */
export async function executeGrantedModelTask<Output>(input: {
  workspaceId: string;
  binding: ExecutionBudgetBinding;
  durableResultSchema: TypedProjectionSchema;
  execute: (context: Pick<AiContext, 'runId' | 'durableResultSchema'>) => Promise<ModelResult<Output>>;
}): Promise<ModelResult<Output>> {
  const binding = parseExecutionBudgetBinding(input.binding, {
    scopeKey: input.workspaceId.toLowerCase(),
    purpose: 'outreach.draft',
    subjectType: 'lead',
  });
  return input.execute({
    runId: binding.accountKey,
    durableResultSchema: input.durableResultSchema,
  });
}
