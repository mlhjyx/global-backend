import { normalizeCountryValue } from '../company-normalization';
import { DIRECTORY_ADDRESS_HELPERS } from '../directory-card-address';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { CompanyLocationEvidence } from './qualification-evidence';

// Country is an attribute of a site, never proof that it buys. Do not join a
// procurement label in the navigation to an unrelated address in the footer.
const PLANT = /\b(?:(?:manufacturing|production|assembly) (?:plant|facility|site)|factory|werk|produktionsstandort|fertigungswerk|usine|planta de (?:producci[oó]n|fabricaci[oó]n))\b/iu;
const BUYING = /\b(?:purchasing|procurement|sourcing) (?:department|team|office|manager)|\b(?:einkaufsabteilung|service achats|departamento de compras)\b/iu;
export const NON_BUYING_SITE = /\b(?:sales offices?|representative offices?|warehouses?|distribution cent(?:er|re)s?|logistics|vertriebsbüro|lager|bureau commercial|oficina de ventas|almac[eé]n)\b/iu;
const OTHER_SUBJECT = /\b(?:no|not|former|closed|planned|future|customers?|clients?|suppliers?|vendors?|partners?|distributors?|visit|tour|projects?|competitors?|trade fair|exhibition)\b/iu;
const LEGAL_ENTITY = /\b(?:inc|llc|corp|ltd|gmbh|s\.p\.a|s\.a\.?u?|ltda|s\.a\. de c\.v)\b/iu;

// The product vocabulary is selective. Use standard English territory names
// for country headings outside that vocabulary, without interpreting free prose.
const territoryNames = new Map<string, string>();
function countryLabel(label: string): string | undefined {
  const known = normalizeCountryValue(label);
  if (known || label.length < 4 || !/^[\p{L} -]+$/u.test(label)) return known ?? undefined;
  if (!territoryNames.size) {
    const names = new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
    for (let i = 0; i < 676; i++) {
      const code = String.fromCharCode(65 + Math.floor(i / 26), 65 + i % 26);
      const name = names.of(code);
      if (name && !/^(?:EU|UN|QO|ZZ|X.)$/u.test(code)) territoryNames.set(name.toLowerCase(), code);
    }
  }
  return territoryNames.get(label.toLowerCase());
}

function countryOfLine(raw: string, usAddress = false): string | undefined {
  const line = raw.trim().replace(/[.,:;]+$/u, '');
  if (!line || line.length > 140 || /[@|]/u.test(line)) return;
  const state = /\b([A-Z]{2})\s+\d{5}(?:-\d{4})?$/u.exec(line)?.[1];
  if ((state && DIRECTORY_ADDRESS_HELPERS.US_STATES.has(state)) ||
      DIRECTORY_ADDRESS_HELPERS.matchUsFullStateZip(line)) return 'US';
  const last = line.split(',').at(-1)!.trim();
  if (last.length === 2 && last !== last.toUpperCase()) return;
  if (line.includes(',') && DIRECTORY_ADDRESS_HELPERS.US_STATES.has(last)) {
    // City, TN in a US location directory is not a Tunisian registration.
    return usAddress ? 'US' : undefined;
  }
  return countryLabel(last);
}

/** A production site supports demand for an already qualified product. This
 * does not assert that the site has independent purchasing authority. */
