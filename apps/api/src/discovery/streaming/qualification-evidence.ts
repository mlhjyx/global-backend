import { readRegistrationMarks, storedWebsiteIdentity, ukRegistrationNumber, type WebsiteIdentity } from './website-registration';
export type { WebsiteIdentity } from './website-registration';
import { iso2FromVat, normalizeCountryValue } from '../company-normalization';
import { normalizeCompanyName, normalizeDomain } from '../identity';
import { normalizeMarketIsos } from '../judgment/gates';
import { inferCountryFromDomainTld, inferCountryFromLegalSuffix } from '../prefilter-country';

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
  const gleif = record(record(attributes).gleif);
  // A lapsed LEI registration is not proof that the entity has stopped trading.
  if (String(gleif.entity_status).trim().toUpperCase() === 'INACTIVE' ||
      ['MERGED', 'RETIRED'].includes(String(gleif.registration_status).trim().toUpperCase())) return true;
  return inactiveRegistryStatus(ch.company_status) || ch.last_accounts_type === 'dormant' || ch.long_overdue_accounts === true;
}

export function companyRegistration(attributes: unknown): string | null {
  const oc = record(record(attributes).opencorporates);
  return ukRegistrationNumber(registry(attributes).company_number) ??
    (oc.jurisdiction_code === 'gb' ? ukRegistrationNumber(oc.company_number) : null);
}

export interface BuyerCountryEvidence {
  readonly kind: 'registration' | 'operations' | 'tax';
  readonly basis?: 'purchasing' | 'manufacturing';
  readonly quote?: string;
  readonly targetMarket?: true;
  readonly country: string;
  readonly source: 'companies_house' | 'opencorporates' | 'gleif' | 'website' | 'vies' | 'vat_prefix';
  readonly url?: string;
  readonly observedAt?: string;
}

export function companyCountryEvidence(attributes: unknown): BuyerCountryEvidence[] {
  const root = record(attributes);
  const ch = registry(root);
  const number = ukRegistrationNumber(ch.company_number);
  const evidence: BuyerCountryEvidence[] = [];
  if (number && !/^(?:FC|SF|NF|OE)/u.test(number)) {
    const isBranch = number.startsWith('BR');
    if (!isBranch || ch.company_status === 'active') evidence.push({
      kind: isBranch ? 'operations' : 'registration', country: 'GB', source: 'companies_house',
      url: 'https://find-and-update.company-information.service.gov.uk/company/' + number,
    });
  }
  const oc = record(root.opencorporates);
  const ocCountry = typeof oc.jurisdiction_code === 'string' ? normalizeCountryValue(oc.jurisdiction_code.split('_')[0]) : null;
  if (ocCountry && typeof oc.company_number === 'string' && /^[a-z0-9][a-z0-9_. -]{0,38}$/iu.test(oc.company_number)) {
    const foreignUkNumber = ocCountry === 'GB' && /^(?:BR|FC|SF|NF|OE)/iu.test(oc.company_number);
    if (!foreignUkNumber) evidence.push({
      kind: 'registration', country: ocCountry, source: 'opencorporates',
      ...(typeof oc.jurisdiction_code === 'string' && /^[a-z0-9_]+$/u.test(oc.jurisdiction_code) ? {
        url: 'https://opencorporates.com/companies/' + oc.jurisdiction_code + '/' + encodeURIComponent(oc.company_number),
      } : {}),
    });
  }
  const gleif = record(root.gleif);
  const gleifCountry = normalizeCountryValue(gleif.registered_country);
  if (gleifCountry && typeof gleif.lei === 'string' && /^[A-Z0-9]{20}$/u.test(gleif.lei)) evidence.push({
    kind: 'registration', country: gleifCountry, source: 'gleif', url: 'https://api.gleif.org/api/v1/lei-records/' + gleif.lei,
  });
  const vies = record(root.vies);
  const viesCountry = normalizeCountryValue(vies.registered_country);
  if (viesCountry) evidence.push({ kind: 'tax', country: viesCountry, source: 'vies' });
  for (const vat of [vies.vat_id, record(root.website_profile).vat_id]) {
    const iso = typeof vat === 'string' ? iso2FromVat(vat) : null;
    if (iso && !evidence.some(fact => fact.kind === 'tax' && fact.country === iso)) {
      evidence.push({ kind: 'tax', country: iso, source: 'vat_prefix' });
    }
  }
  return evidence;
}

