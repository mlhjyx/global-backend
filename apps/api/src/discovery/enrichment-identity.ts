import { isCompanyWebsitePageUrl } from './impressum/find-legal-pages';
import { collectVerifiedWebOrigins, readCompanyWebOrigins } from './web-origin';
import countries from 'world-countries';
import { normalizeCountryValue } from './company-normalization';
import { normalizeDomain } from './identity';
import { inferPrefilterCountry } from './prefilter-country';
import { mapCountryToQid } from './vocab';

const INDEPENDENT_SOURCES = ['gleif', 'wikidata', 'vies'] as const;

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function countryIso(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const normalized = normalizeCountryValue(value);
  if (normalized) return normalized;
  const name = value.normalize('NFKC').trim().toLowerCase();
  return countries.find((country) =>
    [country.name.common, country.name.official, country.cca2, country.cca3]
      .some((alias) => alias.toLowerCase() === name))?.cca2 ?? null;
}

function countryQidUnconfirmed(expectedCountry: string | null, key: string, facts: Record<string, unknown>): boolean {
  if (key !== 'wikidata' || !expectedCountry) return false;
  const declared = facts.country_qid ??
    (typeof facts.country === 'string' && /^Q\d+$/u.test(facts.country) ? facts.country : undefined);
  if (declared === undefined) return false;
  const knownCountry = countries.find((country) => country.cca2 === expectedCountry);
  const expectedQid = mapCountryToQid(expectedCountry) ?? mapCountryToQid(knownCountry?.name.common ?? '');
  return !expectedQid || declared !== expectedQid;
}

/** Out-of-scope or unverifiable country identities do not count as independent corroboration. */
export function enrichmentIdentityConflicts(
  company: { country: string | null; domain: string | null }, key: string, attributes: unknown,
): boolean {
  const facts = object(attributes);
  if (!facts) return false;
  const expectedCountry =
    countryIso(company.country) ?? inferPrefilterCountry({ domain: company.domain })?.iso ?? null;
  const actualCountry = countryIso(
    key === 'gleif' || key === 'vies' ? facts.registered_country : facts.country,
  );
  if (countryQidUnconfirmed(expectedCountry, key, facts)) return true;
  if (expectedCountry && actualCountry && expectedCountry !== actualCountry) return true;
  const website = typeof facts.website === 'string' ? normalizeDomain(facts.website) : null;
  const domain = normalizeDomain(company.domain);
  return Boolean(domain && website && domain !== website);
}

/** Keep historical attributes intact; conflicting identities do not enter this fit snapshot. */
export function scopeIndependentEnrichment(
  company: { country: string | null; domain: string | null; attributes: unknown },
): unknown {
  let attributes = object(company.attributes);
  if (!attributes) return company.attributes;
  // Streaming stores French SIREN and NAF under registry, while Run2 uses inpi_rne.
  const registry = object(attributes.registry);
  if (!attributes.inpi_rne && registry && countryIso(company.country) === 'FR') {
    if (registry.source === 'inpi_rne' && registry.etat_administratif === 'A') {
      attributes = { ...attributes, inpi_rne: registry };
    } else if (registry.jurisdiction === 'FR' && registry.status === 'active' &&
      typeof registry.reg_number === 'string' && /^\d{9}$/u.test(registry.reg_number) &&
      registry.reg_number === attributes.registration_number && Array.isArray(registry.sic_codes) &&
      registry.sic_codes.length === 1 && typeof registry.sic_codes[0] === 'string' &&
      /^\d{2}\.?\d{2}[A-Z]$/u.test(registry.sic_codes[0])) {
      attributes = { ...attributes, inpi_rne: {
        siren: registry.reg_number, naf_code: registry.sic_codes[0], entity_status: registry.status,
      } };
    }
  }
  const conflicts = INDEPENDENT_SOURCES.filter((key) =>
    Object.hasOwn(attributes, key) && enrichmentIdentityConflicts(company, key, attributes[key]));
  const page = object(attributes.website_profile)?.source_url;
  if (typeof page === 'string' && (!company.domain ||
    !isCompanyWebsitePageUrl(page, company.domain, collectVerifiedWebOrigins(readCompanyWebOrigins(attributes))))) {
    return Object.fromEntries(Object.entries(attributes).filter(([key]) =>
      key !== 'website_profile' && !conflicts.some(source => source === key)));
  }
  if (!conflicts.length) return attributes;
  return Object.fromEntries(Object.entries(attributes).filter(([key]) => !conflicts.includes(key as (typeof INDEPENDENT_SOURCES)[number])));
}
