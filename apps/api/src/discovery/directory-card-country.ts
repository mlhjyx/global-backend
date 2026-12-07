import { countryFromAddressEvidence, readDirectoryAddressEvidence } from './directory-address-evidence';
import { normalizeCountryValue } from './company-normalization';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';

const CA_PROVINCE = /^(?:Alberta|British Columbia|Manitoba|New Brunswick|Newfoundland(?: and Labrador)?|Northwest Territories|Nova Scotia|Nunavut|Ontario|Prince Edward Island|Qu[eé]bec|Saskatchewan|Yukon)$/iu;

export function directoryCardCountry(node: Element, source: string, owned: (n: Element) => boolean, addressBlock?: Element) {
  let countryFieldText = node.getAttribute('data-country') ?? node.getAttribute('data-country-name') ?? undefined;
  const addresses: Element[] = addressBlock ? [addressBlock] : [];
  const labelCandidates: Element[] = [];

  // Single direct DOM walk replaces 3 css-select querySelectorAll calls per card (hot path on 1,500+ card pages).
  const walk = (cur: Element) => {
    for (let el = cur.firstElementChild; el; el = el.nextElementSibling) {
      const tag = el.localName;
      const cls = el.getAttribute('class') ?? '';
      const itemProp = el.getAttribute('itemprop');
      if (
        countryFieldText === undefined &&
        (itemProp === 'addressCountry' || (cls.includes('member-country') && el.classList.contains('member-country'))) &&
        owned(el)
      ) {
        countryFieldText = el.textContent ?? undefined;
      }
      if (!addressBlock) {
        const isAddr =
          tag === 'address' ||
          itemProp === 'address' ||
          itemProp === 'postalCode' ||
          (cls !== '' && (
            (cls.includes('address') && (el.classList.contains('address') || el.classList.contains('member-address'))) ||
            cls.includes('map-marker') ||
            cls.includes('map-pin') ||
            cls.includes('location-dot')
          ));
        if (isAddr && owned(el)) {
          const isIcon = tag === 'i' || tag === 'svg' || (tag === 'span' && cls.includes('icon'));
          addresses.push(isIcon ? (el.parentElement ?? el) : el);
        }
        if (tag === 'strong' || tag === 'b' || tag === 'label' || tag === 'dt') {
          labelCandidates.push(el);
        }
      }
      walk(el);
    }
  };
  walk(node);

  const explicit = normalizeCountryValue(countryFieldText);
  if (explicit) return { country: explicit, basis: 'country_field' };
  if (!addressBlock) {
    for (const label of labelCandidates) {
      if (!owned(label) || !/^(?:(?:company|registered|business)\s+)?address\s*:?$/iu.test(label.textContent?.trim() ?? '')) continue;
      const field = label.localName === 'dt' ? label.nextElementSibling : label.parentElement;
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
