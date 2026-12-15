import { classifyContactBuyingRole, inferOtherDepartment } from './buying-committee';

export interface BuyerRoleEvidence {
  title?: string | null;
  department?: string | null;
  buyingRole?: string | null;
  affiliationStatus?: string | null;
  roleStatus?: string | null;
  isTargetRole?: boolean;
}

/** 职务相关性独立于渠道所有权。模型的明确否定不能被经理头衔覆盖。 */
export function isBuyerContact(person: BuyerRoleEvidence): boolean {
  if (!person.title?.trim() || person.affiliationStatus !== 'CURRENT' ||
    person.roleStatus !== 'CONFIRMED' || person.isTargetRole === false || person.buyingRole === 'unknown') return false;
  // The legacy title classifier treats CFO and VP Sales as executives, and Sales
  // Engineer as technical. Do not upgrade them solely on that inferred track.
  const titleDepartment = inferOtherDepartment(person.title.toLowerCase());
  if (titleDepartment === 'sales' || titleDepartment === 'finance') return false;
  const dept = person.department?.trim().toLowerCase();
  const role = person.buyingRole;
  if (dept === 'procurement') return true;
  if (dept === 'engineering') return role === 'technical_buyer' || role === 'technical_evaluator' || role === 'decision_maker';
  if (dept === 'management' || dept === 'production') return role === 'decision_maker' || role === 'economic_buyer';
  if (dept) return false;
  const { track } = classifyContactBuyingRole(person.title);
  return track === 'sourcing' || track === 'technical' || track === 'executive';
}
