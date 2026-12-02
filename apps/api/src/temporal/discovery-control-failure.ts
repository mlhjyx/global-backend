import { ApplicationFailure } from '@temporalio/activity';
import { ExecutionControlError } from '../execution-limits/execution-control-error';

type DiscoveryControlCode =
  | 'DISCOVERY_EXECUTION_CONTEXT_INVALID'
  | 'DISCOVERY_FIT_COMPANY_LIMIT'
  | 'DISCOVERY_PROVIDER_COUNT_LIMIT';

/** The outer type records the reason. Older workflows recognize the control-error cause. */
export function discoveryControlFailure(code: DiscoveryControlCode): ApplicationFailure {
  return ApplicationFailure.create({
    type: code,
    message: code,
    nonRetryable: true,
    cause: new ExecutionControlError(code),
  });
}
