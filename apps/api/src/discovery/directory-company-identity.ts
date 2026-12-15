import { companyRegistration } from './streaming/qualification-evidence';
import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { companyIdentity, normalizeDomain, normalizeIdentifier, type CompanyIdentifier, type IdentityKey } from './identity';

interface DirectorySubject {
  name: string;
  country?: string;
  domain?: string;
  identifier?: CompanyIdentifier;
  attributes?: Record<string, unknown>;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.normalize('NFKC').trim().toLowerCase().replace(/\s+/gu, ' ') : '';
}

function hash(parts: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

function object(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function facts(rec: DirectorySubject) {
  const attrs = rec.attributes ?? {};
  const registry = object(attrs.registry);
  const [scheme = '', scope] = text(rec.identifier?.scheme).split(':');
  const number = (kind: string, attr: unknown) =>
    normalizeIdentifier({ scheme: kind, value: text(attr ?? (scheme === kind ? rec.identifier?.value : undefined)) });
  const registration = number('registry-id', attrs.registration_number ?? registry.registration_number ?? registry.reg_number);
  const uk = companyRegistration(attrs);
  const vat = number('vat-id', attrs.vat_id ?? registry.vat_id);
  const country = text(rec.country);
  const domain = normalizeDomain(rec.domain);
  const name = text(rec.name);
  const source = text(attrs.source_directory);
  const address = [attrs.listing_location, attrs.city, attrs.postal_code, attrs.address_line_1,
    attrs.address_line_2, attrs.state, attrs.province].map(text);
  return {
    name, country, domain, source, registration, vat, address,
    uk,
    evidence: [country, domain, registration, vat, ...address, uk],
    invalidScope: !!(scope && country && ['registry-id', 'vat-id'].includes(scheme) && scope !== country),
  };
}

// Called under materializeRawCompanies' workspace transaction lock. The first digest
// groups exact legal names (including suffixes), the second separates conflicting
// observations. Both lookups use the workspace/dedupe_key index, even without a domain.
export async function directoryCompanyIdentity(
  tx: Prisma.TransactionClient, workspaceId: string, rec: DirectorySubject, directory = true,
): Promise<IdentityKey> {
  const legacy = companyIdentity(rec);
  const incoming = facts(rec);
  const { name, country, domain, source, registration, vat } = incoming;
  const prefix = 'directory:' + hash([name]) + ':';
  const observation = [incoming.evidence, source, normalizeIdentifier(rec.identifier)];
  const candidate = prefix + hash(observation);
  const keys = new Set([legacy.dedupeKey, companyIdentity({ name: rec.name, country }).dedupeKey]);
  const identifier = companyIdentity({ ...rec, domain: null });
  if (identifier.matchRule === 'identifier_exact') keys.add(identifier.dedupeKey);
  for (const id of [registration, vat]) {
    if (!id) continue;
    keys.add('id:' + id);
    if (country) keys.add('id:' + id.replace(':', ':' + country + ':'));
  }

  const limit = 64;
  const select = { dedupeKey: true, name: true, country: true, domain: true, attributes: true } as const;
  let existing = await tx.canonicalCompany.findMany({
    where: { workspaceId, OR: [
      { dedupeKey: { in: [...keys] } },
      { dedupeKey: { gte: prefix + '0'.repeat(64), lte: prefix + 'f'.repeat(64) } },
    ] },
    select,
    take: limit + 1,
  });
  // Never infer uniqueness from a truncated cohort. In that case only reuse
  // direct identities, and check fallback keys before writing.
  const overflow = existing.length > limit;
  const alternatives = [candidate, prefix + hash([...observation, 1]), prefix + hash([...observation, 2])];
  if (overflow) {
    existing = await tx.canonicalCompany.findMany({
      where: { workspaceId, dedupeKey: { in: [...keys, ...alternatives] } }, select,
    });
  }
  // 同一域名可以由多个法人共用。仅比较同一登记体系内的明确编号。
  if (!directory && !existing.some(row => {
    const attrs = object(row.attributes);
    if (row.dedupeKey.startsWith('directory:') || attrs.source_directory) return true;
    if (row.dedupeKey !== legacy.dedupeKey) return false;
    const prior = facts({ name: row.name, attributes: attrs, country: row.country ?? undefined });
    return (incoming.uk && prior.uk && incoming.uk !== prior.uk) ||
      (incoming.country && incoming.country === prior.country &&
        ((registration && prior.registration && registration !== prior.registration) ||
         (vat && prior.vat && vat !== prior.vat)));
  })) return legacy;

  const matches: IdentityKey[] = [];
  for (const row of existing) {
    const prior = facts({
      name: row.name, country: row.country ?? undefined, domain: row.domain ?? undefined,
      attributes: object(row.attributes),
    });
    // HRB and state registration numbers are local to an authority. Even an exact
    // number cannot override a different legal name, country, domain or branch.
    if (incoming.invalidScope || name !== prior.name ||
        incoming.evidence.some((v, i) => v && prior.evidence[i] && v !== prior.evidence[i])) continue;
    const sameDomain = domain && domain === prior.domain;
    const sameSource = source && source === prior.source;
    const sameCountry = country && country === prior.country;
    if (!sameCountry && !sameDomain && !sameSource) continue;
    const sameVat = vat && vat === prior.vat;
    const sameRegistration = registration && registration === prior.registration;
    const sharedAddress = incoming.address.slice(1).some((part, i) => part && part === prior.address[i + 1]);
    if (!sameDomain && !sameSource && !sameVat && !sameRegistration && !sharedAddress &&
        !row.dedupeKey.startsWith('n:') && !row.dedupeKey.startsWith('id:')) continue;
    const match: IdentityKey = {
      dedupeKey: row.dedupeKey,
      matchRule: sameVat || sameRegistration || row.dedupeKey.startsWith('id:') ? 'identifier_exact'
        : sameDomain ? 'domain_exact' : 'name_country',
    };
    if (!directory && row.dedupeKey === identifier.dedupeKey && identifier.matchRule === 'identifier_exact') {
      return match;
    }
    matches.push(match);
  }
  if (!directory) {
    const direct = matches.find(m => m.dedupeKey === legacy.dedupeKey);
    if (direct) return direct;
  }
  if (!overflow && matches.length === 1) return matches[0]!;
  if (!directory && !existing.some(r => r.dedupeKey === legacy.dedupeKey)) return legacy;
  // A previously sparse candidate may now contain conflicting evidence. Never
  // upsert through that occupied key just because its original digest matched.
  const occupied = new Set(existing.map(row => row.dedupeKey));
  const dedupeKey = alternatives.find(k => !occupied.has(k) || matches.some(m => m.dedupeKey === k));
  if (!dedupeKey) throw new Error('DIRECTORY_IDENTITY_CONFLICT');
  return { dedupeKey, matchRule: 'name_country' };
}
