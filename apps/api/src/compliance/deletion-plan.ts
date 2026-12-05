import { DeletionSubjectType, SuppressionEntry } from './deletion.types';
import { blindContactKey, PII_PURPOSE } from './pii-crypto';
import { carriesChannel, registryIds, sameChannel, similarNames, verifiedChannels, type PersonalChannel, type PersonObservation } from '../discovery/person-binding';

type Subject = PersonObservation & { id: string };
export function subjectBindings(original: Subject, company: Subject[], shared: PersonalChannel[]) {
  const originalIds = registryIds(original);
  const originalPoints = verifiedChannels(original);
  const channels = originalPoints.filter(point => {
    if (shared.some(p => sameChannel(p, point))) return false;
    const owners = company.filter(person => carriesChannel(person, point));
    return new Set(owners.flatMap(registryIds)).size <= 1 && owners.every(p =>
      verifiedChannels(p).some(other => sameChannel(other, point)));
  });
  const conflicts = (candidate: Subject) => {
    const otherPoints = verifiedChannels(candidate);
    return new Set([...originalIds, ...registryIds(candidate)]).size > 1 ||
      originalPoints.some(p => otherPoints.some(o => o.type === p.type) && !otherPoints.some(o => sameChannel(o, p)));
  };
  const sourceOwners = company.filter(p => registryIds(p).some(id => originalIds.includes(id)));
  const sourceIds = originalIds.length === 1 ? originalIds : [];
  const erase = [original.id];
  const review: string[] = [];
  for (const candidate of company) {
    if (candidate.id === original.id) continue;
    const sameId = registryIds(candidate).some(id => sourceIds.includes(id));
    const samePoint = verifiedChannels(candidate).some(p => channels.some(o => sameChannel(p, o)));
    if ((sameId || samePoint) && !conflicts(candidate)) erase.push(candidate.id);
    else if (sourceOwners.includes(candidate) || originalPoints.some(p => carriesChannel(candidate, p)) ||
      similarNames(original.fullName, candidate.fullName)) review.push(candidate.id);
  }
  return { erase, review, channels, sourceIds };
}

export function buildSuppressionEntries(args: {
  workspaceId: string; subjectType: DeletionSubjectType; emails: string[]; phones?: string[];
  domain?: string | null; companyName?: string | null; bindingKeys?: string[];
}): SuppressionEntry[] {
  const entries: SuppressionEntry[] = [];
  const push = (type: SuppressionEntry['type'], raw: string) => {
    const value = raw.trim().toLowerCase();
    if (value && !entries.some(e => e.type === type && e.value === value))
      entries.push({ type, value, reason: 'legal', protectionClass: 'LEGAL' });
  };
  for (const phone of args.phones ?? []) push('phone', phone);
  for (const email of args.emails) push('email', email);
  for (const key of args.bindingKeys ?? []) push('contact_key',
    blindContactKey(key, { workspaceId: args.workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY }));
  if (args.subjectType === 'company') {
    if (args.domain) push('domain', args.domain);
    if (args.companyName) push('company_name', args.companyName);
  }
  return entries;
}
