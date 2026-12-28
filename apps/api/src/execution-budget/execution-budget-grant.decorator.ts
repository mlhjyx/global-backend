import { applyDecorators, createParamDecorator, type ExecutionContext } from '@nestjs/common';
import { ApiHeader, ApiResponse } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { EXECUTION_ERROR_SCHEMA } from '../execution-limits/execution-http-boundary';

export { asExecutionHttpBoundary as asExecutionBudgetHttpBoundary } from '../execution-limits/execution-http-boundary';

export const EXECUTION_BUDGET_GRANT_HEADER = 'X-Execution-Budget-Grant';

/** Extracts the compact grant exactly once. The value is never logged or persisted. */
export const ExecutionBudgetGrant = createParamDecorator(
  (_data: unknown, context: ExecutionContext): string | undefined => {
    const request = context.switchToHttp().getRequest<{
      headers?: Record<string, unknown>;
    }>();
    const value = request.headers?.[EXECUTION_BUDGET_GRANT_HEADER.toLowerCase()];
    return typeof value === 'string' ? value : undefined;
  },
);

export function ApiExecutionBudgetGrant(options?: {
  additionalForbiddenCodes?: readonly string[];
  optionalForVersionedOperation?: boolean;
  /** Operation-specific 409 codes, listed in the response description; the schema stays open. */
  additionalConflictCodes?: readonly string[];
}): MethodDecorator {
  const additionalForbiddenCodes = options?.additionalForbiddenCodes ?? [];
  const conflictCodes = [
    'EXECUTION_BUDGET_GRANT_REUSED',
    ...(options?.additionalConflictCodes ?? []),
  ];
  const forbiddenCodes = [
    'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH',
    'EXECUTION_BUDGET_AUTHORITY_REVOKED',
    ...additionalForbiddenCodes,
  ];
  const forbiddenSchema: SchemaObject =
    additionalForbiddenCodes.length === 0
      ? EXECUTION_ERROR_SCHEMA
      : {
          ...EXECUTION_ERROR_SCHEMA,
          properties: {
            error: {
              type: 'object',
              additionalProperties: false,
              required: ['code', 'message'],
              properties: {
                code: { type: 'string', enum: forbiddenCodes },
                message: { type: 'string' },
              },
            },
          },
        };
  return applyDecorators(
    ApiHeader({
      name: EXECUTION_BUDGET_GRANT_HEADER,
      required: !options?.optionalForVersionedOperation,
      schema: { type: 'string', minLength: 1, maxLength: 16_384 },
      description: options?.optionalForVersionedOperation
        ? 'SaaS signed authority for legacy requests. Discovery execution contract v3 uses the authenticated tenant identity.'
        : 'SaaS signed authority bound to this exact workspace mutation',
    }),
    ApiResponse({
      status: 402,
      description:
        'EXECUTION_BUDGET_GRANT_REQUIRED, EXECUTION_BUDGET_GRANT_INVALID, EXECUTION_BUDGET_GRANT_EXPIRED or EXECUTION_BUDGET_AUTHORITY_EXHAUSTED',
      schema: EXECUTION_ERROR_SCHEMA,
    }),
    ApiResponse({
      status: 403,
      description:
        additionalForbiddenCodes.length === 0
          ? 'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH or EXECUTION_BUDGET_AUTHORITY_REVOKED'
          : forbiddenCodes.join(' or '),
      schema: forbiddenSchema,
    }),
    ApiResponse({
      status: 409,
      description:
        conflictCodes.length === 1
          ? conflictCodes[0]
          : `${conflictCodes.slice(0, -1).join(', ')} or ${conflictCodes.at(-1)}`,
      schema: EXECUTION_ERROR_SCHEMA,
    }),
    ApiResponse({
      status: 503,
      description: 'EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE',
      schema: EXECUTION_ERROR_SCHEMA,
    }),
  );
}