export function buyingSiteEvidence(page: CompanyOverviewPage, domain: string): CompanyLocationEvidence[] {
  if (!companyWebsiteSource(page.url, domain)) return [];
  const results = new Map<string, CompanyLocationEvidence>();
  const lines = page.text.normalize('NFKC').split(/\n+/u).map(line => line.trim()).filter(Boolean);
  const usAddress = lines.some(line => /\b[A-Z]{2}\s+\d{5}\b/u.test(line) && countryOfLine(line) === 'US');
  const purchasingDirectory = /\/(?:purchasing|procurement|einkauf)(?:\/|$)/iu.test(new URL(page.url).pathname) &&
    /\b(?:become a supplier|purchasing contacts|procurement contacts|lieferant werden)\b/iu.test(page.text);
  const add = (country: string, basis: 'purchasing' | 'manufacturing', quote: string) => {
    if (quote.length > 300 || !isContactFreeText(quote) || results.get(country)?.basis === 'purchasing') return;
    results.set(country, { country, basis, kind: 'operations', url: page.url, observedAt: page.fetchedAt, quote });
  };

  sites: for (const [index, line] of lines.entries()) {
    const plant = PLANT.exec(line) ?? /\(plant\)/iu.exec(line);
    const buying = BUYING.exec(line);
    const marker = buying ?? plant;
    const basis = buying ? 'purchasing' : 'manufacturing';
    if (marker && !OTHER_SUBJECT.test(line) && !NON_BUYING_SITE.test(line)) {
      // An explicit first-party sentence, including an independently operated subsidiary.
      const local = line.match(/\b(?:our|we (?:own|operate)|unser(?:e|er)?|notre|nuestra)\s+[^.;]{0,50}?\b(?:in|at|en) (?:the |den )?([\p{L} ]{2,42})/iu);
      if (local && local[0].includes(marker[0])) {
        const words = local[1]!.trim().split(/\s+/u);
        for (let n = Math.min(words.length, 4); n; n--) {
          const label = words.slice(0, n).join(' ');
          const country = countryOfLine(label);
          if (country) {
            add(country, basis, marker[0] + ' … ' + label);
            continue sites;
          }
        }
      }
      const subsidiary = /\b(?:Inc\.?|LLC|Ltd\.?|GmbH)\s*,?\s*([\p{L} ]{2,32}?)\s+(?:is|ist|est|es)\b/iu.exec(line);
      if (subsidiary && /\b(?:subsidiary|tochtergesellschaft|filiale)\b/iu.test(line) && marker.index < 180) {
        const country = countryOfLine(subsidiary[1]!);
        if (country) {
          if (subsidiary.index < marker.index) add(country, basis, line.slice(subsidiary.index, marker.index + marker[0].length));
          continue;
        }
      }
    }
    // Structured location cards. Stop before the next site, contact or role.
    const directoryEntry = purchasingDirectory && line.length <= 100 && LEGAL_ENTITY.test(line) &&
      !NON_BUYING_SITE.test(line) && !OTHER_SUBJECT.test(line);
    const namedPlant = plant && /\(plant\)/iu.test(line) && line.match(/([\p{L}]+)\s+\(plant\)/iu)?.[1];
    if (namedPlant && !NON_BUYING_SITE.test(line) && !OTHER_SUBJECT.test(line)) {
      const country = countryOfLine(namedPlant);
      if (country) { add(country, 'manufacturing', namedPlant + ' ' + plant[0]); continue; }
    }
    if (!directoryEntry && (!marker || line.length > 95 || OTHER_SUBJECT.test(line) || NON_BUYING_SITE.test(line))) continue;
    if (!directoryEntry && marker && marker.index > 0 && !LEGAL_ENTITY.test(line) &&
        !/^(?:our|unser|the)\s/iu.test(line) && !countryOfLine(line.slice(0, marker.index).replace(/\($/u, ''))) continue;
    if (!directoryEntry && marker && !/^[\s):.,-]*$/u.test(line.slice(marker.index + marker[0].length))) continue;
    // Use the matched organization on supplier directories, never a team's contact person.
    const label = directoryEntry ? line : marker![0];
    const type = directoryEntry ? 'purchasing' : basis;
    const prefix = marker && countryOfLine(line.slice(0, marker.index).replace(/\($/u, ''));
    if (prefix) { add(prefix, type, line); continue; }
    for (const next of lines.slice(index + 1, index + 6)) {
      if ((directoryEntry && LEGAL_ENTITY.test(next)) || next.length > 120 || OTHER_SUBJECT.test(next) || NON_BUYING_SITE.test(next) || PLANT.test(next) || BUYING.test(next) ||
          /@|\b(?:tel|phone|fax|e-mail)\b/iu.test(next)) break;
      const country = countryOfLine(next, usAddress);
      if (country) {
        const place = next.split(',').at(-1)!.trim();
        add(country, type, label + ' … ' + place);
        break;
      }
    }
  }
  // On a dedicated subsidiary page a facility may be a standalone item in
  // the services list. A global locations list cannot bind it to one country.
  if (!results.size && /\bthis subsidiary\b/iu.test(page.text) &&
      lines.some(line => PLANT.exec(line)?.[0] === line)) {
    const addresses = lines.map(line => countryOfLine(line, usAddress)).filter((c): c is string => Boolean(c));
    const country = addresses[0];
    const label = lines.find(line => PLANT.exec(line)?.[0] === line);
    const place = lines.find(line => countryOfLine(line, usAddress) === country)?.split(',').at(-1)?.trim();
    if (country && label && place && new Set(addresses).size === 1 && (usAddress || lines.some(l => /\d{4,}/u.test(l)))) {
      add(country, 'manufacturing', place + ' … ' + label);
    }
  }
  return [...results.values()];
}
