import type { Prisma } from '@prisma/client';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from './suppression-value';
import {
  assertWorkspaceSuppressionPolicyLock,
  lockWorkspaceSuppressionPolicy,
  type SuppressionPolicyLockReceipt,
} from './suppression-policy-lock';
import {
  canonicalCompanyAttributesEqual,
  sanitizeCanonicalCompanyAttributes,
} from './canonical-company-attributes';

export type PrecomputedCompanySuppressionDecision = Readonly<{
  canonicalCompanyId: string | null;
  sourceMatched: boolean;
  canonicalMatched: boolean;
  sourceSuppressionIds: readonly string[];
  canonicalSuppressionIds: readonly string[];
}>;

function validatePrecomputedDecision(
  decision: PrecomputedCompanySuppressionDecision,
  prior: { id: string; status: string } | null,
): void {
  const validIds = (ids: readonly string[]) =>
    Array.isArray(ids) && ids.length <= 64 && new Set(ids).size === ids.length &&
    ids.every((id, index) => typeof id === 'string' && id.length > 0 &&
      (index === 0 || ids[index - 1]! < id));
  if (!validIds(decision.sourceSuppressionIds) || !validIds(decision.canonicalSuppressionIds) ||
      decision.sourceMatched !== (decision.sourceSuppressionIds.length > 0) ||
      decision.canonicalMatched !== (decision.canonicalSuppressionIds.length > 0) ||
      decision.canonicalCompanyId !== (prior?.id ?? null) ||
      (!prior && decision.canonicalMatched) ||
      (prior?.status === 'SUPPRESSED' && !decision.sourceMatched && !decision.canonicalMatched)) {
    throw new Error('COMPANY_SUPPRESSION_DECISION_INVALID');
  }
}

/**
 * Final gate for writers that may create a canonical company from a platform
 * fact. The workspace advisory lock orders append-only suppression creation
 * before or after the whole tenant materialization transaction; the writer
 * must call this before reading or writing canonical state.
 */
export async function companyMayBeMaterialized(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  company: { name: string; domain?: string | null },
): Promise<boolean> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  return !companyMatchesSuppression(suppressions, company);
}

/**
 * Signal projections need the existing canonical identity and the materialization decision from
 * the same suppression-policy critical section. Checking only the source-side name is insufficient:
 * an existing canonical row may already carry a domain that is covered by an append-only suppression
 * while its derived SUPPRESSED status is still being reconciled.
 */
export async function loadMaterializableCompanyState(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  dedupeKey: string,
  sourceCompany: { name: string; domain?: string | null },
  options?: {
    knownSuppressions?: ReadonlyArray<{ type: string; value: string }>;
    policyLock?: SuppressionPolicyLockReceipt;
    sanitizeAttributes?: (
      attributes: Record<string, unknown>,
    ) => Record<string, unknown>;
    precomputedSuppressionDecision?: PrecomputedCompanySuppressionDecision;
  },
) {
  if (options?.policyLock) assertWorkspaceSuppressionPolicyLock(options.policyLock, workspaceId);
  else await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const prior = await tx.canonicalCompany.findUnique({
    where: { workspaceId_dedupeKey: { workspaceId, dedupeKey } },
    select: {
      id: true,
      name: true,
      domain: true,
      country: true,
      region: true,
      industry: true,
      employeeCount: true,
      revenueUsd: true,
      dedupeKey: true,
      attributes: true,
      status: true,
      version: true,
      updatedAt: true,
    },
  });
  if (options?.precomputedSuppressionDecision && options.knownSuppressions) {
    throw new Error('COMPANY_SUPPRESSION_DECISION_INVALID');
  }
  const decision = options?.precomputedSuppressionDecision;
  if (decision) validatePrecomputedDecision(decision, prior);
  const suppressions = decision ? null : options?.knownSuppressions ??
    (await tx.suppressionRecord.findMany({
      where: { type: { in: ['domain', 'company_name'] } },
      select: { type: true, value: true },
    }));
  const sourceSuppressed = decision?.sourceMatched ?? companyMatchesSuppression(suppressions!, sourceCompany);
  const canonicalSuppressed = decision?.canonicalMatched ?? (prior ? companyMatchesSuppression(suppressions!, prior) : false);
  const blocked = prior?.status === 'SUPPRESSED' || sourceSuppressed || canonicalSuppressed;
  const sanitizeAttributes = (attributes: Record<string, unknown>) => {
    const governed = sanitizeCanonicalCompanyAttributes(attributes);
    return options?.sanitizeAttributes
      ? options.sanitizeAttributes(governed)
      : governed;
  };
  if (prior && blocked)
    await repairSuppressedCompany(tx, prior, sanitizeAttributes);
  const storedAttributes = prior ? jsonObject(prior.attributes) : {};
  const safePrior = prior
    ? {
        ...prior,
        attributes: sanitizeAttributes(storedAttributes),
      }
    : null;
  return {
    allowed: !blocked,
    prior: safePrior,
    attributesRequireRepair: Boolean(
      prior &&
        safePrior &&
        !canonicalCompanyAttributesEqual(
          storedAttributes,
          safePrior.attributes,
        ),
    ),
  } as const;
}

