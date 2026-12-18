import { isIso3166Alpha2 } from '../common/iso3166';
import { evaluationRegion } from '../evaluation/keys';
import { iso2FromVat } from './company-normalization';
import { isValidEuVat } from './website-profile/eu-vat';
import { companyRegistration } from './streaming/qualification-evidence';
import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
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

function identifierScope(kind: string, scope: string): string {
  if (kind === 'vat-id') {
    if (scope === 'xi' || scope === 'uk') return 'gb';
    if (scope === 'el') return 'gr';
  }
  return text(evaluationRegion(scope));
}

// A tax jurisdiction is a clue, not the company's location. Use the original
// field here: stripping punctuation from "No. 123456789" would suggest Norway.
function vatJurisdiction(value: unknown): string {
  const raw = text(value);
  if (!raw || /^no\s*\./u.test(raw)) return '';
  const compact = raw.replace(/[\s.-]/gu, '').toUpperCase();
  // Distinguish the label "No" from a Norwegian tax reference.
  if (compact.startsWith('NO')) return /^NO\d{9}MVA$/u.test(compact) ? 'no' : '';
  if (compact.startsWith('CN')) return /^CN[A-Z0-9]{18}$/u.test(compact) ? 'cn' : '';
  if (compact.startsWith('NL')) return /^NL\d{9}B\d{2}$/u.test(compact) ? 'nl' : '';
  if (/^(GB|XI|UK)(?:\d{9}(?:\d{3})?|(?:GD|HA)\d{3})$/u.test(compact)) return 'gb';
  if (/^CHE\d{9}(?:MWST|TVA|IVA)?$/u.test(compact)) return 'ch';
  // Retain numeric prefix hints for legacy values without implying checksum validity.
  if (!/^[A-Z]{2}\d{6,15}$/u.test(compact) && !isValidEuVat(compact)) return '';
  return text(iso2FromVat(compact));
}

