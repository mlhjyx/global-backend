import type { Prisma } from '@prisma/client';
import {
  carriesChannel, loadCompanyPeople, otherCompanyClaimsChannel, registryIds, sameChannel,
  similarNames, verifiedChannels, type PersonalChannel,
} from './person-binding';

export interface PersonResolveHit {
  contactId: string;
  matchRule: 'external_id' | 'email_exact' | 'phone_exact' | 'linkedin_exact' | 'roster_target';
}

export async function resolvePersonIdentity(tx: Prisma.TransactionClient, input: {
  workspaceId: string;
  companyId: string;
  fullName: string;
  channels: PersonalChannel[];
  published: boolean;
  registryValues: string[];
}): Promise<{ hit: PersonResolveHit | null; ambiguous: boolean }> {
  const people = await loadCompanyPeople(tx, input.workspaceId, input.companyId);
  const matches = new Map<string, PersonResolveHit['matchRule']>();
  const claimedBy = new Set<string>();
  for (const channel of input.channels) {
    const owners = people.filter(person => carriesChannel(person, channel));
    owners.forEach(person => claimedBy.add(person.id));
    const [owner] = owners;
    if (!input.published || owners.length !== 1 || !owner ||
        !similarNames(input.fullName, owner.fullName) ||
        !verifiedChannels(owner).some(p => sameChannel(p, channel))) continue;
    if (!await otherCompanyClaimsChannel(tx, input.workspaceId, input.companyId, channel))
      matches.set(owner.id, `${channel.type}_exact`);
  }
  for (const person of people) {
    if (registryIds(person).some(id => input.registryValues.includes(id))) matches.set(person.id, 'external_id');
  }
  if (matches.size === 1 && input.registryValues.length <= 1) {
    const [contactId, matchRule] = [...matches][0]!;
    const candidate = people.find(p => p.id === contactId)!;
    const idConflict = new Set([...registryIds(candidate), ...input.registryValues]).size > 1;
    const bound = verifiedChannels(candidate);
    const pointConflict = input.channels.some(c => bound.some(p => p.type === c.type) &&
      !bound.some(p => sameChannel(p, c)));
    if (!idConflict && !pointConflict && [...claimedBy].every(id => id === contactId))
      return { hit: { contactId, matchRule }, ambiguous: false };
  }
  return { hit: null, ambiguous: matches.size > 0 || claimedBy.size > 0 ||
    input.registryValues.length > 1 || people.some(p => similarNames(input.fullName, p.fullName)) };
}
