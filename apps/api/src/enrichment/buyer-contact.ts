import { classifyContactBuyingRole, inferOtherDepartment } from './buying-committee';

export interface BuyerRoleEvidence {
  title?: string | null;
  department?: string | null;
  buyingRole?: string | null;
  affiliationStatus?: string | null;
  roleStatus?: string | null;
  isTargetRole?: boolean;
}

const buyingDepartments = new Set(['procurement', 'engineering', 'management', 'production']);

export function normalizeBuyerDepartment(raw?: string | null): string | undefined {
  const dept = raw?.normalize('NFKC').trim().toLowerCase();
  if (!dept || buyingDepartments.has(dept)) return dept;
  if (/^(?:manufacturing|fertigung|produktion)$/u.test(dept)) return 'production';
  if (/^(?:design|konstruktion|r&d)$/u.test(dept)) return 'engineering';
  if (/^(?:executive|geschäftsführung)$/u.test(dept)) return 'management';
  return inferOtherDepartment(dept) ?? dept;
}

/** A second purchasing or executive responsibility survives a sales/finance title.
 * A sales engineer's regional remit alone is not group management. */
export function isBuyerContact(person: BuyerRoleEvidence): boolean {
  const title = person.title?.normalize('NFKC').trim().toLowerCase();
  if (!title || person.affiliationStatus !== 'CURRENT' ||
      person.roleStatus !== 'CONFIRMED' || person.isTargetRole === false) return false;
  const dept = normalizeBuyerDepartment(person.department);
  const titleDepartment = inferOtherDepartment(title);
  const { track } = classifyContactBuyingRole(title);
  if (titleDepartment === 'sales' || titleDepartment === 'finance') {
    const purchasing = track === 'sourcing' || /einkauf|beschaffung|innkjøp/u.test(title);
    const executive = /geschäftsführ|inhaber|\b(?:owner|founder|ceo|general manager|managing director)\b/u.test(title);
    const commercialDirector = title === 'commercial director' && dept === 'management';
    if (!purchasing && !commercialDirector && (!executive || /\bsales engineer\b/u.test(title))) return false;
    if (!dept) return true;
  }
  if (dept && buyingDepartments.has(dept)) return true;
  if (dept && ['sales', 'finance', 'logistics', 'it', 'operations', 'other'].includes(dept)) return false;
  return track === 'sourcing' || track === 'technical' || track === 'executive';
}