function facts(rec: DirectorySubject) {
  const attrs = rec.attributes ?? {};
  const registry = object(attrs.registry);
  const [scheme = '', scope] = text(rec.identifier?.scheme).split(':');
  const number = (kind: string, attr: unknown) =>
    normalizeIdentifier({ scheme: kind, value: text(attr ?? (scheme === kind ? rec.identifier?.value : undefined)) });
  const registration = number('registry-id', attrs.registration_number ?? registry.registration_number ?? registry.reg_number);
  const uk = companyRegistration(attrs);
  const rawVat = attrs.vat_id ?? registry.vat_id ?? (scheme === 'vat-id' ? rec.identifier?.value : undefined);
  const vat = number('vat-id', rawVat);
  const vatScope = vatJurisdiction(rawVat);
  const country = text(rec.country);
  // Keep raw spellings for lookup and existing observation digests. Compare aliases symmetrically.
  const countryKey = text(evaluationRegion(country));
  const domain = normalizeDomain(rec.domain);
  const name = text(rec.name);
  const source = text(attrs.source_directory);
  // URL paths can be case sensitive even when the group domain is shared.
  const website = typeof attrs.website_url === 'string'
    ? attrs.website_url.trim().replace(/^https?:\/\/(?:www\.)?([^/?#]+)/iu,
      (_, host: string) => 'https://' + host.toLowerCase()).replace(/\/+$/u, '')
    : '';
  const address = [attrs.listing_location, attrs.city, attrs.postal_code, attrs.address_line_1,
    attrs.address_line_2, attrs.state, attrs.province].map(text);
  return {
    name, country, countryKey, domain, source, website, registration, vat, vatScope, address,
    uk,
    registryScope: scheme === 'registry-id' && scope ? identifierScope(scheme, scope) : '',
    evidence: [countryKey, domain, registration, vat, ...address, uk],
    invalidScope: !!(scope && country && ['registry-id', 'vat-id'].includes(scheme) && identifierScope(scheme, scope) !== countryKey),
  };
}

// Earlier materializations may only carry registration evidence in the linked raw record.
// Read the identifier and its own jurisdiction only from permitted, live records.
async function linkedIdentifiers(
  tx: Prisma.TransactionClient, workspaceId: string, companyIds: string[], incoming: ReturnType<typeof facts>,
  registryBackfillIssuer: string,
) {
  const evidence = new Map<string, 'vat' | 'registration' | 'conflict' | 'foreign'>();
  const domesticRegistrations = new Set<string>();
  const foreignLocations = new Set<string>();
  const unscopedDifferences = new Set<string>();
  const confirmedScopedKeys = new Set<string>();
  const repeatedForeignVat = new Set<string>();
  const scopedRegistryBackfills = new Set<string>();
  const result = { evidence, domesticRegistrations, foreignLocations, repeatedForeignVat, scopedRegistryBackfills };
  if (!companyIds.length) return result;
  const rows = await tx.$queryRaw<{ id: string; scheme: string; value: string; country: string | null }[]>(Prisma.sql`
    SELECT DISTINCT l.canonical_id AS id, r.payload #>> '{identifier,scheme}' AS scheme,
           r.payload #>> '{identifier,value}' AS value, r.payload ->> 'country' AS country
    FROM public.identity_link l
    JOIN public.raw_source_record r ON r.workspace_id = l.workspace_id AND r.id = l.raw_record_id
    WHERE l.workspace_id = ${workspaceId}::uuid AND l.canonical_type = 'company'
      AND l.canonical_id IN (${Prisma.join(companyIds.map(id => Prisma.sql`${id}::uuid`))})
      AND r.ingest_status = 'ACCEPTED' AND r.ingest_version = 'raw-source/v2'
      AND r.expired_at IS NULL AND (r.expires_at IS NULL OR r.expires_at > CURRENT_TIMESTAMP)
      AND jsonb_typeof(r.payload #> '{identifier,scheme}') = 'string'
      AND jsonb_typeof(r.payload #> '{identifier,value}') = 'string'
      AND NOT EXISTS (
        SELECT 1 FROM public.raw_source_governance_disposition g
        WHERE g.workspace_id = l.workspace_id AND g.raw_record_id = r.id AND g.effect = 'RESTRICT_PROCESSING'
      )
  `);
  for (const row of rows) {
    const [kind, scope, extra] = text(row.scheme).split(':');
    if ((kind !== 'registry-id' && kind !== 'vat-id') || extra !== undefined) continue;
    const expected = kind === 'registry-id' ? incoming.registration : incoming.vat;
    // A domain can have observations from several countries. Never borrow the company's
    // current country to qualify a historical number, or use contradictory jurisdictions.
    const observed = text(evaluationRegion(text(row.country)));
    const issuer = scope ? identifierScope(kind, scope) :
      !observed && kind === 'vat-id' ? vatJurisdiction(row.value) : '';
    if (observed && issuer && observed !== issuer) continue;
    const key = normalizeIdentifier({ scheme: kind, value: text(row.value) });
    const previous = evidence.get(row.id);
    if (!key || previous === 'conflict') continue;
    if (registryBackfillIssuer) {
      const location = observed || (kind === 'registry-id' ? issuer : '');
      if (isIso3166Alpha2(location) && location !== registryBackfillIssuer) foreignLocations.add(row.id);
      if (kind === 'registry-id' && issuer === registryBackfillIssuer && key === expected) scopedRegistryBackfills.add(row.id);
    }
    // Any governed identifier can supply a jurisdiction for an otherwise
    // unscoped company. Only like-for-like numbers can confirm or conflict.
    if (!incoming.countryKey || (!issuer && !observed)) {
      // A sparse follow-up cannot replace a different registration that
      // exists only on the earlier raw listing. Never infer its country.
      if (kind === 'registry-id' && expected && key !== expected) {
        if (!issuer && !observed) unscopedDifferences.add(row.id);
        else evidence.set(row.id, 'conflict');
      }
      continue;
    }
    if (!isIso3166Alpha2(issuer || observed)) continue;
    const domestic = (issuer || observed) === incoming.countryKey;
    if (domestic && kind === 'registry-id') {
      domesticRegistrations.add(row.id);
      if (scope && key === expected) confirmedScopedKeys.add(row.id);
    }
    // An explicit country or company registration is stronger than a VAT
    // jurisdiction. Keep this evidence independent of the order of the rows.
    if (!domestic && (observed || kind === 'registry-id')) foreignLocations.add(row.id);
    if (!domestic) {
      // A repeated number with only a prefix needs the same continuity
      // check as one present in the company attributes.
      if (kind === 'vat-id' && !observed && key === expected && issuer === incoming.vatScope) {
        repeatedForeignVat.add(row.id);
        continue;
      }
      if (!previous) evidence.set(row.id, 'foreign');
    } else if (!expected) {
      continue;
    } else if (key !== expected) {
      evidence.set(row.id, 'conflict');
    } else if (previous !== 'vat') {
      evidence.set(row.id, kind === 'vat-id' ? 'vat' : 'registration');
    }
  }
  // Only an explicit, matching registration in the same jurisdiction
  // can outweigh an unrelated number with no issuer or country.
  for (const id of unscopedDifferences) {
    if (!confirmedScopedKeys.has(id)) evidence.set(id, 'conflict');
  }
  return result;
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
  const observationFor = (region: string) =>
    [[region, ...incoming.evidence.slice(1)], source, normalizeIdentifier(rec.identifier)];
  const observation = observationFor(country);
  // A contradictory registration must not claim an existing domain or
  // consume a new fallback slot on each crawl. Keep its exact observations
  // separate from the ordinary name cohort.
  if (incoming.invalidScope && incoming.registryScope) {
    return {
      dedupeKey: 'directory:' + hash([name, 'registry-conflict']) + ':' + hash([...observation, incoming.website]),
      matchRule: 'name_country',
    };
  }
  const observationKeys = (parts: unknown[]) =>
    [prefix + hash(parts), prefix + hash([...parts, 1]), prefix + hash([...parts, 2])];
  const keys = new Set([legacy.dedupeKey, companyIdentity({ name: rec.name, country }).dedupeKey]);
  const identifier = companyIdentity({ ...rec, domain: null });
  if (identifier.matchRule === 'identifier_exact') keys.add(identifier.dedupeKey);
  for (const id of [registration, vat]) {
    if (!id) continue;
    keys.add('id:' + id);
    if (country) keys.add('id:' + id.replace(':', ':' + country + ':'));
  }

  const limit = 64;
  const select = { id: true, dedupeKey: true, name: true, country: true, domain: true, attributes: true } as const;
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
  const alternatives = observationKeys(observation);
  // Keep the old digests readable, but never let one branch consume the
  // fallback keys of another branch.
  const pageKeys = /^https?:\/\/[^/?#]+\/[^/?#]/iu.test(incoming.website)
    ? observationKeys([...observation, incoming.website]) : [];
  alternatives.push(...pageKeys);
  // A conflict at the original registration key can have put the previous
  // observation under a name digest before the country became known.
  const unlocated = !directory && country && legacy.dedupeKey.startsWith('id:registry-id:')
    ? observationKeys(observationFor('')) : [];
  if (overflow) {
    existing = await tx.canonicalCompany.findMany({
      where: { workspaceId, dedupeKey: { in: [...keys, ...alternatives, ...unlocated] } }, select,
    });
  }
  const candidates = existing.map(row => ({
    row,
    prior: facts({
      name: row.name, country: row.country ?? undefined, domain: row.domain ?? undefined,
      attributes: object(row.attributes),
    }),
  }));
  const registryBackfillIssuer = overflow && domain && !incoming.countryKey && isIso3166Alpha2(incoming.registryScope)
    ? incoming.registryScope : '';
  // Supplying a new country can change an unscoped company's jurisdiction
  // even when the incoming observation supplies no number of its own.
  const historyIds = candidates.filter(({ row, prior }) =>
    incoming.countryKey
      ? !prior.countryKey || (incoming.countryKey === prior.countryKey &&
          ((registration && !prior.registration) || (vat && !prior.vat)))
      : registration && (!prior.registration || (registryBackfillIssuer && row.dedupeKey === identifier.dedupeKey)),
  ).map(({ row }) => row.id);
  const { evidence: linked, domesticRegistrations, foreignLocations, repeatedForeignVat, scopedRegistryBackfills } =
    await linkedIdentifiers(tx, workspaceId, historyIds, incoming, registryBackfillIssuer);
  function foreignTaxOnly(prior: ReturnType<typeof facts>, id: string) {
    // A scoped registration and the same branch page can corroborate the
    // listing even when a repeat omits the address. A domain alone cannot.
    if (linked.get(id) === 'registration' &&
        (sharesLocality(prior) || (sameListingPage(prior) && source && source === prior.source &&
          (repeatedForeignVat.has(id) || (vat && vat === prior.vat))))) return false;
    return !prior.countryKey && !!incoming.countryKey && (repeatedForeignVat.has(id) ||
      (!!prior.vatScope && prior.vatScope !== incoming.countryKey));
  }
  function sharesLocality(prior: ReturnType<typeof facts>) {
    // Compare city and postal code. Streets and provinces can span municipalities.
    return incoming.address.slice(1, 3).some((part, i) => part && part === prior.address[i + 1]);
  }
  function sameListingPage(prior: ReturnType<typeof facts>) {
    return !!domain && domain === prior.domain && incoming.website === prior.website &&
      /^https?:\/\/[^/?#]+\/[^/?#]/iu.test(incoming.website);
  }
  function historyConflict(prior: ReturnType<typeof facts>, id: string) {
    return linked.get(id) === 'conflict' ||
      (!prior.countryKey && !!incoming.countryKey && foreignLocations.has(id));
  }
  function incompatible(prior: ReturnType<typeof facts>, id: string) {
    if (historyConflict(prior, id)) return true;
    if (prior.countryKey || !incoming.countryKey) return false;
    if (linked.get(id) === 'foreign') {
      // A domestic registration can coexist with a foreign VAT number. Only
      // continue the same listing when its page and location also agree.
      return !(domesticRegistrations.has(id) &&
        source && prior.source === source && sharesLocality(prior) && sameListingPage(prior));
    }
    if (!foreignTaxOnly(prior, id)) return false;
    // A tax registration abroad is not a domestic identity. Allow a country
    // backfill only when the original listing also has a matching location or URL.
    const repeated = prior.vat === vat || repeatedForeignVat.has(id);
    return !(repeated && source && prior.source === source && (sharesLocality(prior) || sameListingPage(prior)));
  }
  // 同一域名可以由多个法人共用。仅比较同一登记体系内的明确编号。
  // Without a domain, the legacy key can itself be a local registration.
  // It must pass the same name, location and overflow checks as its peers.
  if (!directory && !legacy.dedupeKey.startsWith('id:registry-id:') && !candidates.some(({ row, prior }) => {
    const history = linked.get(row.id);
    // Confirmation of the existing domain is not a conflict. Keep the registry path
    // stable across address updates and changes to the spelling of a legal suffix.
    if (row.dedupeKey === legacy.dedupeKey && incompatible(prior, row.id)) return true;
    if (identifier.dedupeKey.startsWith('id:registry-id:') && row.dedupeKey === identifier.dedupeKey &&
        !existing.some(other => other.dedupeKey === legacy.dedupeKey)) return true;
    if ((history === 'vat' || history === 'registration') && row.dedupeKey !== legacy.dedupeKey) return true;
    const attrs = object(row.attributes);
    if (row.dedupeKey.startsWith('directory:') || attrs.source_directory) return true;
    if (row.dedupeKey !== legacy.dedupeKey) return false;
    return (incoming.uk && prior.uk && incoming.uk !== prior.uk) ||
      (incoming.countryKey && incoming.countryKey === prior.countryKey &&
        ((registration && prior.registration && registration !== prior.registration) ||
         (vat && prior.vat && vat !== prior.vat)));
  })) return legacy;

  const matches: {
    key: IdentityKey;
    tax: boolean;
    numbered: boolean;
    keyOnly: boolean;
    supplement: boolean;
    confirmedListing: boolean;
    repeatsSourceVat: boolean;
    rootEnrichment: boolean;
    local: boolean;
    site: boolean;
    competingEvidence: boolean;
    branch: boolean;
    samePage: boolean;
    website: string;
    hasBranchEvidence: boolean;
    sameAddress: boolean;
    repeatedDirect: boolean;
    foreignTaxBackfill: boolean;
  }[] = [];
  let compatiblePageCount = 0;
  for (const { row, prior } of candidates) {
    // HRB and state registration numbers are local to an authority. Even an exact
    // number cannot override a different legal name, country, domain or branch.
    if (incoming.invalidScope || name !== prior.name ||
        incoming.evidence.some((v, i) => v && prior.evidence[i] && v !== prior.evidence[i])) continue;
    // Count plausible siblings before tax-based filtering. A foreign VAT
    // cannot eliminate a sibling and then prove the remaining page unique.
    if (sameListingPage(prior) && !historyConflict(prior, row.id)) {
      compatiblePageCount++;
    }
    if (incompatible(prior, row.id)) continue;
    const sameDomain = domain && domain === prior.domain;
    const sameSource = source && source === prior.source;
    const sameCountry = incoming.countryKey && incoming.countryKey === prior.countryKey;
    const history = linked.get(row.id);
    // A tax number issued abroad can support continuity of a listing,
    // but cannot select a branch in preference to its local registration.
    const foreignVat = incoming.countryKey && incoming.vatScope && incoming.countryKey !== incoming.vatScope;
    const sameVat = !foreignVat && ((!!vat && vat === prior.vat) || history === 'vat');
    // The same directory may list companies from many countries. A bare local
    // number without a country or matching website cannot confirm ownership.
    const sameRegistration = history === 'registration' ||
      (!!registration && registration === prior.registration && !!(sameCountry || sameDomain));
    // An exact registry key remains valid when a new observation omits
    // country and domain, subject to the conflict and branch checks above.
    const sameRegistryKey = !directory && identifier.dedupeKey.startsWith('id:registry-id:') &&
      row.dedupeKey === identifier.dedupeKey;
    const sameObservation = incoming.countryKey
      ? unlocated.includes(row.dedupeKey)
      : alternatives.includes(row.dedupeKey);
    const scoped = history === 'vat' || history === 'registration' ||
      (sameVat && prior.vatScope && prior.vatScope === incoming.countryKey);
    if (!sameCountry && !sameDomain && !sameSource && !scoped && !sameRegistryKey && !sameObservation) continue;
    const foreignTaxBackfill = foreignTaxOnly(prior, row.id);
    const samePage = sameListingPage(prior);
    const sameAddress = incoming.address.every((part, i) => part === prior.address[i]);
    const hasStreetAddress = !!(incoming.address[1] && incoming.address[2] && incoming.address[3]);
    // A foreign tax number can corroborate a registration added to the
    // same listing at the same address. It cannot select a branch by itself.
    const listing = foreignVat && sameSource && vat === prior.vat && sameCountry && samePage &&
      registration && !prior.registration && hasStreetAddress && sameAddress;
    const supplement = !!listing && !sameRegistration;
    const strong = !foreignTaxBackfill && (sameVat || sameRegistration || sameRegistryKey || supplement);
    const sharedAddress = incoming.address.slice(1).some((part, i) => part && part === prior.address[i + 1]);
    if (!sameDomain && !sameSource && !strong && !sharedAddress && !sameObservation &&
        !row.dedupeKey.startsWith('n:') && !row.dedupeKey.startsWith('id:')) continue;
    const match: IdentityKey = {
      dedupeKey: row.dedupeKey,
      matchRule: (strong && !supplement) || row.dedupeKey.startsWith('id:') ? 'identifier_exact'
        : sameDomain ? 'domain_exact' : 'name_country',
    };
    // A local registration key is not unique across issuing authorities.
    // Resolve it with the other candidates before using it as a tie breaker.
    if (!directory && !foreignTaxBackfill && row.dedupeKey === identifier.dedupeKey && identifier.matchRule === 'identifier_exact' &&
        !identifier.dedupeKey.startsWith('id:registry-id:')) return match;
    const local = sharesLocality(prior);
    const keyOnly = sameRegistryKey && !sameRegistration && !sameVat && !sameCountry && !sameDomain;
    // A domain supplement via a local key in a truncated cohort requires two
    // countryless observations, live proof of the issuer and number, and stable address facts.
    if (overflow && domain && keyOnly && (prior.countryKey || !sameAddress ||
        !scopedRegistryBackfills.has(row.id) || foreignLocations.has(row.id))) continue;
    matches.push({
      foreignTaxBackfill,
      keyOnly,
      supplement,
      confirmedListing: sameRegistration && !!sameCountry && samePage && hasStreetAddress &&
        incoming.address.every((part, i) => !part || part === prior.address[i]),
      repeatsSourceVat: !!(foreignVat && sameSource && (vat === prior.vat || repeatedForeignVat.has(row.id))),
      rootEnrichment: pageKeys.length > 0 && !!sameSource && !!sameDomain && !!sameCountry &&
        sameRegistration && sameVat && !!local && /^https?:\/\/[^/?#]+$/iu.test(prior.website) &&
        sameAddress,
      key: match, tax: sameVat && !foreignTaxBackfill, numbered: strong, local, site: !!sameDomain,
      samePage, website: prior.website,
      sameAddress,
      repeatedDirect: !directory && row.dedupeKey === legacy.dedupeKey && prior.website === incoming.website &&
        prior.source === source && prior.evidence.every((v, i) => v === incoming.evidence[i]),
      hasBranchEvidence: !!(prior.vat || prior.uk || prior.address.some(Boolean) ||
        (incoming.website && prior.website && incoming.website !== prior.website)),
      branch: local && !!(prior.vat || prior.uk || prior.address[2] || prior.address[3]),
      competingEvidence: sharedAddress || (!!sameDomain && !!(prior.source || prior.vat || prior.uk || prior.address.some(Boolean))),
    });
  }

  // A sparse domain alone must not beat a confirmed number. Conversely a
  // local number must not transfer another branch's established website.
  // A listing with only a foreign tax registration may be continued, but
  // cannot displace a domestic registration or supply a competing address.
  const domestic = matches.filter(m => !m.foreignTaxBackfill);
  const confirmedSite = domestic.some(m => m.numbered && m.site);
  const pool = confirmedSite ? domestic.filter(m => !m.keyOnly)
    : domestic.some(m => m.numbered) ? domestic : matches;
  const tax = pool.filter(m => m.tax);
  const numbered = pool.filter(m => m.numbered);
  const pageMatches = pool.filter(m => m.samePage);
  let eligible = tax.length ? tax : numbered.length ? numbered : pool;
  if (overflow && identifier.dedupeKey.startsWith('id:registry-id:') &&
      incoming.address.some(Boolean)) {
    // A local number alone cannot establish a new branch address when
    // the search omitted potential competitors.
    eligible = eligible.filter(m => m.key.dedupeKey !== identifier.dedupeKey || m.local || m.tax || m.sameAddress);
  }
  if (!overflow && numbered.length) {
    const local = eligible.filter(m => m.local);
    const byPage = eligible.filter(m => m.samePage);
    if (local.length) {
      // Prefer a confirmed listing at the same address when adding a number.
      // On a recrawl, foreign VAT only corroborates an already unique page.
      const supplementing = local.some(m => m.supplement);
      const known = local.filter(m => m.confirmedListing &&
        (supplementing ? m.sameAddress : compatiblePageCount === 1 && m.repeatsSourceVat));
      eligible = known.length ? known : supplementing ? local.filter(m => m.samePage) : local;
    } else if (byPage.length && !pool.some(m => m.local)) eligible = byPage;
    else if (!tax.length && !byPage.length && (pageMatches.length || candidates.some(({ prior }) =>
      prior.name === name && sameListingPage(prior) && source && source === prior.source &&
      prior.countryKey === incoming.countryKey))) {
      // A different branch owns the observed page. Keep the observation
      // separate rather than transferring it on the strength of a local number.
      eligible = [];
    } else if (!tax.length && pool.some(m => !m.numbered && m.branch)) {
      // A group domain and a local number can both repeat across branches.
      // Keep a separate observation until the conflicting address is resolved.
      eligible = [];
    } else if (!tax.length && pool.some(m => !m.numbered && m.competingEvidence)) {
      // Repeating the exact direct observation adds no new branch evidence.
      eligible = eligible.filter(m => m.site && (!m.hasBranchEvidence || m.repeatedDirect));
    }
  }
  if (!overflow && eligible.length === 1) return eligible[0]!.key;
  if (!directory) {
    const direct = eligible.find(m => m.key.dedupeKey === legacy.dedupeKey) ??
      eligible.find(m => m.key.dedupeKey === identifier.dedupeKey && identifier.matchRule === 'identifier_exact');
    if (direct) return direct.key;
  }
  if (!directory && !existing.some(r => r.dedupeKey === legacy.dedupeKey)) return legacy;
  // A previously sparse candidate may now contain conflicting evidence. Never
  // upsert through that occupied key just because its original digest matched.
  // A compatible observation digest remains reusable even if the evidence
  // cannot distinguish between the original companies on a subsequent crawl.
  const occupied = new Set(existing.map(row => row.dedupeKey));
  // The historical digest does not include the URL path. Do not let an
  // occupied digest undo the distinction between two known listing pages.
  const reusable = (pageMatches.length ? pageMatches : pool)
    .filter(m => !m.foreignTaxBackfill || !domestic.length);
  // Once distinct pages have established separate branches, another unseen
  // page must not overwrite the first branch through a path-blind digest.
  const distinctPages = new Set(pool.map(m => m.website).filter(Boolean));
  // A truncated lookup cannot establish that only one page exists. A
  // path-blind key may belong to a different branch even when it is the
  // only match left in the second lookup.
  const enrichedRoot = reusable.some(m => m.rootEnrichment && alternatives.includes(m.key.dedupeKey));
  const newPage = pageKeys.length > 0 && !pageMatches.length && !enrichedRoot &&
    (overflow || distinctPages.size > 1);
  const lookupKeys = newPage ? pageKeys : [...alternatives, ...unlocated];
  // Preserve the original key for an uncontested first observation.
  // Once occupied, do not spend a path-independent slot on a branch.
  const allocationKeys = pageKeys.length && (newPage || alternatives.some(k => occupied.has(k)))
    ? pageKeys : alternatives;
  const dedupeKey = lookupKeys.find(k => reusable.some(m => m.key.dedupeKey === k)) ??
    allocationKeys.find(k => !occupied.has(k));
  if (!dedupeKey) throw new Error('DIRECTORY_IDENTITY_CONFLICT');
  return { dedupeKey, matchRule: 'name_country' };
}
