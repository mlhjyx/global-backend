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
  return inactiveRegistryStatus(registry(attributes).company_status);
}

function ukRegistrationNumber(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const number = value.trim().toUpperCase();
  if (/^\d{6,8}$/u.test(number)) return number.padStart(8, '0');
  return /^[A-Z]{2}\d{6}$/u.test(number) ? number : null;
}

export function companyRegistration(attributes: unknown): string | null {
  return ukRegistrationNumber(registry(attributes).company_number);
}

export interface WebsiteIdentity {
  registrationNumbers: string[];
  registeredCountries: string[];
}

export function readWebsiteIdentity(text: string): WebsiteIdentity {
  const registrationNumbers = new Set<string>();
  const registeredCountries = new Set<string>();
  for (const hit of text.matchAll(/\b(?:(?:company|co\.?)\s+(?:(?:registration|reg\.?)\s+)?(?:number|no\.?)|registered\s+(?:company\s+)?(?:number|no\.?))\s*[:#.]?\s*((?:[a-z]{2}\d{6}|\d{6,8}))\b/giu)) {
    const number = ukRegistrationNumber(hit[1]);
    if (number) registrationNumbers.add(number);
  }
  for (const hit of text.matchAll(/\b(?:registered|incorporated)\s+in\s+(?:the\s+)?([a-z ]{2,42})/giu)) {
    const words = hit[1]!.trim().split(/\s+/u);
    for (let length = Math.min(4, words.length); length > 0; length--) {
      const name = words.slice(0, length).join(' ');
      const iso = /^(england|wales|scotland|northern ireland)$/iu.test(name) ? 'GB' : normalizeCountryValue(name);
      if (iso) { registeredCountries.add(iso); break; }
    }
  }
  return { registrationNumbers: [...registrationNumbers], registeredCountries: [...registeredCountries] };
}

export function websiteIdentityConflicts(company: { country: string | null; attributes: unknown }, facts: WebsiteIdentity): boolean {
  const expected = companyRegistration(company.attributes);
  const country = normalizeCountryValue(company.country);
  return Boolean((expected && facts.registrationNumbers.length && !facts.registrationNumbers.includes(expected)) ||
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