export interface CompanyExternalProcessingOptions {
  /**
   * Pure read-only preflight mode (e.g. dry-run planning): evaluates the exact same
   * suppression predicate as the default gate without acquiring the write-side
   * workspace advisory lock, calling `repairSuppressedCompany`, or writing back
   * sanitized attributes. Never set `readOnly: true` before an actual external call
   * or database write.
   */
  readonly readOnly?: boolean;
}

/**
 * Final company-level suppression gate for any model/provider/network processing.
 *
 * Candidate queries intentionally keep their cheap status predicate, but legacy rows and a
 * suppression committed after candidate loading can leave that derived status stale. This gate
 * therefore rereads both the company and the append-only source of truth immediately before the
 * external action. A canonical raw match repairs the derived status in the same tenant transaction
 * unless `options.readOnly` is explicitly true.
 */
export async function companyMayUseExternalProcessing(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  options?: CompanyExternalProcessingOptions,
): Promise<boolean> {
  const readOnly = options?.readOnly === true;
  if (!readOnly) {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  }
  const company = await tx.canonicalCompany.findUnique({
    where: { id: companyId },
    select: { id: true, name: true, domain: true, status: true, attributes: true },
  });
  if (!company) return false;
  if (company.status === 'SUPPRESSED') {
    if (!readOnly) {
      await repairSuppressedCompany(tx, company);
    }
    return false;
  }

  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  if (!companyMatchesSuppression(suppressions, company)) {
    if (!readOnly) {
      const attributes = jsonObject(company.attributes);
      const sanitized = sanitizeCanonicalCompanyAttributes(attributes);
      if (!canonicalCompanyAttributesEqual(sanitized, attributes)) {
        await tx.canonicalCompany.updateMany({
          where: { id: company.id, status: { not: 'SUPPRESSED' } },
          data: {
            attributes: sanitized as Prisma.InputJsonValue,
            version: { increment: 1 },
          },
        });
      }
    }
    return true;
  }

  if (!readOnly) {
    await repairSuppressedCompany(tx, company);
  }
  return false;
}

/**
 * Pure read-only variant of {@link companyMayUseExternalProcessing} for dry-run prechecks:
 * exact same suppression decision, zero database writes, and zero advisory-lock contention.
 */
export function companyMayUseExternalProcessingReadOnly(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<boolean> {
  return companyMayUseExternalProcessing(tx, workspaceId, companyId, { readOnly: true });
}

/**
 * Batch variant of {@link companyMayUseExternalProcessing}: one tenant transaction, one policy
 * lock, one suppression read for up to N companies. Returns the ids still allowed to reach the
 * wire; the caller must treat any missing id as denied (fail-closed).
 *
 * ch08 §3.1.5：quickJudge 批量协议在每次物理出网前用本函数重做逐家校验——预检（TOCTOU 窗口）
 * 与 wire 之间新增的禁联 / 主体失效 / DSR 撤权不允许送进模型。
 */
export async function companyMayUseExternalProcessingMany(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyIds: readonly string[],
): Promise<Set<string>> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const ids = [...new Set(companyIds)];
  if (ids.length === 0) return new Set();
  const companies = await tx.canonicalCompany.findMany({
    where: { id: { in: ids } },
    select: { id: true, name: true, domain: true, status: true, attributes: true },
  });
  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  const allowed = new Set<string>();
  for (const company of companies) {
    if (company.status === 'SUPPRESSED') {
      await repairSuppressedCompany(tx, company);
      continue;
    }
    if (!companyMatchesSuppression(suppressions, company)) {
      const attributes = jsonObject(company.attributes);
      const sanitized = sanitizeCanonicalCompanyAttributes(attributes);
      if (!canonicalCompanyAttributesEqual(sanitized, attributes)) {
        await tx.canonicalCompany.updateMany({
          where: { id: company.id, status: { not: 'SUPPRESSED' } },
          data: {
            attributes: sanitized as Prisma.InputJsonValue,
            version: { increment: 1 },
          },
        });
      }
      allowed.add(company.id);
      continue;
    }
    await repairSuppressedCompany(tx, company);
  }
  return allowed;
}

/**
 * Commit-side state for provider/model results. The caller must merge only its owned namespaces
 * into the returned current attributes and write in the same transaction. This closes the window
 * between the last physical wire and database commit without holding a transaction across I/O.
 */
