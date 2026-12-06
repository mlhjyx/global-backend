import { countryFromAddressEvidence, readDirectoryAddressEvidence } from './directory-address-evidence';
import { normalizeCountryValue } from './company-normalization';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';

const CA_PROVINCE = /^(?:Alberta|British Columbia|Manitoba|New Brunswick|Newfoundland(?: and Labrador)?|Northwest Territories|Nova Scotia|Nunavut|Ontario|Prince Edward Island|Qu[eé]bec|Saskatchewan|Yukon)$/iu;

export function directoryCardCountry(node: Element, source: string, owned: (n: Element) => boolean, addressBlock?: Element) {
  const field = node.getAttribute('data-country') ?? node.getAttribute('data-country-name') ??
    [...node.querySelectorAll('.member-country,[itemprop="addressCountry"]')].find(owned)?.textContent;
  const explicit = normalizeCountryValue(field);
  if (explicit) return { country: explicit, basis: 'country_field' };
  const addresses = addressBlock ? [addressBlock] : [...node.querySelectorAll(
    'address,[itemprop="address"],.address,.member-address,[itemprop="postalCode"],[class*="map-marker"],[class*="map-pin"],[class*="location-dot"]',
  )].filter(owned).map(el => el.matches('i,svg,span[class*="icon"]') ? el.parentElement ?? el : el);
  if (!addressBlock) {
    for (const label of node.querySelectorAll('strong,b,label,dt')) {
      if (!owned(label) || !/^(?:(?:company|registered|business)\s+)?address\s*:?$/iu.test(label.textContent?.trim() ?? '')) continue;
      const field = label.matches('dt') ? label.nextElementSibling : label.parentElement;
      if (field && field !== node && owned(field)) addresses.push(field);
    }
  }
  for (const addr of addresses) {
    const value = countryFromAddressEvidence(readDirectoryAddressEvidence(addr));
    if (value) return value;
  }
  const directory = findAssociationDirectoryByDomain(source);
  if (directory?.countryIso === 'CA') {
    for (let group = node.parentElement?.closest('li'); group; group = group.parentElement?.closest('li') ?? null) {
      const title = [...group.childNodes].filter(child => child.nodeType === 3 ||
        (child.nodeType === 1 && (child as Element).matches('strong,b,span'))).map(c => c.textContent).join('').trim();
      if (CA_PROVINCE.test(title)) return { country: 'CA', basis: 'provincial_group' };
    }
  }
  // A directory's market alone does not attest to the domicile of its members.
  return directory?.internationalMembers === false && directory.countryIso !== 'EU'
    ? { country: directory.countryIso, basis: 'catalog_single_country' } : undefined;
}
