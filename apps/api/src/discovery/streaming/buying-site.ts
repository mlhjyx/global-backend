import { normalizeCountryValue } from '../company-normalization';
import { DIRECTORY_ADDRESS_HELPERS } from '../directory-card-address';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { CompanyLocationEvidence } from './qualification-evidence';

// Country is an attribute of a site, never proof that it buys. Do not join a
// procurement label in the navigation to an unrelated address in the footer.
const PLANT = /\b(?:(?:manufacturing|production|assembly) (?:plant|facility|site)|factory|werk|produktionsstandort|fertigungswerk|usine|planta de (?:producci[oó]n|fabricaci[oó]n))\b/iu;
const EXPLICIT_FACILITY_LINE = /\b(?:(?:manufacturing|production|assembly) (?:plant|facility|site)|produktionsstandort|fertigungswerk|planta de (?:producci[oó]n|fabricaci[oó]n))\b/iu;
const BUYING = /\b(?:purchasing|procurement|sourcing) (?:department|team|office|manager)|\b(?:einkaufsabteilung|service achats|departamento de compras)\b/iu;
export const NON_BUYING_SITE = /\b(?:sales (?:offices?|branches?|cent(?:er|re)s?|hubs?|& support|and support)|representative offices?|branch offices?|regional offices?|liaison offices?|commercial offices?|service (?:offices?|cent(?:er|re)s?)|after[- ]?sales(?: (?:offices?|cent(?:er|re)s?|support))?|support (?:offices?|cent(?:er|re)s?)|customer (?:service|support)|warehouses?|distribution cent(?:er|re)s?|fulfillment cent(?:er|re)s?|logistics|showrooms?|vertriebsbüro|zweigniederlassung|niederlassung|lager|bureau commercial|succursale|oficina (?:de ventas|comercial)|sucursal|almac[eé]n)\b/iu;
const CARD_NON_BUYING_HEADING = new RegExp(
  `${NON_BUYING_SITE.source}|\\b(?:sales(?:\\s*(?:&|and|/)\\s*(?:service|support|marketing))?|spare parts|technical support|service (?:&|and) support|distributors?|dealers?|agents?|representatives?)\\b`,
  'iu',
);
const CARD_SECTION_BREAK = /^(?!\d)[^,]{0,70}\b(?:offices?|headquarters|hq|branch(?:es)?|divisions?|subsidiar(?:y|ies)|showrooms?|depots?)\b/iu;
const PHONE_LINE = /@|\b(?:tel|phone|fax|e-mail|telefon|t[eé]l|www\.|https?:)\b|^\+?[\d(][\d\s().\-/]{6,}$/iu;
const POSTAL_CITY_LINE = /(?<!\d)\d{5}\s+[\p{L}]{2,}/u;
const FIRST_PARTY_OWNER = /\b(?:our|we (?:own|operate|run|have|maintain)|unser(?:e|er|em|en)?|wir (?:betreiben|haben)|notre|nos|nous (?:exploitons|poss[eé]dons)|nuestra|nuestro|operamos)\b/iu;
const DIRECT_SITE_LOCATION = /^(?:s|es|en)?(?:\s+(?:is|are|was|were|ist|sind|est|est[aá]))?(?:\s+(?:located|based|situated|headquartered|gelegen|ans[aä]ssig|situ[eé]e?|ubicad[ao]))?\s+(?:in|at|en|im|au|aux)\s+(?:the\s+|den\s+|der\s+|les\s+|los\s+)?([\p{L}0-9 ,.-]{2,48})/iu;
const EXPORT_OR_SALES_VERB = /\b(?:sells?|selling|exports?|exporting|distributes?|distributing|markets?|marketing|resells?|reselling|represents?|representing|ships?|shipping|from our)\b/iu;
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

const PURCHASING_HEADING = /\b(?:become a supplier|purchasing contacts|procurement contacts|lieferant werden|supplier portal|purchasing|procurement|sourcing|einkauf|achats|compras)\b/iu;

function hasNonBuyingCardHeading(lines: readonly string[], index: number, usAddress: boolean): boolean {
  const isNonBuying = (heading: string) =>
    !BUYING.test(heading) && (
      CARD_NON_BUYING_HEADING.test(heading) ||
      (!PURCHASING_HEADING.test(heading) && (OTHER_SUBJECT.test(heading) || CARD_SECTION_BREAK.test(heading)))
    );
  const prev1 = lines[index - 1];
  if (!prev1 || LEGAL_ENTITY.test(prev1) || PHONE_LINE.test(prev1)) return false;
  if (isNonBuying(prev1)) return true;
  const prev2 = lines[index - 2];
  if (prev2 && countryOfLine(prev1, usAddress) && !LEGAL_ENTITY.test(prev2) && !PHONE_LINE.test(prev2) &&
      !countryOfLine(prev2, usAddress) && isNonBuying(prev2)) {
    return true;
  }
  return false;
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
    let matchedProse = false;
    for (const sentence of line.split(/(?<=[.!?])\s+/u)) {
      const sentencePlant = PLANT.exec(sentence) ?? /\(plant\)/iu.exec(sentence);
      const sentenceBuying = BUYING.exec(sentence);
      const sentenceMarker = sentenceBuying ?? sentencePlant;
      if (!sentenceMarker || OTHER_SUBJECT.test(sentence) || NON_BUYING_SITE.test(sentence)) continue;
      const sentenceBasis = sentenceBuying ? 'purchasing' : 'manufacturing';
      // Anchor site location directly to the plant/purchasing noun so export/sales verbs cannot bridge across.
      const beforeMarker = sentence.slice(Math.max(0, sentenceMarker.index - 60), sentenceMarker.index);
      const afterMarker = sentence.slice(sentenceMarker.index + sentenceMarker[0].length);
      const local = FIRST_PARTY_OWNER.test(beforeMarker) ? DIRECT_SITE_LOCATION.exec(afterMarker) : null;
      if (local) {
        const segment = local[1]!.split(/[.;]/u)[0]!.trim();
        const directAddress = countryOfLine(segment, usAddress);
        if (directAddress) {
          add(directAddress, sentenceBasis, sentenceMarker[0] + ' … ' + segment);
          matchedProse = true;
          continue;
        }
        const words = segment.split(/\s+/u);
        for (let n = Math.min(words.length, 4); n; n--) {
          const label = words.slice(0, n).join(' ');
          const country = countryOfLine(label);
          if (country) {
            add(country, sentenceBasis, sentenceMarker[0] + ' … ' + label);
            matchedProse = true;
            break;
          }
        }
        if (matchedProse) continue;
      }
      const subsidiary = /\b(?:Inc\.?|LLC|Ltd\.?|GmbH)\s*,?\s*([\p{L} ]{2,32}?)\s+(?:is|ist|est|es)\b/iu.exec(sentence);
      if (subsidiary && /\b(?:subsidiary|tochtergesellschaft|filiale)\b/iu.test(sentence) &&
          sentenceMarker.index < 180 && subsidiary.index < sentenceMarker.index &&
          !EXPORT_OR_SALES_VERB.test(sentence.slice(subsidiary.index, sentenceMarker.index))) {
        const country = countryOfLine(subsidiary[1]!);
        if (country) {
          add(country, sentenceBasis, sentence.slice(subsidiary.index, sentenceMarker.index + sentenceMarker[0].length));
          matchedProse = true;
        }
      }
    }
    if (matchedProse) continue sites;

    const plant = PLANT.exec(line) ?? /\(plant\)/iu.exec(line);
    const buying = BUYING.exec(line);
    const marker = buying ?? plant;
    const basis = buying ? 'purchasing' : 'manufacturing';
    // Structured location cards. Stop before the next site, contact or role.
    const directoryEntry = purchasingDirectory && line.length <= 100 && LEGAL_ENTITY.test(line) &&
      !NON_BUYING_SITE.test(line) && !OTHER_SUBJECT.test(line) && !hasNonBuyingCardHeading(lines, index, usAddress);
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
    let seenEntity = directoryEntry || LEGAL_ENTITY.test(line);
    let seenAddress = false;
    let seenPostal = false;
    for (const [offset, next] of lines.slice(index + 1, index + 6).entries()) {
      const nextEntity = LEGAL_ENTITY.test(next);
      if ((nextEntity && (seenEntity || seenAddress || offset > 0)) ||
          next.length > 120 || OTHER_SUBJECT.test(next) || NON_BUYING_SITE.test(next) ||
          PLANT.test(next) || BUYING.test(next) || PHONE_LINE.test(next) ||
          (CARD_NON_BUYING_HEADING.test(next) && !BUYING.test(next)) ||
          (CARD_SECTION_BREAK.test(next) && !BUYING.test(next)) ||
          (seenPostal && /^\d+\s+/u.test(next))) break;
      const country = countryOfLine(next, usAddress);
      if (country) {
        const place = next.split(',').at(-1)!.trim();
        add(country, type, label + ' … ' + place);
        break;
      }
      if (nextEntity) seenEntity = true;
      if (/\b\d{4,6}\b/u.test(next)) seenAddress = true;
      if (POSTAL_CITY_LINE.test(next)) seenPostal = true;
    }
  }
  // On a dedicated subsidiary page a facility may be a standalone item in
  // the services list. A global locations list cannot bind it to one country.
  if (!results.size) {
    const subSentences = page.text.normalize('NFKC').split(/(?<=[.!?])\s+|\n+/u)
      .filter(sentence => /\bthis subsidiary\b/iu.test(sentence));
    const safeSubsidiary = subSentences.length > 0 &&
      subSentences.every(sentence => !NON_BUYING_SITE.test(sentence) && !OTHER_SUBJECT.test(sentence) &&
        !/\b(?:sales|after[- ]?sales|warehouse|distribution|representative|branch office)\b/iu.test(sentence));
    const label = safeSubsidiary ? lines.find(line => EXPLICIT_FACILITY_LINE.exec(line)?.[0] === line) : undefined;
    if (label) {
      const addresses = lines.map(line => countryOfLine(line, usAddress)).filter((c): c is string => Boolean(c));
      const country = addresses[0];
      const place = lines.find(line => countryOfLine(line, usAddress) === country)?.split(',').at(-1)?.trim();
      if (country && place && new Set(addresses).size === 1 && (usAddress || lines.some(l => /\d{4,}/u.test(l)))) {
        add(country, 'manufacturing', place + ' … ' + label);
      }
    }
  }
  return [...results.values()];
}