export async function loadCompanyForSuppressionSafeWrite(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<{
  id: string;
  name: string;
  domain: string | null;
  country: string | null;
  industry: string | null;
  employeeCount: number | null;
  attributes: Record<string, unknown>;
} | null> {
  await lockWorkspaceSuppressionPolicy(tx, workspaceId);
  const company = await tx.canonicalCompany.findUnique({
    where: { id: companyId },
    select: {
      id: true,
      name: true,
      domain: true,
      country: true,
      industry: true,
      employeeCount: true,
      status: true,
      attributes: true,
    },
  });
  if (!company) return null;

  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  if (company.status === 'SUPPRESSED' || companyMatchesSuppression(suppressions, company)) {
    await repairSuppressedCompany(tx, company);
    return null;
  }

  const attributes = sanitizeCanonicalCompanyAttributes(
    jsonObject(company.attributes),
  );
  const mailbox = canonicalizeSuppressionValue(
    'email',
    typeof attributes.contact_email === 'string' ? attributes.contact_email : '',
  );
  const mailboxDomain = mailbox ? canonicalizeSuppressionValue('domain', mailbox.split('@')[1]) : null;
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressions.filter((row) => row.type === 'domain').map((row) => row.value),
  );
  const mailboxSuppressed = !!mailbox && !!mailboxDomain && suppressedDomains.has(mailboxDomain);
  const base = {
    id: company.id,
    name: company.name,
    domain: company.domain ?? null,
    country: company.country ?? null,
    industry: company.industry ?? null,
    employeeCount: company.employeeCount ?? null,
  };
  if (!mailboxSuppressed) return { ...base, attributes };
  const { contact_email: _removedMailbox, ...safeAttributes } = attributes;
  return { ...base, attributes: safeAttributes };
}

/**
 * Linearization point for a physical action concerning a named contact. A suppression committed
 * before this short transaction is observed and denies the call; an authorization committed first
 * defines the action as already started. No DB transaction is held across provider/network latency.
 */
export async function contactMayUseExternalProcessing(
  tx: Prisma.TransactionClient,
  args: { workspaceId: string; contactId: string; email?: string },
): Promise<boolean> {
  await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
  const contact = await tx.canonicalContact.findUnique({
    where: { id: args.contactId },
    select: {
      fullName: true,
      company: {
        select: {
          id: true,
          name: true,
          domain: true,
          status: true,
          dedupeKey: true,
          attributes: true,
        },
      },
    },
  });
  if (!contact) return false;
  if (contact.company.status === 'SUPPRESSED') {
    await repairSuppressedCompany(tx, contact.company);
    return false;
  }

  const suppressions = await tx.suppressionRecord.findMany({
    where: { type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  if (companyMatchesSuppression(suppressions, contact.company)) {
    await repairSuppressedCompany(tx, contact.company);
    return false;
  }

  if (args.email) {
    const email = canonicalizeSuppressionValue('email', args.email);
    if (!email) return false;
    const emailDomain = canonicalizeSuppressionValue('domain', email.split('@')[1]);
    const suppressedDomains = canonicalizeSuppressionValues(
      'domain',
      suppressions.filter((row) => row.type === 'domain').map((row) => row.value),
    );
    if (!!emailDomain && suppressedDomains.has(emailDomain)) return false;
  }
  return true;
}

async function repairSuppressedCompany(
  tx: Prisma.TransactionClient,
  company: { id: string; status: string; attributes?: unknown },
  sanitizeAttributes?: (
    attributes: Record<string, unknown>,
  ) => Record<string, unknown>,
): Promise<void> {
  const attributes = jsonObject(company.attributes);
  const governed = sanitizeCanonicalCompanyAttributes(attributes);
  const sanitized = sanitizeAttributes
    ? sanitizeAttributes(governed)
    : governed;
  const { contact_email: _removedContactEmail, ...safeAttributes } = sanitized;
  const attributesChanged = JSON.stringify(safeAttributes) !== JSON.stringify(attributes);

  if (company.status !== 'SUPPRESSED') {
    const repaired = await tx.canonicalCompany.updateMany({
      where: { id: company.id, status: { not: 'SUPPRESSED' } },
      data: {
        status: 'SUPPRESSED',
        ...(attributesChanged
          ? { attributes: safeAttributes as Prisma.InputJsonValue }
          : {}),
        version: { increment: 1 },
      },
    });
    if (repaired.count > 0 || !attributesChanged) return;
  } else if (!attributesChanged) {
    return;
  }

  // A concurrent derived-status repair may win the conditional update. Re-read the current
  // JSON before scrubbing so an old snapshot cannot restore unrelated attributes.
  const current = await tx.canonicalCompany.findUnique({
    where: { id: company.id },
    select: { attributes: true },
  });
  const currentAttributes = jsonObject(current?.attributes);
  const currentGoverned = sanitizeCanonicalCompanyAttributes(currentAttributes);
  const currentSanitized = sanitizeAttributes
    ? sanitizeAttributes(currentGoverned)
    : currentGoverned;
  const { contact_email: _currentMailbox, ...currentSafeAttributes } = currentSanitized;
  if (
    JSON.stringify(currentSafeAttributes) === JSON.stringify(currentAttributes)
  )
    return;
  await tx.canonicalCompany.updateMany({
    where: { id: company.id },
    data: { attributes: currentSafeAttributes as Prisma.InputJsonValue, version: { increment: 1 } },
  });
}

function jsonObject(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}
