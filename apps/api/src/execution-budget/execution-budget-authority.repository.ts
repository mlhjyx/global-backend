import { Prisma } from '@prisma/client';
import { ExecutionBudgetGrantError, type ExecutionBudgetGrantErrorCode } from './execution-budget-authority.types';

export const EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE = Symbol(
  'EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE',
);

type PlatformWriterPrincipal = Readonly<{
  sessionUser: string;
  currentUser: string;
  canLogin: boolean;
  superuser: boolean;
  bypassRls: boolean;
  createDb: boolean;
  createRole: boolean;
  replication: boolean;
  inherit: boolean;
  memberships: string[];
}>;

const DATABASE_ERROR_CODES = [
  'EXECUTION_BUDGET_GRANT_INVALID',
  'EXECUTION_BUDGET_GRANT_EXPIRED',
  'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH',
  'EXECUTION_BUDGET_GRANT_REUSED',
  'EXECUTION_BUDGET_AUTHORITY_REVOKED',
  'EXECUTION_BUDGET_AUTHORITY_EXHAUSTED',
] as const satisfies readonly ExecutionBudgetGrantErrorCode[];

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

type TrustedDatabaseMarker =
  | (typeof DATABASE_ERROR_CODES)[number]
  | 'TOOL_BUDGET_UNSETTLED_OPERATIONS'
  | 'EXECUTION_BUDGET_AUTHORITY_LIFECYCLE_UNAVAILABLE';

function unavailable(): ExecutionBudgetGrantError {
  return new ExecutionBudgetGrantError(
    'EXECUTION_BUDGET_VERIFICATION_UNAVAILABLE',
  );
}

/**
 * Converts database implementation details into the public authority contract.
 * Callers must never rethrow the original persistence error.
 */
export function mapExecutionBudgetPersistenceError(error: unknown): Error {
  if (error instanceof ExecutionBudgetGrantError) return error;
  return trustedExecutionBudgetGrantError(error) ?? unavailable();
}

/**
 * The authority-contract error for an exact trusted database marker
 * (P2010, SQLSTATE P0001, message `ERROR: <code>`), or undefined for anything
 * else. Unlike mapExecutionBudgetPersistenceError it does not turn other
 * failures into VERIFICATION_UNAVAILABLE, so a caller can keep a genuine
 * database error (deadlock, timeout, invariant) as it is.
 */
export function trustedExecutionBudgetGrantError(
  error: unknown,
): ExecutionBudgetGrantError | undefined {
  const code = DATABASE_ERROR_CODES.find((candidate) =>
    isTrustedExecutionBudgetDatabaseMarker(error, candidate),
  );
  return code ? new ExecutionBudgetGrantError(code) : undefined;
}

export function isExecutionBudgetUuid(value: unknown): value is string {
  return typeof value === 'string' && UUID_PATTERN.test(value);
}

export function isTrustedExecutionBudgetDatabaseMarker(
  error: unknown,
  marker: TrustedDatabaseMarker,
): boolean {
  try {
    if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
    const errorDescriptors = Object.getOwnPropertyDescriptors(error);
    const code = errorDescriptors.code;
    const meta = errorDescriptors.meta;
    if (
      !code ||
      !('value' in code) ||
      code.value !== 'P2010' ||
      !meta ||
      !('value' in meta) ||
      !meta.value ||
      typeof meta.value !== 'object'
    ) {
      return false;
    }
    const metaDescriptors = Object.getOwnPropertyDescriptors(meta.value);
    const sqlState = metaDescriptors.code;
    const message = metaDescriptors.message;
    return Boolean(
      sqlState &&
      'value' in sqlState &&
      sqlState.value === 'P0001' &&
      message &&
      'value' in message &&
      message.value === `ERROR: ${marker}`,
    );
  } catch {
    return false;
  }
}

export function assertExecutionBudgetAuthorityId(value: string): void {
  if (!isExecutionBudgetUuid(value)) {
    throw new ExecutionBudgetGrantError('EXECUTION_BUDGET_GRANT_INVALID');
  }
}

export function assertExecutionBudgetScopeKey(
  value: string,
  options: { allowPlatform: boolean },
): void {
  if (value === 'platform') {
    if (options.allowPlatform) return;
    throw new ExecutionBudgetGrantError(
      'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH',
    );
  }
  if (!isExecutionBudgetUuid(value)) {
    throw new ExecutionBudgetGrantError(
      'EXECUTION_BUDGET_GRANT_SCOPE_MISMATCH',
    );
  }
}

function platformWriterPrincipalQuery(): Prisma.Sql {
  return Prisma.sql`
    SELECT
      session_user::text AS "sessionUser",
      current_user::text AS "currentUser",
      principal.rolcanlogin AS "canLogin",
      principal.rolsuper AS "superuser",
      principal.rolbypassrls AS "bypassRls",
      principal.rolcreatedb AS "createDb",
      principal.rolcreaterole AS "createRole",
      principal.rolreplication AS "replication",
      principal.rolinherit AS "inherit",
      COALESCE(ARRAY(
        SELECT granted.rolname::text
          FROM pg_catalog.pg_auth_members membership
          JOIN pg_catalog.pg_roles granted
            ON granted.oid = membership.roleid
         WHERE membership.member = principal.oid
         ORDER BY granted.rolname
      ), ARRAY[]::text[]) AS "memberships"
    FROM pg_catalog.pg_roles principal
    WHERE principal.rolname = session_user
  `;
}

function isAuthorizedPlatformWriterPrincipal(
  rows: readonly PlatformWriterPrincipal[],
): boolean {
  const principal = rows[0];
  return Boolean(
    rows.length === 1 &&
    principal &&
    principal.sessionUser === principal.currentUser &&
    principal.canLogin &&
    !principal.superuser &&
    !principal.bypassRls &&
    !principal.createDb &&
    !principal.createRole &&
    !principal.replication &&
    principal.inherit &&
    Array.isArray(principal.memberships) &&
    principal.memberships.length === 1 &&
    principal.memberships[0] === 'execution_budget_platform_writer',
  );
}

export async function attestExecutionBudgetPlatformWriterTransaction(
  transaction: Prisma.TransactionClient,
): Promise<void> {
  const principal = await transaction.$queryRaw<PlatformWriterPrincipal[]>(
    platformWriterPrincipalQuery(),
  );
  if (!isAuthorizedPlatformWriterPrincipal(principal)) throw unavailable();
}
