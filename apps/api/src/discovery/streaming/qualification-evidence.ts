import { readRegistrationMarks, storedWebsiteIdentity, ukRegistrationNumber, type WebsiteIdentity } from './website-registration';
export type { WebsiteIdentity } from './website-registration';
import { normalizeCountryValue } from '../company-normalization';
import { normalizeCompanyName, normalizeDomain } from '../identity';
import { normalizeMarketIsos } from '../judgment/gates';
import { inferPrefilterCountry } from '../prefilter-country';

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function registry(attributes: unknown) {
  return record(record(attributes).ch_registry);
}

export function inactiveRegistryStatus(value: unknown): boolean {
  return typeof value === 'string' &&
    /^(?:dissolved|liquidation|in[- ]liquidation|converted-closed|removed|closed|ceased)$/iu.test(value.trim());
}

export function inactiveRegisteredCompany(attributes: unknown): boolean {
  const ch = registry(attributes);
  return inactiveRegistryStatus(ch.company_status) || ch.last_accounts_type === 'dormant' || ch.long_overdue_accounts === true;
}

export function companyRegistration(attributes: unknown): string | null {
  const oc = record(record(attributes).opencorporates);
  return ukRegistrationNumber(registry(attributes).company_number) ??
    (oc.jurisdiction_code === 'gb' ? ukRegistrationNumber(oc.company_number) : null);
}

export function hasRegistrationEvidence(attributes: unknown): boolean {
  const attrs = record(attributes);
  return Boolean(companyRegistration(attrs) || record(attrs.website_profile).register_key || record(attrs.opencorporates).company_number ||
    storedWebsiteIdentity(record(attrs.streaming_extraction).websiteIdentity));
}

export function readWebsiteIdentity(text: string): WebsiteIdentity {
  const marks = readRegistrationMarks(text);
  const registeredCountries = new Set<string>();
  for (const hit of text.matchAll(/\b(?:registered|incorporated)\s+(?:company\s+)?in\s+(?:the\s+)?([a-z ]{2,42})/giu)) {
    const words = hit[1]!.trim().split(/\s+/u);
    for (let length = Math.min(4, words.length); length > 0; length--) {
      const name = words.slice(0, length).join(' ');
      const iso = /^(england|wales|scotland|northern ireland)$/iu.test(name) ? 'GB' : normalizeCountryValue(name);
      if (iso) { registeredCountries.add(iso); break; }
    }
  }
  return { ...marks, registeredCountries: [...registeredCountries] };
}

export function websiteIdentityConflicts(company: { country: string | null; attributes: unknown }, facts: WebsiteIdentity): boolean {
  const expected = companyRegistration(company.attributes);
  const country = normalizeCountryValue(company.country);
  const attrs = record(company.attributes);
  const previous = storedWebsiteIdentity(record(attrs.streaming_extraction).websiteIdentity);
  const oc = record(attrs.opencorporates);
  const ocNumber = typeof oc.company_number === 'string' ? oc.company_number.replace(/\s/gu, '').toUpperCase() : '';
  const french = oc.jurisdiction_code === 'fr' && /^\d{9}(?:\d{5})?$/u.test(ocNumber) ? [ocNumber.slice(0, 9)] : previous?.sirens;
  const german = oc.jurisdiction_code === 'de' && /^HR[AB]\d{1,6}[A-Z]{0,2}$/u.test(ocNumber) ? [ocNumber] : previous?.germanRegisters;
  const profileKey = record(attrs.website_profile).register_key;
  const keys = typeof profileKey === 'string' ? [profileKey] : previous?.germanRegisterKeys;
  const disagrees = (a?: string[], b?: string[]) => Boolean(a?.length && b?.length && !a.some((v) => b.includes(v)));
  return Boolean(disagrees(keys, facts.germanRegisterKeys) || disagrees(german, facts.germanRegisters) ||
    disagrees(french, facts.sirens) || (expected && facts.registrationNumbers.length && !facts.registrationNumbers.includes(expected)) ||
    (country && facts.registeredCountries.length && !facts.registeredCountries.includes(country)));
}

interface BuyerIdentity { name: string; domain: string | null; country: string | null; attributes?: unknown }

export function samePurchasingCompany(left: BuyerIdentity, right: BuyerIdentity): boolean {
  const a = companyRegistration(left.attributes);
  const b = companyRegistration(right.attributes);
  if (a && b) return a === b;
  const domain = normalizeDomain(left.domain);
  const name = normalizeCompanyName(left.name);
  return Boolean(domain && name && domain === normalizeDomain(right.domain) && name === normalizeCompanyName(right.name) &&
    (!left.country || !right.country || left.country === right.country));
}

export function hasTargetMarketEvidence(markets: unknown, company: BuyerIdentity, served: readonly string[], phones: readonly string[]): boolean {
  const terms = Array.isArray(markets) ? markets.flatMap((item) => {
    const obj = record(item);
    const term = typeof item === 'string' ? item : obj.code ?? obj.iso ?? obj.country ?? obj.name;
    return typeof term === 'string' ? [term] : [];
  }) : [];
  const targets = normalizeMarketIsos(terms);
  if (!targets.length) return true;
  const local = inferPrefilterCountry({ ...company, phones });
  return Boolean(local && targets.includes(local.iso)) || normalizeMarketIsos(served).some((iso) => targets.includes(iso));
}
