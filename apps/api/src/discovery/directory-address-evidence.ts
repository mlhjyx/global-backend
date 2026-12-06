import { normalizeCountryValue } from './company-normalization';

export type DirectoryAddressEvidence =
  | { kind: 'country_name' | 'uk_postcode_outward'; value: string }
  | { kind: 'canadian_postcode' };

const UK_POSTCODE = /\b(GIR|[A-Z]{1,2}\d[A-Z\d]?)\s*(?:\d[ABD-HJLNP-UW-Z]{2})\b/iu;
const CA_POSTCODE = /\b[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ]\s?\d[ABCEGHJ-NPRSTVWXYZ]\d\b/iu;

function explicitCountry(name: string) {
  return normalizeCountryValue(name) ?? (/^(?:England|Scotland|Wales|Northern Ireland)$/iu.test(name) ? 'GB' : undefined);
}

/** Only the country-bearing part leaves the address reader. Never return a street or full postcode. */
export function readDirectoryAddressEvidence(address: Element): DirectoryAddressEvidence | undefined {
  const field = address.cloneNode(true) as Element;
  for (const br of field.querySelectorAll('br')) br.replaceWith('\n');
  const text = field.textContent ?? '';
  const countryName = text.trim().split(/[,;|\n]+/u).map(v => v.trim()).filter(Boolean).at(-1);
  if (countryName && countryName.length > 2 && explicitCountry(countryName)) return {kind: 'country_name', value: countryName};
  const outward = UK_POSTCODE.exec(text)?.[1];
  if (outward) return {kind: 'uk_postcode_outward', value: outward};
  if (CA_POSTCODE.test(text)) return {kind: 'canadian_postcode'};
  return undefined;
}

export function countryFromAddressEvidence(evidence?: DirectoryAddressEvidence) {
  if (evidence?.kind === 'country_name') {
    const country = explicitCountry(evidence.value);
    return country ? {country, basis: 'address_country'} : undefined;
  }
  if (evidence?.kind === 'uk_postcode_outward' && /^(?:GIR|[A-Z]{1,2}\d[A-Z\d]?)$/iu.test(evidence.value)) {
    return {country: 'GB', basis: 'postcode_pattern:GB'};
  }
  return evidence?.kind === 'canadian_postcode' ? {country: 'CA', basis: 'postcode_pattern:CA'} : undefined;
}
