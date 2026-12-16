import type { Prisma } from '@prisma/client';
import {
  classifyContactBuyingRole,
  hasProcurementRoleSignal,
  hasProductionHeadSignal,
  hasStrongExecutiveSignal,
  inferOtherDepartment,
  isFrontlineWorkerTitle,
  isNonTargetFunctionalTitle,
} from './buying-committee';

export interface BuyerRoleEvidence {
  title?: string | null;
  department?: string | null;
  buyingRole?: string | null;
  affiliationStatus?: string | null;
  roleStatus?: string | null;
  isTargetRole?: boolean;
}

const buyingDepartments = new Set(['procurement', 'engineering', 'management', 'production']);

const MANAGEMENT_DEPT_RE =
  /(?:(?<!\p{L})(?:executive|leadership|board|general\s+management|gesch[äa]ftsf[üu]hr\p{L}*|gesch[äa]ftsleit\p{L}*|vorstand\p{L}*|direction\s+g[ée]n[ée]rale|direzione\s+generale|direcci[óo]n\s+general|diretoria|directie|zarz[ąa]d\p{L}*)(?!\p{L})|(?:经营|管理层|経営|경영))/iu;
const DESIGN_DEPT_RE = /(?<!\p{L})design(?!\p{L})/iu;

export function normalizeBuyerDepartment(raw?: string | null): string | undefined {
  const dept = raw?.normalize('NFKC').trim().toLowerCase();
  if (!dept || buyingDepartments.has(dept)) return dept;
  if (hasProcurementRoleSignal(dept)) return 'procurement';
  const inferred = inferOtherDepartment(dept);
  if (inferred) return inferred;
  if (DESIGN_DEPT_RE.test(dept)) return 'engineering';
  if (MANAGEMENT_DEPT_RE.test(dept)) return 'management';
  return dept;
}

/** A second purchasing, executive, or production-head responsibility survives a non-target department label.
 * A sales engineer's regional remit or frontline worker title never qualifies as a target buyer role. */
export function isBuyerContact(person: BuyerRoleEvidence): boolean {
  const title = person.title?.normalize('NFKC').trim().toLowerCase();
  if (!title || person.affiliationStatus !== 'CURRENT' ||
      person.roleStatus !== 'CONFIRMED' || person.isTargetRole === false) return false;
  const dept = normalizeBuyerDepartment(person.department);
  const role = classifyContactBuyingRole(title);
  if (role.isTargetRole && role.department && buyingDepartments.has(role.department)) {
    return true;
  }
  if (isFrontlineWorkerTitle(title)) return false;
  const titleDepartment = inferOtherDepartment(title);
  if (titleDepartment === 'sales' || titleDepartment === 'finance' || isNonTargetFunctionalTitle(title)) {
    const commercialDirector = title === 'commercial director' && dept === 'management';
    if (commercialDirector) return true;
    const survivesDualHat =
      hasProcurementRoleSignal(title) ||
      hasStrongExecutiveSignal(title) ||
      (hasProductionHeadSignal(title) && titleDepartment !== 'sales' && titleDepartment !== 'finance');
    return survivesDualHat;
  }
  if (dept && buyingDepartments.has(dept)) return true;
  if (dept && ['sales', 'finance', 'logistics', 'it', 'operations', 'other'].includes(dept)) return false;
  return role.track === 'sourcing' || role.track === 'technical' || role.track === 'executive';
}

/** Only an explicit rejection for this exact title observation applies. A later
 * job or a newer positive observation must not inherit an old exclusion. */
export async function loadExcludedBuyerRoles(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  contacts: readonly { id: string; titleLastSeenAt?: Date | null }[],
): Promise<ReadonlySet<string>> {
  const roleObservations = new Map(contacts.map(c => [c.id, c.titleLastSeenAt?.getTime()]));
  const excludedRoles = new Set<string>();
  if (contacts.length) {
    const rejected = await tx.fieldEvidence.findMany({
      where: { workspaceId, entityType: 'contact', entityId: { in: [...roleObservations.keys()] },
        providerKey: 'decision_maker', field: 'person.profile', value: { path: ['is_target_role'], equals: false } },
      select: { entityId: true, fetchedAt: true },
    });
    for (const row of rejected) {
      if (roleObservations.get(row.entityId) === row.fetchedAt.getTime()) excludedRoles.add(row.entityId);
    }
  }
  return excludedRoles;
}