export function companyRegistryCountry(attributes: unknown): string | undefined {
  return companyCountryEvidence(attributes).find(fact => fact.kind === 'registration')?.country;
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
    const clause = text.slice(Math.max(0, hit.index - 120), hit.index).split(/[.!?\n]/u).at(-1) ?? '';
    if (/\b(?:branch(?:es| offices?)?|establishment|sales (?:offices?|branches?)|representative offices?|regional offices?|liaison offices?|service (?:offices?|cent(?:er|re)s?)|warehouses?|distribution cent(?:er|re)s?)\b/iu.test(clause)) continue;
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
  const country = companyRegistryCountry(company.attributes);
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

export interface SourcedCompanyFact {
  readonly url: string;
  readonly quote: string;
  readonly observedAt: string;
}

export interface CompanyLocationEvidence extends SourcedCompanyFact {
  readonly basis?: 'purchasing' | 'manufacturing';
  readonly kind: 'registration' | 'operations';
  readonly country: string;
}

export interface PurchasingGroupEvidence extends SourcedCompanyFact {
  readonly name: string;
  readonly country: string;
  readonly registrationNumber?: string;
}

interface BuyerIdentity {
  name: string;
  domain: string | null;
  country: string | null;
  attributes?: unknown;
  purchasingGroup?: PurchasingGroupEvidence;
  controlChain?: readonly import('./buyer-group').ControlLink[];
  independentPurchasing?: boolean;
}

export function companyLei(attributes: unknown): string | null {
  const value = record(record(attributes).gleif).lei;
  return typeof value === 'string' && /^[A-Z0-9]{20}$/u.test(value) ? value : null;
}

export function samePurchasingCompany(left: BuyerIdentity, right: BuyerIdentity): boolean {
  const a = companyRegistration(left.attributes);
  const b = companyRegistration(right.attributes);
  if (a && b && a === b) return true;
  const leftLei = companyLei(left.attributes);
  const rightLei = companyLei(right.attributes);
  if (leftLei && leftLei === rightLei && (!a || !b)) return true;
  // Distinct legal entities can share a website. Only explicit group evidence
  // below can then connect their purchasing decisions.
  const country = normalizeCountryValue(left.country);
  const domain = normalizeDomain(left.domain);
  const name = normalizeCompanyName(left.name);
  if ((!a || !b) && (!leftLei || !rightLei) && domain && name && domain === normalizeDomain(right.domain) &&
      name === normalizeCompanyName(right.name) && (!left.country || !right.country || left.country === right.country ||
        (country && country === normalizeCountryValue(right.country)))) return true;
  if (left.independentPurchasing || right.independentPurchasing) return false;

  if (!country || country !== normalizeCountryValue(right.country)) return false;
  if (country === 'GB' && (left.controlChain?.length || right.controlChain?.length)) {
    const numbers = (buyer: BuyerIdentity, own: string | null) => [
      own, ...(buyer.controlChain ?? []).flatMap(link => [link.subjectNumber, link.registrationNumber]),
    ].filter((n): n is string => Boolean(n));
    const registered = new Set(numbers(left, a));
    if (numbers(right, b).some(number => registered.has(number))) return true;
  }
  const rightName = normalizeCompanyName(right.name);
  const leftGroup = normalizeCountryValue(left.purchasingGroup?.country) === country ? left.purchasingGroup : undefined;
  const rightGroup = normalizeCountryValue(right.purchasingGroup?.country) === country ? right.purchasingGroup : undefined;
  const parentMatches = (group: PurchasingGroupEvidence | undefined, otherName: string, otherNumber: string | null) => {
    if (!group) return false;
    if (group.registrationNumber && otherNumber) return group.registrationNumber === otherNumber;
    const groupName = normalizeCompanyName(group.name);
    return Boolean(groupName && groupName === otherName);
  };
  return parentMatches(leftGroup, rightName, b) || parentMatches(rightGroup, name, a) ||
    Boolean(leftGroup && rightGroup && parentMatches(leftGroup, normalizeCompanyName(rightGroup.name), rightGroup.registrationNumber ?? null));
}

// The stored ISO column can contain countries outside the label vocabulary.
export function marketCountry(raw: string | null | undefined): string | null {
  return normalizeCountryValue(raw) ?? (raw && /^[A-Z]{2}$/u.test(raw) ? raw : null);
}

/**
 * High-confidence domicile inference when `canonical_company.country` is NULL:
 * uses only unambiguous single-country ccTLD or country-exclusive legal suffix
 * (never phone dial codes or `locations[]`, which can reflect a sales office).
 * Returns null if ccTLD and legal suffix disagree.
 */
export function inferredBuyerCountry(company: {
  readonly domain?: string | null;
  readonly legalName?: string | null;
}): string | null {
  const fromTld = inferCountryFromDomainTld(company.domain)?.iso ?? null;
  const fromSuffix = inferCountryFromLegalSuffix(company.legalName)?.iso ?? null;
  if (fromTld && fromSuffix && fromTld !== fromSuffix) return null;
  return fromTld ?? fromSuffix;
}

export function targetCountryCodes(markets: unknown): string[] {
  const terms = Array.isArray(markets) ? markets.flatMap((item) => {
    const obj = record(item);
    const term = typeof item === 'string' ? item : obj.code ?? obj.iso ?? obj.country ?? obj.name;
    return typeof term === 'string' ? [term] : [];
  }) : [];
  return normalizeMarketIsos(terms);
}
