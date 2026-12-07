import type { DirectoryAddress } from './directory-address-contract';
import {
  addressSecretariatFingerprint,
  DIRECTORY_ADDRESS_HELPERS as H,
  parseDirectoryCardAddress,
  type ParseDirectoryCardAddressOptions,
} from './directory-card-address';
import {
  getDirectoryCardAddressRefinementContext,
  type DirectoryListingEvidence,
} from './directory-card-evidence';
import {
  getDefaultLibpostalClient,
  resolveDirectoryAddressLibpostalMode,
  resolveLibpostalPageBudgetMs,
  resolveLibpostalTimeoutMs,
  type DirectoryAddressLibpostalMode,
  type LibpostalComponent,
  type LibpostalParseFn,
} from './libpostal-client';
import { normalizeCompanyName } from './identity';

const SPANISH_PROVINCES: ReadonlyMap<string, string> = new Map([
  ['alava', '01'], ['araba', '01'], ['albacete', '02'], ['alicante', '03'], ['alacant', '03'],
  ['almeria', '04'], ['avila', '05'], ['badajoz', '06'], ['illes balears', '07'], ['islas baleares', '07'], ['baleares', '07'],
  ['barcelona', '08'], ['burgos', '09'], ['caceres', '10'], ['cadiz', '11'], ['castellon', '12'], ['castello', '12'],
  ['ciudad real', '13'], ['cordoba', '14'], ['a coruna', '15'], ['la coruna', '15'], ['coruna', '15'],
  ['cuenca', '16'], ['girona', '17'], ['gerona', '17'], ['granada', '18'], ['guadalajara', '19'],
  ['gipuzkoa', '20'], ['guipuzcoa', '20'], ['huelva', '21'], ['huesca', '22'], ['jaen', '23'], ['leon', '24'],
  ['lleida', '25'], ['lerida', '25'], ['la rioja', '26'], ['rioja', '26'], ['lugo', '27'], ['madrid', '28'],
  ['malaga', '29'], ['murcia', '30'], ['navarra', '31'], ['nafarroa', '31'], ['ourense', '32'], ['orense', '32'],
  ['asturias', '33'], ['palencia', '34'], ['las palmas', '35'], ['pontevedra', '36'], ['salamanca', '37'],
  ['santa cruz de tenerife', '38'], ['cantabria', '39'], ['segovia', '40'], ['sevilla', '41'], ['soria', '42'],
  ['tarragona', '43'], ['teruel', '44'], ['toledo', '45'], ['valencia', '46'], ['valladolid', '47'],
  ['bizkaia', '48'], ['vizcaya', '48'], ['zamora', '49'], ['zaragoza', '50'], ['ceuta', '51'], ['melilla', '52'],
]);

const CA_PROVINCE_FULL_NAMES = new Set([
  'alberta', 'british columbia', 'manitoba', 'new brunswick', 'newfoundland and labrador',
  'newfoundland', 'northwest territories', 'nova scotia', 'nunavut', 'ontario',
  'prince edward island', 'quebec', 'québec', 'saskatchewan', 'yukon',
]);

const JP_POSTCODE_RE = /(?:〒\s*)?(\d{3}-\d{4})(?!\d)/u;
const SIX_DIGIT_POSTCODE_COUNTRIES = new Set(['SG', 'IN', 'RO', 'CN', 'RU', 'BY', 'KZ']);
const STRICT_FIVE_DIGIT_POSTCODE_COUNTRIES = new Set(['FI', 'MX', 'KR', 'ID', 'MY', 'TH', 'HR', 'UA', 'EE', 'LT']);
const FOUR_DIGIT_ZERO_OK_COUNTRIES = new Set(['AU', 'NO', 'ZA']);
const FOUR_DIGIT_NONZERO_COUNTRIES = new Set([
  'AT', 'CH', 'BE', 'DK', 'LU', 'NZ', 'HU', 'SI', 'BG', 'CY', 'LI', 'LV', 'PH', 'TN',
]);
const FOUR_DIGIT_PREFIX_RE = /^(?:(?:AT|CH|BE|DK|NO|LU|AU|NZ|HU|SI|ZA|BG|CY|LI|LV|A|B|L|H|N)-)?(\d{4})$/iu;
const FIVE_DIGIT_PREFIX_RE = /^(?:(?:DE|FR|IT|ES|TR|FI|MX|KR|LT|EE|HR|UA|D|F|I|E)-)?(\d{5})$/iu;
const SPACED_5_PREFIX_RE = /^(?:(?:SE|CZ|SK|GR|S)-)?(\d{3})\s?(\d{2})$/iu;

const PHONE_OR_WEB_TAIL_RE =
  /\s*(?:[|,;/]\s*)?(?:\b(?:tel(?:efon|ephone|efone|efoon)?|t[ée]l|phone|fax|faks|mob(?:ile)?|gsm|e-?mail|mail|web(?:site|seite)?|url|www)\b\s*[:.-]?\s*\S.*|https?:\/\/\S.*|\+\d{1,3}[\s.-]?\(?\d{1,4}\)?[\s.-]?\d{2,}.*)$/iu;
const BR_CEP_LABEL_RE = /\bCEP\s*[:.]?\s*/giu;
const PLZ_LABEL_RE = /\bPLZ\s*[:.]?\s*/giu;
const SUSPICIOUS_CITY_STREET_RE =
  /\b(?:road|rd\.?|street|str\.?|straße|strasse|avenue|ave\.?|boulevard|blvd\.?|lane|ln\.?|drive|dr\.?|rue|chemin|via|viale|calle|avenida|rua|straat|laan|gatan|ulica|mahalle(?:si)?|cadde(?:si)?|sokak|sok\.?)\b/iu;
const POSTCODE_CANDIDATE_HINT_RE =
  /(?:\b[1-9]\d{3}\s?[A-Z]{2}\b|\b\d{4}-\d{3}\b|\b\d{3}-\d{4}\b|\b\d{2}-\d{3}\b|\b\d{5}-\d{3}\b|\b\d{3}\s\d{2}\b|\b[A-Z]{1,2}\d[A-Z\d]?\s*\d[A-Z]{2}\b|\b[A-Z]\d[A-Z]\s?\d[A-Z]\d\b|\b\d{4,6}\b)/iu;

const MAX_DYNAMIC_TOKEN_LEN = 80;
const LIBPOSTAL_CONCURRENCY = 4;
/** Non-Latin scripts (CJK / Arabic / Hebrew / Thai / Devanagari) bypass libpostal and degrade directly to the rule parser. */
const NON_LATIN_SCRIPT_RE =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Hebrew}\p{Script=Thai}\p{Script=Devanagari}]/u;
const INVALID_LOCATION_PUNCT_RE = /[,，،;]/u;
const ROOM_OR_UNIT_BEFORE_4DIGIT_RE = /\b(?:room|rm\.?|suite|ste\.?|unit|apt\.?|apartment|floor|fl\.?|box|no\.?|#)\s+\d{4}\b/iu;

function isCleanLocationToken(value: string | undefined): value is string {
  if (!value) return false;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_DYNAMIC_TOKEN_LEN) return false;
  if (!/\p{L}/u.test(trimmed)) return false;
  if (INVALID_LOCATION_PUNCT_RE.test(trimmed)) return false;
  return true;
}

function foldLatin(value: string): string {
  return H.foldTurkish(value)
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .replace(/ß/gu, 'ss')
    .replace(/\s+/gu, ' ')
    .trim();
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function lookupSpanishProvince(raw: string | undefined): string | undefined {
  if (!raw || /\d/u.test(raw)) return undefined;
  const cleaned = foldLatin(raw).replace(/[^a-z\s]/gu, ' ').replace(/\s+/gu, ' ').trim();
  return SPANISH_PROVINCES.get(cleaned);
}

/**
 * Match a libpostal lowercase value back to its original casing/diacritics inside `rawNorm` in linear time.
 * Returns `undefined` when the value does not actually appear in `rawNorm` or contains invalid punctuation.
 */
function extractOriginalCaseMatch(rawNorm: string, lpValue: string): string | undefined {
  const cleaned = lpValue.trim();
  if (!isCleanLocationToken(cleaned)) return undefined;
  const tokens = cleaned.split(/\s+/u).filter(Boolean);
  if (tokens.length === 0 || tokens.length > 8) return undefined;
  const pattern = tokens.map((t) => escapeRegex(t)).join('[\\s\\-\'’./]+');
  const direct = new RegExp(`(?<![\\p{L}\\p{N}])(${pattern})(?![\\p{L}\\p{N}])`, 'iu').exec(rawNorm);
  if (direct?.[1]) {
    const hit = direct[1].trim();
    if (isCleanLocationToken(hit)) return hit;
  }
  const target = foldLatin(cleaned);
  if (!target) return undefined;
  for (const part of rawNorm.split(/[\n,;|]+/u)) {
    const trimmed = part.trim();
    if (trimmed && foldLatin(trimmed) === target && isCleanLocationToken(trimmed)) return trimmed;
  }
  const targetWords = target.split(' ').filter(Boolean);
  if (targetWords.length > 0 && targetWords.length <= 6) {
    for (const part of rawNorm.split(/[\n,;|]+/u)) {
      const origWords = part.trim().split(/\s+/u).filter(Boolean);
      for (let i = 0; i <= origWords.length - targetWords.length; i += 1) {
        const slice = origWords.slice(i, i + targetWords.length).join(' ');
        if (foldLatin(slice) === target && isCleanLocationToken(slice)) return slice;
      }
    }
  }
  return undefined;
}

/** Linear-time split on trailing `" - <country>"` / `" — <country>"` without backtracking quantifiers. */
function splitTrailingDashCountry(segment: string, expectedCountry: string): string | undefined {
  for (const sep of [' - ', ' – ', ' — ', ' / ']) {
    const idx = segment.lastIndexOf(sep);
    if (idx <= 0) continue;
    const right = segment.slice(idx + sep.length).trim();
    if (right.length >= 3 && right.length <= 28 && H.explicitCountryCode(right) === expectedCountry) {
      return segment.slice(0, idx).trim();
    }
  }
  const hyphenIdx = segment.lastIndexOf('-');
  if (hyphenIdx > 0) {
    const right = segment.slice(hyphenIdx + 1).trim();
    if (right.length >= 3 && right.length <= 24 && !/\d/u.test(right) && H.explicitCountryCode(right) === expectedCountry) {
      return segment.slice(0, hyphenIdx).trim();
    }
  }
  return undefined;
}

/** Linear-time split of trailing Dutch 2-3 letter province abbreviation (`"Zwolle OV"` -> `{ city: "Zwolle", region: "OV" }`). */
function splitDutchCityProvinceAbbr(cityText: string): { city: string; region: string } | undefined {
  const trimmed = cityText.trim();
  const lastSpace = trimmed.lastIndexOf(' ');
  if (lastSpace <= 1) return undefined;
  const tail = trimmed.slice(lastSpace + 1);
  if (tail.length >= 2 && tail.length <= 3 && H.NL_PROVINCE_ABBR.has(tail)) {
    const head = trimmed.slice(0, lastSpace).trim();
    if (head) return { city: head, region: tail };
  }
  return undefined;
}

/** Prepare a bounded, noise-stripped single-line string for libpostal HTTP `/parse`. */
export function precleanAddressForLibpostal(rawInput: string): string | undefined {
  if (!rawInput || rawInput.length > 2_000) return undefined;
  const normalized = rawInput
    .normalize('NFKC')
    .replace(/i\u0307/gu, 'i')
    .normalize('NFC')
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/[\u2028\u2029]/gu, '\n')
    .replace(/\u00A0/gu, ' ')
    .replace(/\r\n?/gu, '\n');

  const lines: string[] = [];
  for (const rawLine of normalized.split('\n')) {
    let line = rawLine.replace(/\s+/gu, ' ').trim();
    if (!line) continue;
    if (lines.length === 0) {
      line = line
        .replace(H.LEADING_ADDRESS_LABEL_RE, '')
        .replace(/^[:\-–—]+\s*/u, '')
        .trim();
      if (!line) continue;
    }
    if (H.NON_ADDRESS_TAIL_LINE_RE.test(line)) break;
    if (/@/u.test(line)) continue;
    const tailMatch = PHONE_OR_WEB_TAIL_RE.exec(line);
    if (tailMatch) {
      line = line.slice(0, tailMatch.index).trim();
    }
    line = line.replace(/\s*\|\s*/gu, ', ').replace(/\s+/gu, ' ').trim();
    if (line) lines.push(line);
  }
  const joined = lines.join(', ').replace(/,\s*,+/gu, ', ').replace(/^[,\s]+|[,\s]+$/gu, '').trim();
  if (joined.length < 3 || Buffer.byteLength(joined, 'utf8') > 950) return undefined;
  if (H.PLACEHOLDER_ADDRESS_RE.test(joined)) return undefined;
  return joined;
}

interface UsStateZipMatch {
  readonly state: string;
  readonly zip: string;
}

function findUsStateZip(rawNorm: string, components: readonly LibpostalComponent[]): UsStateZipMatch | undefined {
  const abbrMatch = /(?:^|[,\s])([A-Za-z]{2})\s+(\d{5}(?:-\d{4})?)(?=$|[\s,;.)]|USA?\b)/u.exec(rawNorm);
  if (abbrMatch) {
    const st = abbrMatch[1]!.toUpperCase();
    if (H.US_STATES.has(st)) return { state: st, zip: abbrMatch[2]! };
  }
  // Glued US state+ZIP (e.g. "MN55118")
  const gluedMatch = /(?:^|[,\s])([A-Z]{2})(\d{5}(?:-\d{4})?)(?=$|[\s,;.)])/u.exec(rawNorm);
  if (gluedMatch && H.US_STATES.has(gluedMatch[1]!)) {
    return { state: gluedMatch[1]!, zip: gluedMatch[2]! };
  }
  for (const seg of rawNorm.split(/[\n,;]+/u)) {
    const full = H.matchUsFullStateZip(seg.trim());
    if (full) return { state: full.region, zip: full.postalCode };
  }
  const lpStates = components.filter((c) => c.label === 'state').map((c) => c.value.trim());
  const lpPcs = components.filter((c) => c.label === 'postcode').map((c) => c.value.trim());
  const lastState = lpStates.at(-1);
  const lastPc = lpPcs.at(-1);
  if (lastState && lastPc && /^\d{5}(?:-\d{4})?$/u.test(lastPc)) {
    const upper = lastState.toUpperCase();
    if (H.US_STATES.has(upper)) return { state: upper, zip: lastPc };
    const fromName = H.US_STATE_NAMES.get(lastState.toLowerCase());
    if (fromName) return { state: fromName, zip: lastPc };
  }
  return undefined;
}

interface PreMatchedPostcodes {
  uk?: string;
  ca?: string;
  ie?: string;
  br?: string;
  nl?: string;
  pl?: string;
  pt?: string;
  jp?: string;
  spaced5?: string;
  hasDigit6: boolean;
  hasDigit5: boolean;
  hasDigit4: boolean;
  hasLeadingZeroDigit4: boolean;
}

function isCountryCompatibleWithShape(cc: string, pre: PreMatchedPostcodes, strictNumeric = true): boolean {
  if (pre.uk) return cc === 'GB';
  if (pre.ca) return cc === 'CA';
  if (pre.ie) return cc === 'IE';
  if (pre.br) return cc === 'BR';
  if (pre.pl) return cc === 'PL';
  if (pre.pt) return cc === 'PT';
  if (pre.jp) return cc === 'JP';
  if (pre.spaced5) return H.SPACED5_POSTCODE_COUNTRIES.has(cc);
  if (!strictNumeric) return true;
  if (pre.hasDigit6) return SIX_DIGIT_POSTCODE_COUNTRIES.has(cc);
  if (pre.hasDigit5) return H.DIGIT5_POSTCODE_COUNTRIES.has(cc) || STRICT_FIVE_DIGIT_POSTCODE_COUNTRIES.has(cc);
  if (pre.hasLeadingZeroDigit4) return FOUR_DIGIT_ZERO_OK_COUNTRIES.has(cc);
  if (pre.hasDigit4) {
    return (
      H.DIGIT4_POSTCODE_COUNTRIES.has(cc) ||
      FOUR_DIGIT_ZERO_OK_COUNTRIES.has(cc) ||
      FOUR_DIGIT_NONZERO_COUNTRIES.has(cc)
    );
  }
  return true;
}

/** True only when the address already contains a direct national postcode matching `cc` (used to corroborate ambiguous 2-letter tail tokens). */
function hasDirectPostcodeForCountry(
  cc: string,
  pre: PreMatchedPostcodes,
  usStateZip: UsStateZipMatch | undefined,
): boolean {
  if (cc === 'GB') return Boolean(pre.uk);
  if (cc === 'CA') return Boolean(pre.ca);
  if (cc === 'IE') return Boolean(pre.ie);
  if (cc === 'BR') return Boolean(pre.br);
  if (cc === 'NL') return Boolean(pre.nl);
  if (cc === 'PL') return Boolean(pre.pl);
  if (cc === 'PT') return Boolean(pre.pt);
  if (cc === 'JP') return Boolean(pre.jp);
  if (cc === 'US') return Boolean(usStateZip);
  if (H.SPACED5_POSTCODE_COUNTRIES.has(cc)) return Boolean(pre.spaced5);
  if (SIX_DIGIT_POSTCODE_COUNTRIES.has(cc)) return pre.hasDigit6;
  if (H.DIGIT5_POSTCODE_COUNTRIES.has(cc) || STRICT_FIVE_DIGIT_POSTCODE_COUNTRIES.has(cc)) return pre.hasDigit5;
  if (FOUR_DIGIT_ZERO_OK_COUNTRIES.has(cc)) return pre.hasDigit4 || pre.hasLeadingZeroDigit4;
  if (H.DIGIT4_POSTCODE_COUNTRIES.has(cc) || FOUR_DIGIT_NONZERO_COUNTRIES.has(cc)) return pre.hasDigit4;
  return false;
}

function hasStrongCountryHint(code: string, options: ParseDirectoryCardAddressOptions): boolean {
  return (
    options.phoneCountryHint === code ||
    options.catalogSingleCountry === code ||
    options.pageTldCountryHint === code
  );
}

/**
 * Deterministic evidence check before trusting a libpostal `country` label:
 * rejects bare 2-letter state abbreviations, ambiguous "Georgia", and country words buried inside street names.
 */
function corroboratesLibpostalCountry(
  lpCountryValue: string,
  rawSegments: readonly string[],
  usStateZip: UsStateZipMatch | undefined,
  pre: PreMatchedPostcodes,
  lpStatesLower: ReadonlySet<string>,
  options: ParseDirectoryCardAddressOptions,
): string | undefined {
  const cleaned = lpCountryValue.replace(/^[/\-–—\s.]+|[/\-–—\s.]+$/gu, '').trim();
  if (!cleaned || cleaned.length > 48) return undefined;
  const code = H.explicitCountryCode(cleaned);
  if (!code) return undefined;

  // Guard 1: Never treat 2-letter US/CA/AU/BR state abbreviations or libpostal-labeled states as country codes
  // without a matching national postcode or matching context hint.
  if (cleaned.length === 2) {
    const upper = cleaned.toUpperCase();
    const isAmbiguousState = H.AMBIGUOUS_STATE_ABBR_SET.has(upper) || lpStatesLower.has(cleaned.toLowerCase());
    if (isAmbiguousState && !hasDirectPostcodeForCountry(code, pre, usStateZip) && !hasStrongCountryHint(code, options)) {
      return undefined;
    }
  }
  // Guard 1b: Bare "Georgia" without 4-digit Georgian postcode or GE context is ambiguous with US state Georgia
  if (cleaned.toLowerCase() === 'georgia' && !pre.hasDigit4 && !hasStrongCountryHint('GE', options)) {
    return undefined;
  }

  // Guard 2: Country word must appear at a real tail/standalone boundary in `rawSegments` (never inside a street name!)
  const foldedLp = foldLatin(cleaned);
  const lastSeg = rawSegments[rawSegments.length - 1] ?? '';
  const prevSeg = rawSegments.length >= 2 ? rawSegments[rawSegments.length - 2]! : '';
  const tailSegments = [lastSeg, prevSeg].filter(Boolean);
  let boundaryMatched = false;
  for (const seg of tailSegments) {
    const foldedSeg = foldLatin(seg);
    if (foldedSeg === foldedLp) {
      if (cleaned.length > 2 || rawSegments.length >= 2) {
        boundaryMatched = true;
        break;
      }
    }
    if (foldedSeg.endsWith(` ${foldedLp}`) || foldedSeg.endsWith(`-${foldedLp}`) || foldedSeg.endsWith(`/${foldedLp}`)) {
      if (cleaned.length > 2) {
        boundaryMatched = true;
        break;
      }
    }
    if (splitTrailingDashCountry(seg, code) !== undefined) {
      boundaryMatched = true;
      break;
    }
  }
  if (!boundaryMatched) return undefined;

  // Guard 3: Must not contradict an unambiguous national postcode shape in the same address.
  // Explicit >2-char full country names tolerate malformed numeric postcodes (e.g. "123456 Berlin, Germany").
  if (!isCountryCompatibleWithShape(code, pre, cleaned.length <= 2)) return undefined;
  return code;
}

function compactDigitsOrAlnum(value: string): string {
  return value.toUpperCase().replace(/[^A-Z0-9]/gu, '');
}

/** Verify a postcode candidate actually exists in `rawNorm` (ignoring spaces/hyphens) to prevent hallucination. */
function appearsInRaw(rawCompactUpper: string, candidate: string): boolean {
  const needle = compactDigitsOrAlnum(candidate);
  return needle.length >= 3 && rawCompactUpper.includes(needle);
}

/** Strict country-matched postcode validation; returns `undefined` on any mismatch (prefer blank over wrong value). */
export function validatePostcodeForCountry(
  country: string | undefined,
  rawNorm: string,
  lpPostcodes: readonly string[],
  pre: PreMatchedPostcodes,
  usStateZip?: UsStateZipMatch,
  fallbackPostalCode?: string,
): string | undefined {
  const rawCompactUpper = compactDigitsOrAlnum(rawNorm);
  const candidatePool = [
    ...lpPostcodes.slice().reverse(),
    ...(fallbackPostalCode ? [fallbackPostalCode.trim()] : []),
  ].filter((c) => Boolean(c) && appearsInRaw(rawCompactUpper, c));

  if (country === 'GB') return pre.uk;
  if (country === 'CA') return pre.ca;
  if (country === 'IE') return pre.ie;
  if (country === 'NL') return pre.nl;
  if (country === 'BR') return pre.br;

  if (country === 'US') {
    if (usStateZip) return usStateZip.zip;
    for (const cand of candidatePool) {
      const m = /^(?:[A-Z]{2}\s*)?(\d{5}(?:-\d{4})?)$/iu.exec(cand);
      if (m) return m[1];
    }
    return undefined;
  }

  if (country === 'DE') {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:(?:D|DE)-)?(\d{5})(?=$|[\s,;)\n])/gu)].map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = FIVE_DIGIT_PREFIX_RE.exec(cand);
      if (m) {
        const num = Number(m[1]);
        if (num >= 1001 && num <= 99998) return m[1];
      }
    }
    return undefined;
  }

  if (country === 'FR') {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:(?:F|FR)-)?((?:0[1-9]|[1-8]\d|9[0-8])\s?\d{3})(?=$|[\s,;)\n])/gu)]
      .map((m) => m[1]!.replace(/\s+/gu, ''));
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const compact = cand.replace(/\s+/gu, '');
      const m = /^(?:(?:F|FR)-)?((?:0[1-9]|[1-8]\d|9[0-8])\d{3})$/iu.exec(compact);
      if (m) return m[1];
    }
    return undefined;
  }

  if (country === 'ES') {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:(?:E|ES)-)?((?:0[1-9]|[1-4]\d|5[0-2])\d{3})(?=$|[\s,;)\n])/gu)]
      .map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = /^(?:(?:E|ES)-)?((?:0[1-9]|[1-4]\d|5[0-2])\d{3})$/iu.exec(cand);
      if (m) return m[1];
    }
    return undefined;
  }

  if (country === 'IT') {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:(?:I|IT)-)?(\d{5})(?=$|[\s,;)\n])/gu)].map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = FIVE_DIGIT_PREFIX_RE.exec(cand);
      if (m) {
        const num = Number(m[1]);
        if (num >= 10 && num <= 98168) return m[1];
      }
    }
    return undefined;
  }

  if (country === 'TR') {
    for (const cand of candidatePool) {
      const m = /^(?:TR-)?((?:0[1-9]|[1-7]\d|8[01])\d{3})$/iu.exec(cand);
      if (m) return m[1];
    }
    return H.extractTurkishPostcode(rawNorm).postalCode;
  }

  if (country === 'PL') return pre.pl;
  if (country === 'PT') return pre.pt;
  if (country === 'JP') return pre.jp;

  if (country && H.SPACED5_POSTCODE_COUNTRIES.has(country)) {
    if (pre.spaced5) return pre.spaced5;
    for (const cand of candidatePool) {
      const m = SPACED_5_PREFIX_RE.exec(cand);
      if (m) return `${m[1]} ${m[2]}`;
    }
    return undefined;
  }

  if (country && (FOUR_DIGIT_ZERO_OK_COUNTRIES.has(country) || FOUR_DIGIT_NONZERO_COUNTRIES.has(country))) {
    const allowLeadingZero = FOUR_DIGIT_ZERO_OK_COUNTRIES.has(country);
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:(?:AT|CH|BE|DK|NO|LU|AU|NZ|HU|SI|ZA|BG|CY|LI|LV|A|B|L|H|N)-)?(\d{4})(?=$|[\s,;)\n])/gu)]
      .map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = FOUR_DIGIT_PREFIX_RE.exec(cand);
      if (!m) continue;
      if (!allowLeadingZero && m[1]!.startsWith('0')) continue;
      const num = Number(m[1]);
      if (country === 'AU' && num < 200) continue;
      if (num >= 1) return m[1];
    }
    return undefined;
  }

  if (country && STRICT_FIVE_DIGIT_POSTCODE_COUNTRIES.has(country)) {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(?:[A-Z]{1,2}-)?(\d{5})(?=$|[\s,;)\n])/gu)].map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = FIVE_DIGIT_PREFIX_RE.exec(cand);
      if (m) return m[1];
    }
    return undefined;
  }

  if (country && SIX_DIGIT_POSTCODE_COUNTRIES.has(country)) {
    const rawMatches = [...rawNorm.matchAll(/(?:^|[\s,;(])(\d{6})(?=$|[\s,;)\n])/gu)].map((m) => m[1]!);
    for (const cand of [...candidatePool, ...rawMatches.reverse()]) {
      const m = /^(\d{6})$/u.exec(cand);
      if (m) return m[1];
    }
    return undefined;
  }

  if (country === 'TW') {
    for (const cand of candidatePool) {
      const m = /^(\d{3}(?:\d{2,3})?)$/u.exec(cand);
      if (m) return m[1];
    }
    return undefined;
  }

  if (!country) {
    return pre.uk ?? pre.ca ?? pre.ie ?? pre.br;
  }

  return undefined;
}

function stripPostcodeSegment(segment: string, postalCode: string, allowSpacesInPc = false): { before: string; after: string } | undefined {
  if (postalCode.length > MAX_DYNAMIC_TOKEN_LEN) return undefined;
  const pattern = allowSpacesInPc ? escapeRegex(postalCode).replace(/\s+/gu, '\\s*') : escapeRegex(postalCode);
  const re = new RegExp(`(?:^|[\\s,;(\\-–—/])(?:[A-Z]{1,3}-|〒\\s*)?${pattern}(?=$|[\\s,;.)\\-–—/])`, 'iu');
  const m = re.exec(segment);
  if (!m) return undefined;
  const matchStart = m.index;
  const matchEnd = m.index + m[0].length;
  const before = segment.slice(0, matchStart).replace(/[,;:\s\-–—/]+$/u, '').trim();
  const after = segment.slice(matchEnd).replace(/^[,;:\s\-–—/]+/u, '').trim();
  return { before, after };
}

/** Deterministic validity check for an already-extracted postcode against its country format. */
export function isValidPostcodeForCountry(country: string, postalCode: string): boolean {
  const pc = postalCode.trim().toUpperCase();
  if (!pc) return false;
  if (country === 'GB') return H.UK_FULL_POSTCODE_RE.test(pc) && !H.UK_EC_WC_INVALID_RE.test(pc);
  if (country === 'CA') return /^[ABCEGHJ-NPRSTVXY]\d[ABCEGHJ-NPRSTVWXYZ]\s?\d[ABCEGHJ-NPRSTVWXYZ]\d$/u.test(pc);
  if (country === 'IE') return /^(?:[AC-FHKNPRTV-Y]\d{2}|D6W)\s?[0-9AC-FHKNPRTV-Y]{4}$/u.test(pc) && /\d/u.test(pc.slice(-4));
  if (country === 'NL') return /^[1-9]\d{3}\s?[A-Z]{2}$/u.test(pc);
  if (country === 'BR') return /^\d{5}-\d{3}$/u.test(pc);
  if (country === 'US') return /^\d{5}(?:-\d{4})?$/u.test(pc);
  if (country === 'DE') return /^\d{5}$/u.test(pc) && Number(pc) >= 1001 && Number(pc) <= 99998;
  if (country === 'FR') return /^(?:0[1-9]|[1-8]\d|9[0-8])\d{3}$/u.test(pc.replace(/\s+/gu, ''));
  if (country === 'ES') return /^(?:0[1-9]|[1-4]\d|5[0-2])\d{3}$/u.test(pc);
  if (country === 'IT') return /^\d{5}$/u.test(pc) && Number(pc) >= 10 && Number(pc) <= 98168;
  if (country === 'TR') return /^(?:0[1-9]|[1-7]\d|8[01])\d{3}$/u.test(pc);
  if (country === 'PL') return /^\d{2}-\d{3}$/u.test(pc);
  if (country === 'PT') return /^\d{4}-\d{3}$/u.test(pc);
  if (country === 'JP') return /^\d{3}-\d{4}$/u.test(pc);
  if (H.SPACED5_POSTCODE_COUNTRIES.has(country)) return /^\d{3}\s?\d{2}$/u.test(pc);
  if (FOUR_DIGIT_ZERO_OK_COUNTRIES.has(country)) return /^\d{4}$/u.test(pc) && (country !== 'AU' || Number(pc) >= 200);
  if (FOUR_DIGIT_NONZERO_COUNTRIES.has(country)) return /^[1-9]\d{3}$/u.test(pc);
  if (STRICT_FIVE_DIGIT_POSTCODE_COUNTRIES.has(country)) return /^\d{5}$/u.test(pc);
  if (SIX_DIGIT_POSTCODE_COUNTRIES.has(country)) return /^\d{6}$/u.test(pc);
  if (country === 'TW') return /^\d{3}(?:\d{2,3})?$/u.test(pc);
  return true;
}

function stripTrailingTokenLinear(segment: string, token: string): string | undefined {
  if (!token || token.length > MAX_DYNAMIC_TOKEN_LEN) return undefined;
  const re = new RegExp(`(?:^|[,;\\s\\-–—/]+)${escapeRegex(token)}\\.?\\s*$`, 'iu');
  if (!re.test(segment)) return undefined;
  return segment.replace(re, '').replace(/[,;:\s\-–—/]+$/u, '').trim();
}

/**
 * Formalized 口径映射 + 确定性校验:
 * Transforms raw directory address text + libpostal parsed components into a contract-validated DirectoryAddress.
 * Precision-first: country MUST have deterministic evidence, postcode MUST match country format, and original
 * punctuation/casing are preserved from `raw`.
 */
export function parseAddressWithLibpostalComponents(
  rawInput: string,
  components: readonly LibpostalComponent[],
  options: ParseDirectoryCardAddressOptions = {},
): DirectoryAddress | undefined {
  const raw = H.cleanRawAddressText(rawInput, options.companyName, options.companyNorm);
  if (!raw) return undefined;
  if (H.PROSE_DESCRIPTION_RE.test(raw)) return undefined;
  // Non-Latin scripts (CJK / Arabic / Hebrew / Thai / Devanagari) bypass libpostal and degrade directly to the rule parser
  if (NON_LATIN_SCRIPT_RE.test(raw)) return undefined;

  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= options.companyName ? normalizeCompanyName(options.companyName) : '');

  const rawNorm = raw
    .replace(/\s*\|\s*/gu, ', ')
    .replace(/\.\s+(?=(?:U\.?K\.?|United\s+Kingdom|Great\s+Britain|England|Scotland|Wales|Northern\s+Ireland)(?:$|[\s,;]))/giu, ', ');
  const rawSegments = rawNorm
    .split(/[\n,;]+/u)
    .map((s) => s.replace(/\s+/gu, ' ').trim())
    .filter((s) => Boolean(s) && s !== '.' && !/^\+\d{1,3}$/u.test(s));
  if (rawSegments.length === 0) return undefined;

  // === Step 1: Pre-detect unambiguous national postcode shapes ===
  const pre: PreMatchedPostcodes = {
    hasDigit6: false,
    hasDigit5: false,
    hasDigit4: false,
    hasLeadingZeroDigit4: false,
  };

  const ukM = H.UK_FULL_POSTCODE_RE.exec(rawNorm);
  if (ukM) {
    const compact = ukM[1]!.toUpperCase().replace(/\s+/gu, '');
    const formatted = `${compact.slice(0, -3)} ${compact.slice(-3)}`;
    if (!H.UK_EC_WC_INVALID_RE.test(formatted)) pre.uk = formatted;
  }
  const caM = !pre.uk ? H.CA_POSTCODE_RE.exec(rawNorm) : null;
  if (caM) pre.ca = `${caM[1]!.toUpperCase()} ${caM[2]!.toUpperCase()}`;

  const ieM = !pre.uk && !pre.ca ? H.IE_EIRCODE_RE.exec(rawNorm) : null;
  if (ieM && /\d/u.test(ieM[2]!)) pre.ie = `${ieM[1]!.toUpperCase()} ${ieM[2]!.toUpperCase()}`;

  const brM = !pre.uk ? H.BR_POSTCODE_RE.exec(rawNorm) : null;
  if (brM) pre.br = `${brM[1]!}${brM[2]!}-${brM[3]!.trim()}`;

  const plM = !pre.uk && !pre.ca && !pre.ie && !pre.br ? H.PL_POSTCODE_RE.exec(rawNorm) : null;
  if (plM) pre.pl = plM[1]!;

  const ptM = !pre.uk && !pre.ca && !pre.ie && !pre.br ? H.PT_POSTCODE_RE.exec(rawNorm) : null;
  if (ptM) pre.pt = ptM[1]!;

  const jpM = !pre.uk && !pre.br && !pre.pt ? JP_POSTCODE_RE.exec(rawNorm) : null;
  if (jpM && (/〒/u.test(rawNorm) || /\b(?:japan|tokyo|osaka|kyoto|yokohama|nagoya|fukuoka|sapporo|kobe)\b/iu.test(rawNorm))) {
    pre.jp = jpM[1]!;
  }

  const sp5M = !pre.uk && !pre.br && !pre.pl && !pre.pt && !pre.jp ? H.SPACED_5_POSTCODE_RE.exec(rawNorm) : null;
  if (sp5M) pre.spaced5 = sp5M[1]!;

  const usStateZip = findUsStateZip(rawNorm, components);
  const rawNlMatch = !pre.uk && !pre.ca && !pre.ie && !pre.br && !usStateZip ? H.matchDutchPostcode(rawNorm) : null;

  const hasFrSpaced5 =
    H.FR_STREET_MARKER_RE.test(rawNorm) &&
    rawSegments.some((s) => /(?:^|[\s\-–—])(?:(?:F|FR)-)?(?:0[1-9]|[1-8]\d|9[0-8])\s\d{3}(?:\s+\p{L}|$)/u.test(s));
  pre.hasDigit6 =
    !pre.uk && !pre.ca && !pre.ie && !pre.br && !pre.pl && !pre.pt && !pre.jp && !pre.spaced5 &&
    (rawSegments.some((s) => /(?:^|[\s\-–—])\d{6}(?:\s+\p{L}|$)/u.test(s)) ||
      components.some((c) => c.label === 'postcode' && /^\d{6}$/u.test(c.value.trim())));
  pre.hasDigit5 =
    !pre.hasDigit6 && !pre.uk && !pre.ca && !pre.ie && !pre.br && !pre.pl && !pre.pt && !pre.jp && !pre.spaced5 &&
    (hasFrSpaced5 ||
      rawSegments.some((s) => /(?:^|[\s\-–—])(?:[A-Z]{1,2}-)?\d{5}(?:\s+\p{L}|$)/u.test(s)) ||
      components.some((c) => c.label === 'postcode' && FIVE_DIGIT_PREFIX_RE.test(c.value)));
  const digit4EligibleSegments = rawSegments.filter((s) => !ROOM_OR_UNIT_BEFORE_4DIGIT_RE.test(s));
  pre.hasLeadingZeroDigit4 =
    !pre.hasDigit6 && !pre.hasDigit5 && !pre.uk && !pre.ca && !pre.ie && !pre.br && !pre.pl && !pre.pt && !pre.jp && !pre.spaced5 &&
    (digit4EligibleSegments.some((s) => /(?:^|[\s\-–—])(?:[A-Z]{1,2}-)?0\d{3}(?:\s+\p{L}|$)/u.test(s)) ||
      components.some((c) => c.label === 'postcode' && /^(?:[A-Z]{1,2}-)?0\d{3}$/iu.test(c.value.trim())));
  pre.hasDigit4 =
    !pre.hasDigit6 && !pre.hasDigit5 && !pre.hasLeadingZeroDigit4 && !pre.uk && !pre.ca && !pre.ie && !pre.br && !pre.pl && !pre.pt && !pre.jp && !pre.spaced5 &&
    (digit4EligibleSegments.some((s) => /(?:^|[\s\-–—])(?:[A-Z]{1,2}-)?[1-9]\d{3}(?:\s+\p{L}|$)/u.test(s)) ||
      components.some((c) => c.label === 'postcode' && /^(?:[A-Z]{1,2}-)?[1-9]\d{3}$/iu.test(c.value.trim())));

  const lpStatesLower = new Set(
    components.filter((c) => c.label === 'state').map((c) => c.value.trim().toLowerCase()),
  );

  // === Step 2: Deterministic Evidence-Only Country Resolution ===
  let country = H.explicitCountryCode(options.explicitCountry);
  if (!country && pre.uk) country = 'GB';
  if (!country && pre.ca) country = 'CA';
  if (!country && pre.ie) country = 'IE';
  if (!country && pre.br) country = 'BR';
  if (!country && pre.jp) country = 'JP';

  if (!country) {
    const isoPrefix = H.ISO_POSTAL_PREFIX_RE.exec(rawNorm);
    if (isoPrefix) country = H.ISO_POSTAL_PREFIX_COUNTRY[isoPrefix[1]!];
  }

  // Libpostal country component ONLY when deterministically corroborated at a tail/standalone boundary
  if (!country) {
    for (const c of components) {
      if (c.label !== 'country') continue;
      const corroborated = corroboratesLibpostalCountry(c.value, rawSegments, usStateZip, pre, lpStatesLower, options);
      if (corroborated) {
        country = corroborated;
        break;
      }
    }
  }

  // Trailing explicit country segment / dash tail
  if (!country && rawSegments.length > 0) {
    const lastSeg = rawSegments[rawSegments.length - 1]!;
    const lastUpper = lastSeg.toUpperCase();
    const lastIsAmbiguousState =
      lastSeg.length === 2 &&
      (H.AMBIGUOUS_STATE_ABBR_SET.has(lastUpper) || lpStatesLower.has(lastSeg.toLowerCase()));
    const direct = H.explicitCountryCode(lastSeg);
    if (direct && (lastSeg.length > 2 || rawSegments.length >= 2)) {
      const stateBlocked =
        lastIsAmbiguousState &&
        !hasDirectPostcodeForCountry(direct, pre, usStateZip) &&
        !hasStrongCountryHint(direct, options);
      const georgiaBlocked =
        lastSeg.toLowerCase() === 'georgia' && !pre.hasDigit4 && !hasStrongCountryHint('GE', options);
      if (!stateBlocked && !georgiaBlocked && isCountryCompatibleWithShape(direct, pre, lastSeg.length <= 2)) {
        country = direct;
      }
    }
    if (!country) {
      for (const sep of [' - ', ' – ', ' — ', ' / ']) {
        const idx = lastSeg.lastIndexOf(sep);
        if (idx > 0) {
          const right = lastSeg.slice(idx + sep.length).trim();
          const code = H.explicitCountryCode(right);
          const rightAmbiguousState =
            right.length === 2 &&
            (H.AMBIGUOUS_STATE_ABBR_SET.has(right.toUpperCase()) || lpStatesLower.has(right.toLowerCase()));
          if (
            code &&
            !(rightAmbiguousState && !hasDirectPostcodeForCountry(code, pre, usStateZip) && !hasStrongCountryHint(code, options)) &&
            !(right.toLowerCase() === 'georgia' && !pre.hasDigit4 && !hasStrongCountryHint('GE', options)) &&
            isCountryCompatibleWithShape(code, pre, right.length <= 2)
          ) {
            country = code;
            break;
          }
        }
      }
    }
    if (!country && /\bUSA\b/u.test(lastSeg)) country = 'US';
    if (!country && /\bIreland\b/iu.test(lastSeg)) country = 'IE';
  }
  if (!country && /\bSingapore\b/iu.test(rawNorm) && /\b\d{6}\b/u.test(rawNorm)) country = 'SG';

  if (!country && usStateZip) country = 'US';

  // Canadian province / Australian state ONLY with matching national postcode or country context (never bare state alone)
  if (!country) {
    const caContext = hasStrongCountryHint('CA', options);
    const auContext = hasStrongCountryHint('AU', options);
    const hasAuDigit4 = pre.hasDigit4 || pre.hasLeadingZeroDigit4;
    for (const seg of rawSegments.slice(-2)) {
      const lower = seg.toLowerCase().replace(/\.+$/u, '');
      if (caContext && (CA_PROVINCE_FULL_NAMES.has(lower) || H.CA_PROVINCES.has(lower))) {
        country = 'CA';
        break;
      }
      if (
        /\b(?:NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\s+\d{4}\b/u.test(seg) ||
        (H.AU_STATE_NAMES.has(lower) && (hasAuDigit4 || auContext))
      ) {
        country = 'AU';
        break;
      }
    }
  }

  // Dutch postcode with deterministic Dutch evidence (or unambiguous non-directional start-of-segment)
  if (
    rawNlMatch &&
    (country === 'NL' ||
      H.hasDutchEvidence(rawNorm, options, rawNlMatch) ||
      H.isNonDirectionalNlPostcodeSegment(rawSegments, rawNlMatch))
  ) {
    pre.nl = `${rawNlMatch[1]!} ${rawNlMatch[2]!.toUpperCase()}`;
    country ??= 'NL';
  }

  // Ireland Dublin / Co. <County> (including dash-separated Irish addresses like "Town - Co Cork")
  if (!country) {
    const ieParts = rawSegments
      .flatMap((s) => (s.includes(' - ') ? s.split(/\s+-\s+/u) : [s]))
      .map((s) => s.replace(/^-\s+/u, '').trim())
      .filter(Boolean);
    const ieContext =
      options.phoneCountryHint === 'IE' || options.catalogSingleCountry === 'IE' || options.pageTldCountryHint === 'IE';
    const lastIePart = ieParts[ieParts.length - 1] ?? '';
    if (
      /\bDublin\s+\d{1,2}W?\b/iu.test(rawNorm) ||
      ieParts.some((s) => H.isIeCountyToken(s, false)) ||
      (ieContext && ieParts.length >= 2 && H.isIeCountyToken(lastIePart, true))
    ) {
      country = 'IE';
    }
  }

  // Turkish province evidence
  if (!country) {
    const tail = rawSegments[rawSegments.length - 1] ?? '';
    const tailClean = tail.replace(/\b\d{5}\b/gu, '').trim();
    const slashProv = /[/\-–—]\s*([\p{L}]{3,20})\s*$/u.exec(tail);
    const spaceProv = H.TR_STREET_MARKER_RE.test(rawNorm) ? /\s+([\p{L}]{3,20})\s*$/u.exec(tailClean) : null;
    if (
      (slashProv && H.lookupTurkishProvince(slashProv[1])) ||
      H.lookupTurkishProvince(tailClean) ||
      (spaceProv && H.lookupTurkishProvince(spaceProv[1])) ||
      (H.TR_STREET_MARKER_RE.test(rawNorm) && (options.phoneCountryHint === 'TR' || H.lookupTurkishProvince(options.fallbackRegion)))
    ) {
      country = 'TR';
    }
  }

  // UK county / dirty UK postcode on UK context
  if (!country && rawSegments.some(H.isUkCounty)) country = 'GB';
  if (!country && rawSegments.length >= 2 && H.UK_DIRTY_POSTCODE_TAIL_RE.test(rawSegments[rawSegments.length - 1]!)) {
    const prev = rawSegments[rawSegments.length - 2]!;
    if (H.isUkCounty(prev) || options.phoneCountryHint === 'GB') country = 'GB';
  }

  // Spanish province corroborated by matching 2-digit postal prefix
  if (!country) {
    const esProvSeg = rawSegments.find((s) => lookupSpanishProvince(s));
    if (esProvSeg) {
      const pref = lookupSpanishProvince(esProvSeg)!;
      if (new RegExp(`\\b${pref}\\d{3}\\b`, 'u').test(rawNorm)) country = 'ES';
    }
  }

  // Brazilian address without CEP on BR context
  if (!country && (options.phoneCountryHint === 'BR' || options.catalogSingleCountry === 'BR' || options.pageTldCountryHint === 'BR')) {
    const lastSeg = rawSegments[rawSegments.length - 1] ?? '';
    if (H.lookupBrState(lastSeg) || /\b(?:rua|av\.?|avenida|alameda|pra[çc]a|rodovia)\b/iu.test(rawNorm)) {
      country = 'BR';
    }
  }

  // Unambiguous language-specific street markers + compatible postcode shape
  if (!country) {
    if (pre.hasDigit5) {
      if (H.DE_STREET_MARKER_RE.test(rawNorm)) country = 'DE';
      else if (H.FR_STREET_MARKER_RE.test(rawNorm)) country = 'FR';
      else if (H.IT_STREET_MARKER_RE.test(rawNorm)) country = 'IT';
      else if (H.ES_STREET_MARKER_RE.test(rawNorm) && options.phoneCountryHint !== 'MX' && options.pageTldCountryHint !== 'MX') country = 'ES';
      else if (H.FI_STREET_MARKER_RE.test(rawNorm)) country = 'FI';
      else if (rawSegments.some((s) => /\b\d{5}\s+[\p{L}\s.'’-]{2,40}\s+\([A-Z]{2}\)$/u.test(s))) country = 'IT';
    } else if (pre.spaced5 && H.SE_STREET_MARKER_RE.test(rawNorm)) {
      country = 'SE';
    } else if (pre.pl && (H.PL_STREET_MARKER_RE.test(rawNorm) || rawSegments.some((s) => /^(?:PL-)?\d{2}-\d{3}\s+\p{Lu}/u.test(s)))) {
      country = 'PL';
    }
  }

  // Context hints guarded by postcode-shape compatibility and unambiguous European city checks
  if (
    !country &&
    options.phoneCountryHint &&
    isCountryCompatibleWithShape(options.phoneCountryHint, pre) &&
    !H.hasConflictingEuropeanCity(rawSegments, options.phoneCountryHint)
  ) {
    country = options.phoneCountryHint;
  }
  if (
    !country &&
    options.catalogSingleCountry &&
    isCountryCompatibleWithShape(options.catalogSingleCountry, pre) &&
    !H.hasConflictingEuropeanCity(rawSegments, options.catalogSingleCountry)
  ) {
    country = options.catalogSingleCountry;
  }
  if (!country && options.companyName) {
    if (pre.hasDigit5) {
      if (/\b(?:gmbh|mbh|ohg|ug|e\.?\s?k\.?|gmbh\s*&\s*co\.?\s*kg)\b/iu.test(options.companyName)) country = 'DE';
      else if (/\b(?:sarl|sas|sasu|eurl|s\.a\.s\.?|s\.a\.r\.l\.?)\b/iu.test(options.companyName)) country = 'FR';
      else if (/\b(?:s\.?r\.?l\.?|s\.?p\.?a\.?|s\.?n\.?c\.?)\b/iu.test(options.companyName)) country = 'IT';
      else if (/\b(?:s\.?l\.?u?\.?)\b/iu.test(options.companyName)) country = 'ES';
    } else if ((pre.hasDigit4 || pre.hasLeadingZeroDigit4) && /\bpty\.?\s*ltd\.?\b/iu.test(options.companyName)) {
      country = 'AU';
    }
  }
  const hasAnyNumericPc =
    pre.hasDigit6 || pre.hasDigit5 || pre.hasDigit4 || pre.hasLeadingZeroDigit4 || Boolean(pre.spaced5 || pre.pl || pre.pt);
  if (
    !country &&
    options.pageTldCountryHint &&
    hasAnyNumericPc &&
    isCountryCompatibleWithShape(options.pageTldCountryHint, pre) &&
    !H.hasConflictingEuropeanCity(rawSegments, options.pageTldCountryHint)
  ) {
    country = options.pageTldCountryHint;
  }
  if (!country && options.pageLangHint && hasAnyNumericPc) {
    const langLower = options.pageLangHint.toLowerCase();
    let langCountry: string | undefined;
    if (langLower === 'de-at') langCountry = 'AT';
    else if (langLower === 'de-ch' || langLower === 'fr-ch' || langLower === 'it-ch') langCountry = 'CH';
    else if (langLower === 'nl-be' || langLower === 'fr-be') langCountry = 'BE';
    else if (langLower.startsWith('de')) langCountry = pre.hasDigit5 ? 'DE' : undefined;
    else if (langLower.startsWith('fr')) langCountry = pre.hasDigit5 ? 'FR' : undefined;
    else if (langLower.startsWith('it')) langCountry = pre.hasDigit5 ? 'IT' : undefined;
    else if (langLower.startsWith('tr')) langCountry = pre.hasDigit5 ? 'TR' : undefined;
    else if (langLower.startsWith('pl')) langCountry = pre.pl ? 'PL' : undefined;
    else if (langLower === 'pt-pt') langCountry = pre.pt ? 'PT' : undefined;
    else if (langLower.startsWith('sv')) langCountry = pre.spaced5 || pre.hasDigit5 ? 'SE' : undefined;
    else if (langLower.startsWith('fi')) langCountry = pre.hasDigit5 ? 'FI' : undefined;
    else if (langLower.startsWith('da')) langCountry = pre.hasDigit4 ? 'DK' : undefined;
    else if (langLower.startsWith('nb') || langLower.startsWith('nn') || langLower === 'no') {
      langCountry = (pre.hasDigit4 || pre.hasLeadingZeroDigit4) ? 'NO' : undefined;
    }
    else if (langLower.startsWith('cs')) langCountry = pre.spaced5 ? 'CZ' : undefined;
    else if (langLower.startsWith('sk')) langCountry = pre.spaced5 ? 'SK' : undefined;
    else if (langLower.startsWith('hu')) langCountry = pre.hasDigit4 ? 'HU' : undefined;
    else if (langLower.startsWith('sl')) langCountry = pre.hasDigit4 ? 'SI' : undefined;
    if (langCountry && isCountryCompatibleWithShape(langCountry, pre) && !H.hasConflictingEuropeanCity(rawSegments, langCountry)) {
      country = langCountry;
    }
  }

  // Re-evaluate NL postcode if country became NL via hint
  if (country === 'NL' && !pre.nl && rawNlMatch) {
    pre.nl = `${rawNlMatch[1]!} ${rawNlMatch[2]!.toUpperCase()}`;
  }

  const lpPostcodes = components.filter((c) => c.label === 'postcode').map((c) => c.value.trim());
  const lpCities = components.filter((c) => c.label === 'city').map((c) => c.value.trim());
  const lpCityDistricts = components.filter((c) => c.label === 'city_district').map((c) => c.value.trim());
  const lpSuburbs = components.filter((c) => c.label === 'suburb').map((c) => c.value.trim());
  const lpStateDistricts = components.filter((c) => c.label === 'state_district').map((c) => c.value.trim());
  const lpStates = components.filter((c) => c.label === 'state').map((c) => c.value.trim());

  // === Step 3: Country-Specific Turkish Hybrid (Libpostal + TR_PROVINCES) ===
  if (country === 'TR') {
    const lpProv = lpStates.map((s) => H.lookupTurkishProvince(s)).find(Boolean);
    const lastLpCity = lpCities.length > 0 ? lpCities[lpCities.length - 1]! : undefined;
    const lpCityClean = lastLpCity && !lastLpCity.includes('/') && !/\d/u.test(lastLpCity) ? lastLpCity : undefined;
    const lastSegNoCountry = (rawSegments[rawSegments.length - 1] ?? '')
      .replace(/(?:^|\s*[/\-–—]\s*)(?:t[üu]rkiye|turkey)\s*$/iu, '')
      .trim();
    const lastIsStandaloneProv = Boolean(lpProv && H.lookupTurkishProvince(lastSegNoCountry)?.name === lpProv.name);
    if (lpProv && lpCityClean && lastIsStandaloneProv && foldLatin(lpCityClean) !== foldLatin(lpProv.name)) {
      const lastLpPc = lpPostcodes.at(-1);
      const pc = lastLpPc && new RegExp(`^${lpProv.plate}\\d{3}$`, 'u').test(lastLpPc) && appearsInRaw(compactDigitsOrAlnum(rawNorm), lastLpPc)
        ? lastLpPc
        : H.extractTurkishPostcode(rawNorm, lpProv.plate).postalCode;
      const cityOrig = extractOriginalCaseMatch(rawNorm, lpCityClean);
      const work = [...rawSegments];
      while (work.length > 0) {
        let seg = work[work.length - 1]!.replace(/(?:^|\s*[/\-–—]\s*)(?:t[üu]rkiye|turkey)\s*$/iu, '').trim();
        if (!seg) { work.pop(); continue; }
        if (H.lookupTurkishProvince(seg)?.name === lpProv.name) { work.pop(); continue; }
        if (pc) {
          const stripped = stripPostcodeSegment(seg, pc);
          if (stripped) seg = [stripped.before, stripped.after].filter(Boolean).join(' ').trim();
        }
        if (cityOrig && foldLatin(seg) === foldLatin(cityOrig)) { work.pop(); break; }
        if (cityOrig) {
          const withoutCity = stripTrailingTokenLinear(seg, cityOrig);
          if (withoutCity !== undefined) {
            if (withoutCity) work[work.length - 1] = withoutCity;
            else work.pop();
            break;
          }
        }
        work[work.length - 1] = seg;
        break;
      }
      const { street, streetNumber } = H.splitStreetAndNumber(work.join(', '), 'TR', options.companyName, getCompanyNorm);
      return H.finalizeAddress(
        raw,
        { street, streetNumber, postalCode: pc, city: cityOrig, region: lpProv.name, country: 'TR' },
        options.companyName,
        getCompanyNorm,
      );
    }

    const strippedTrRaw = rawNorm.replace(/\s*[/\-–—]\s*(?:t[üu]rkiye|turkey)\s*$/iu, '').trim();
    const trParsed = parseDirectoryCardAddress(strippedTrRaw, {
      ...options,
      explicitCountry: 'TR',
    });
    if (trParsed) {
      const prov = H.lookupTurkishProvince(trParsed.region);
      const pc = trParsed.postalCode ?? H.extractTurkishPostcode(strippedTrRaw, prov?.plate).postalCode;
      const { street, streetNumber } = trParsed.street
        ? H.splitStreetAndNumber(trParsed.street, 'TR', options.companyName, getCompanyNorm)
        : {};
      return H.finalizeAddress(
        raw,
        {
          street,
          streetNumber: streetNumber ?? trParsed.streetNumber,
          postalCode: pc,
          city: trParsed.city,
          region: trParsed.region,
          country: 'TR',
        },
        options.companyName,
        getCompanyNorm,
      );
    }
  }

  // === Step 4: Strict Validated Postcode Extraction ===
  const postalCode = validatePostcodeForCountry(
    country,
    rawNorm,
    lpPostcodes,
    pre,
    usStateZip,
    options.fallbackPostalCode,
  );

  // === Step 5: Country-Aware Span-Preserving City, Region & Street Extraction ===
  let city: string | undefined;
  let region: string | undefined;
  let work = [...rawSegments];

  const stripTrailingCountryAndConstituent = () => {
    while (work.length > 0) {
      const tail = work[work.length - 1]!;
      if (H.UK_CONSTITUENT.test(tail)) {
        work.pop();
        continue;
      }
      const code = H.explicitCountryCode(tail);
      if (
        code &&
        code === country &&
        !/\d/u.test(tail) &&
        !(tail.length === 2 && country === 'US' && H.US_STATES.has(tail.toUpperCase())) &&
        !(tail.length === 2 && country === 'BR' && H.BR_STATES.has(tail.toUpperCase()))
      ) {
        work.pop();
        continue;
      }
      if (country) {
        const withoutDash = splitTrailingDashCountry(tail, country);
        if (withoutDash !== undefined) {
          if (withoutDash) work[work.length - 1] = withoutDash;
          else work.pop();
          continue;
        }
        // Strip trailing country word at end of unpunctuated single-line segment (e.g. "... 10969 Berlin Germany")
        const lpCo = components.find((c) => c.label === 'country' && H.explicitCountryCode(c.value) === country)?.value;
        if (lpCo && lpCo.length > 2) {
          const withoutWord = stripTrailingTokenLinear(tail, lpCo);
          if (withoutWord !== undefined && withoutWord !== tail) {
            if (withoutWord) work[work.length - 1] = withoutWord;
            else work.pop();
            continue;
          }
        }
      }
      break;
    }
  };

  stripTrailingCountryAndConstituent();

  if (country === 'GB') {
    if (postalCode) {
      work = work.flatMap((seg) => {
        if (seg.toUpperCase().replace(/\s+/gu, ' ') === postalCode) return [];
        const split = stripPostcodeSegment(seg, postalCode, true);
        if (!split) return [seg];
        const joined = [split.before, split.after].filter(Boolean).join(', ')
          .replace(/\b(?:U\.?K\.?|United\s+Kingdom)\.?$/iu, '')
          .replace(/^[,\s.]+|[,\s.]+$/gu, '')
          .trim();
        return joined ? [joined] : [];
      });
    } else if (work.length > 0 && H.UK_DIRTY_POSTCODE_TAIL_RE.test(work[work.length - 1]!)) {
      work.pop();
    }
    stripTrailingCountryAndConstituent();

    if (work.length > 0) {
      const last = work[work.length - 1]!;
      if (
        H.isUkCounty(last) ||
        (last.toLowerCase() === 'durham' && work.length >= 2 && H.isLikelyUkPostTown(work[work.length - 2]!, options.companyName, getCompanyNorm))
      ) {
        region = work.pop()!.replace(/\.$/u, '');
      }
    }
    if (!region) {
      const sdCounty = lpStateDistricts.find((s) => H.isUkCounty(s));
      if (sdCounty) {
        region = extractOriginalCaseMatch(rawNorm, sdCounty);
        if (region && work.length === 1) {
          const stripped = stripTrailingTokenLinear(work[0]!, region);
          if (stripped !== undefined) work = stripped ? [stripped] : [];
        }
      }
    }

    if (work.length >= 2 && H.isLikelyUkPostTown(work[work.length - 1]!, options.companyName, getCompanyNorm)) {
      city = work.pop()!.replace(/^(?:Nr\.?|Near)\s+/iu, '').trim();
      while (work.length > 0 && work[work.length - 1]!.toLowerCase() === city.toLowerCase()) work.pop();
      if (work.length >= 2 && H.isUkCounty(work[work.length - 1]!)) {
        region ??= work.pop();
      }
    } else if (work.length === 1) {
      const lpTown =
        lpStateDistricts.find((s) => !H.isUkCounty(s) && H.isLikelyUkPostTown(s, options.companyName, getCompanyNorm)) ??
        [...lpCities].reverse().find((s) => !H.isUkCounty(s) && H.isLikelyUkPostTown(s, options.companyName, getCompanyNorm));
      if (lpTown && lpTown.length <= MAX_DYNAMIC_TOKEN_LEN) {
        const townRe = new RegExp(`(?:^|[\\s.]+)(${escapeRegex(lpTown).replace(/\s+/gu, '\\s+')})(?:[\\s.]*)$`, 'iu');
        const m = townRe.exec(work[0]!);
        if (m) {
          city = m[1]!.trim();
          const before = work[0]!.slice(0, m.index).replace(/[.\s]+$/u, '').trim();
          work = before ? [before] : [];
        } else if (H.isLikelyUkPostTown(work[0]!, options.companyName, getCompanyNorm)) {
          city = work.pop();
        }
      } else if (H.isLikelyUkPostTown(work[0]!, options.companyName, getCompanyNorm)) {
        city = work.pop();
      }
    }
  } else if (country === 'IE') {
    // Expand dash-separated Irish address segments ("Street - Town - Co Cork - Eircode")
    work = work
      .flatMap((s) => (s.includes(' - ') ? s.split(/\s+-\s+/u) : [s]))
      .map((s) => s.replace(/^-\s+/u, '').trim())
      .filter(Boolean);
    if (postalCode) {
      work = work.flatMap((seg) => {
        const split = stripPostcodeSegment(seg, postalCode, true);
        if (!split) return [seg];
        const joined = [split.before, split.after].filter(Boolean).join(' ').replace(/\bIreland\b/iu, '').trim();
        return joined ? [joined] : [];
      });
    }
    stripTrailingCountryAndConstituent();
    if (work.length >= 2 && H.isIeCountyToken(work[work.length - 1]!, true)) {
      const last = work[work.length - 1]!;
      const prev = work[work.length - 2]!;
      const prevLooksLikeTown =
        !/\d/u.test(prev) &&
        !H.UK_STREET_OR_ESTATE_RE.test(prev) &&
        !/\b(?:abbey|quay|cross|hill|park|road|street|lane|way)\b/iu.test(prev);
      if (!H.DUBLIN_DISTRICT_RE.test(last) && (/^Co\.?\s+/iu.test(last) || (work.length >= 3 && prevLooksLikeTown))) {
        region = work.pop();
      }
    }
    if (work.length > 0 && H.DUBLIN_DISTRICT_RE.test(work[work.length - 1]!)) {
      city = 'Dublin';
      work.pop();
    } else if (work.length > 0 && !H.UK_STREET_OR_ESTATE_RE.test(work[work.length - 1]!) && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    } else if (lpCityDistricts.some((d) => H.DUBLIN_DISTRICT_RE.test(d))) {
      city = 'Dublin';
      work = work.map((s) => s.replace(/\bDublin\s+\d{1,2}W?\b/iu, '').trim()).filter(Boolean);
    } else if (lpCities.length > 0) {
      const cand = lpCities[lpCities.length - 1]!;
      if (!H.UK_STREET_OR_ESTATE_RE.test(cand)) {
        city = extractOriginalCaseMatch(rawNorm, cand);
        if (city && work.length > 0) {
          const stripped = stripTrailingTokenLinear(work[work.length - 1]!, city);
          if (stripped !== undefined) {
            if (stripped) work[work.length - 1] = stripped;
            else work.pop();
          }
        }
      }
    }
  } else if (country === 'DE') {
    for (let i = work.length - 1; i >= 0; i -= 1) {
      if (H.STANDALONE_GERMAN_OT_SEGMENT_RE.test(work[i]!) && work.length > 1) work.splice(i, 1);
    }
    if (postalCode) {
      for (let i = work.length - 1; i >= 0; i -= 1) {
        const split = stripPostcodeSegment(work[i]!, postalCode, false);
        if (split) {
          if (split.after) city = H.stripGermanOrtsteilFromCity(split.after, 'DE');
          if (split.before) work[i] = split.before;
          else work.splice(i, 1);
          break;
        }
      }
    }
    if (!city && (lpCities.length > 0 || lpCityDistricts.length > 0)) {
      const lpC = lpCities.at(-1) ?? lpCityDistricts.at(-1)!;
      const matchedDeCity = extractOriginalCaseMatch(rawNorm, lpC);
      city = matchedDeCity ? H.stripGermanOrtsteilFromCity(matchedDeCity, 'DE') : undefined;
      if (work.length > 0 && city) {
        if (foldLatin(work[work.length - 1]!) === foldLatin(city)) {
          work.pop();
        } else {
          const stripped = stripTrailingTokenLinear(work[work.length - 1]!, city);
          if (stripped !== undefined) {
            if (stripped) work[work.length - 1] = stripped;
            else work.pop();
          }
        }
      }
    }
  } else if (country === 'FR') {
    if (postalCode) {
      const spacedPc = `${postalCode.slice(0, 2)} ${postalCode.slice(2)}`;
      for (let i = work.length - 1; i >= 0; i -= 1) {
        const split = stripPostcodeSegment(work[i]!, postalCode, false) ?? stripPostcodeSegment(work[i]!, spacedPc, true);
        if (split) {
          const afterPc = split.after.replace(/\s+cedex(?:\s+\d+)?$/iu, '').trim();
          if (afterPc) city = afterPc;
          if (split.before) work[i] = split.before;
          else work.splice(i, 1);
          break;
        }
      }
    }
    if (!city && lpCities.length > 0) {
      const matchedFrCity = extractOriginalCaseMatch(rawNorm, lpCities[lpCities.length - 1]!);
      const c = matchedFrCity?.replace(/\s+cedex(?:\s+\d+)?$/iu, '').trim();
      city = c || undefined;
      if (work.length > 0 && city) {
        const stripped = stripTrailingTokenLinear(work[work.length - 1]!, city);
        if (stripped !== undefined) {
          if (stripped) work[work.length - 1] = stripped;
          else work.pop();
        }
      }
    }
  } else if (country === 'NL') {
    if (postalCode) {
      for (let i = work.length - 1; i >= 0; i -= 1) {
        const split = stripPostcodeSegment(work[i]!, postalCode, true);
        if (split) {
          if (split.after && !city) city = split.after;
          if (split.before) work[i] = split.before;
          else work.splice(i, 1);
          break;
        }
      }
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    } else if (!city && lpCities.length > 0) {
      city = extractOriginalCaseMatch(rawNorm, lpCities[lpCities.length - 1]!);
      if (city && work.length > 0) {
        const stripped = stripTrailingTokenLinear(work[work.length - 1]!, city);
        if (stripped !== undefined) {
          if (stripped) work[work.length - 1] = stripped;
          else work.pop();
        }
      }
    }
    if (city) {
      const splitProv = splitDutchCityProvinceAbbr(city);
      if (splitProv) {
        city = splitProv.city;
        region = splitProv.region;
      }
    }
  } else if (country === 'US') {
    const lpCity = lpCities.at(-1);
    const lpState = lpStates.at(-1);
    if (usStateZip) {
      region = usStateZip.state;
    } else if (lpState && (H.US_STATES.has(lpState.toUpperCase()) || H.US_STATE_NAMES.has(lpState.toLowerCase()))) {
      region = H.US_STATE_NAMES.get(lpState.toLowerCase()) ?? lpState.toUpperCase();
    }
    if (lpCity) city = extractOriginalCaseMatch(rawNorm, lpCity);

    let cityStripped = false;
    for (let i = work.length - 1; i >= 0; i -= 1) {
      let seg = work[i]!.replace(/\bUSA\b/giu, '').trim();
      if (postalCode) {
        const gluedRe = region ? new RegExp(`\\b${escapeRegex(region)}\\s*${escapeRegex(postalCode)}\\b`, 'iu') : null;
        if (gluedRe && gluedRe.test(seg)) {
          seg = seg.replace(gluedRe, '').trim();
        } else {
          const split = stripPostcodeSegment(seg, postalCode, false);
          if (split) seg = [split.before, split.after].filter(Boolean).join(' ').trim();
        }
      }
      if (region) {
        const withoutReg = stripTrailingTokenLinear(seg, region);
        if (withoutReg !== undefined) {
          seg = withoutReg;
        } else {
          const fullRegName = [...H.US_STATE_NAMES.entries()].find(([, abbr]) => abbr === region)?.[0];
          if (fullRegName) {
            const withoutFull = stripTrailingTokenLinear(seg, fullRegName);
            if (withoutFull !== undefined) seg = withoutFull;
          }
        }
      }
      if (seg && city && !/\d/u.test(seg) && foldLatin(seg).endsWith(foldLatin(city)) && seg.length <= city.length + 12) {
        city = seg;
        work.splice(i, 1);
        cityStripped = true;
        break;
      }
      if (city && !cityStripped) {
        const withoutCity = stripTrailingTokenLinear(seg, city);
        if (withoutCity !== undefined) {
          if (withoutCity) work[i] = withoutCity;
          else work.splice(i, 1);
          cityStripped = true;
          break;
        }
      }
      if (seg) work[i] = seg;
      else work.splice(i, 1);
    }
    if (city && !cityStripped && work.length > 0) {
      const lastSeg = work[work.length - 1]!;
      if (!/\d/u.test(lastSeg) && foldLatin(lastSeg).endsWith(foldLatin(city)) && lastSeg.length <= city.length + 12) {
        city = lastSeg;
        work.pop();
      } else {
        const withoutCity = stripTrailingTokenLinear(lastSeg, city);
        if (withoutCity !== undefined) {
          if (withoutCity) work[work.length - 1] = withoutCity;
          else work.pop();
        }
      }
    }
  } else if (country === 'CA') {
    const lpCity = lpCities.at(-1);
    const lpState = lpStates.at(-1);
    if (lpState) {
      const mapped = H.CA_PROVINCES.get(lpState.toLowerCase().replace(/\.$/u, ''));
      if (mapped) region = mapped;
    }
    if (lpCity) city = extractOriginalCaseMatch(rawNorm, lpCity);

    let cityStripped = false;
    for (let i = work.length - 1; i >= 0; i -= 1) {
      let seg = work[i]!;
      if (postalCode) {
        const split = stripPostcodeSegment(seg, postalCode, true);
        if (split) seg = [split.before, split.after].filter(Boolean).join(' ').trim();
      }
      if (region) {
        const withoutReg = stripTrailingTokenLinear(seg, region);
        if (withoutReg !== undefined) {
          seg = withoutReg;
        } else {
          const fullName = lpState ? extractOriginalCaseMatch(seg, lpState) : undefined;
          if (fullName) {
            const withoutFull = stripTrailingTokenLinear(seg, fullName);
            if (withoutFull !== undefined) seg = withoutFull;
          }
        }
      } else {
        const mapped = H.CA_PROVINCES.get(seg.toLowerCase().replace(/\.$/u, ''));
        if (mapped) {
          region = mapped;
          seg = '';
        }
      }
      if (city && !cityStripped) {
        const withoutCity = stripTrailingTokenLinear(seg, city);
        if (withoutCity !== undefined) {
          seg = withoutCity;
          cityStripped = true;
        }
      }
      if (seg) work[i] = seg;
      else work.splice(i, 1);
    }
    if (city && !cityStripped && work.length > 0) {
      const withoutCity = stripTrailingTokenLinear(work[work.length - 1]!, city);
      if (withoutCity !== undefined) {
        if (withoutCity) work[work.length - 1] = withoutCity;
        else work.pop();
      }
    } else if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    }
  } else if (country === 'AU') {
    const lpState = lpStates.at(-1);
    if (lpState) {
      const up = lpState.toUpperCase();
      if (H.AU_STATES.has(up)) region = up;
      else region = H.AU_STATE_NAMES.get(lpState.toLowerCase());
    }
    const lpCity = lpCities.at(-1) ?? lpSuburbs.at(-1);
    if (lpCity) city = extractOriginalCaseMatch(rawNorm, lpCity);

    let cityStripped = false;
    for (let i = work.length - 1; i >= 0; i -= 1) {
      let seg = work[i]!;
      if (postalCode) {
        const split = stripPostcodeSegment(seg, postalCode, false);
        if (split) seg = [split.before, split.after].filter(Boolean).join(' ').trim();
      }
      if (!region) {
        const auToken = /\b(NSW|VIC|QLD|WA|SA|TAS|ACT|NT)\s*$/u.exec(seg);
        if (auToken) region = auToken[1]!;
      }
      if (region) {
        const withoutReg = stripTrailingTokenLinear(seg, region);
        if (withoutReg !== undefined) seg = withoutReg;
      }
      if (city && !cityStripped) {
        const withoutCity = stripTrailingTokenLinear(seg, city);
        if (withoutCity !== undefined) {
          seg = withoutCity;
          cityStripped = true;
        }
      }
      if (seg) work[i] = seg;
      else work.splice(i, 1);
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    }
  } else if (country === 'ES') {
    while (work.length > 0) {
      const last = work[work.length - 1]!;
      if (postalCode && last === postalCode) { work.pop(); continue; }
      if (!region && lookupSpanishProvince(last)) { region = last; work.pop(); continue; }
      break;
    }
    // Check inline postcode + city in remaining tail segment (e.g. "28001 Madrid" or "Calle Mayor 10 28013 Madrid")
    if (postalCode && work.length > 0) {
      const split = stripPostcodeSegment(work[work.length - 1]!, postalCode, false);
      if (split && split.after) {
        let afterCity = split.after;
        if (region) {
          const withoutReg = stripTrailingTokenLinear(afterCity, region);
          if (withoutReg !== undefined && withoutReg) afterCity = withoutReg;
        }
        if (!lookupSpanishProvince(afterCity) || work.length === 1) {
          city = afterCity;
          if (split.before) work[work.length - 1] = split.before;
          else work.pop();
        }
      }
    }
    if (!city && work.length >= 2 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    } else if (!city && lpCities.length > 0) {
      const cand = lpCities.find((c) => !lookupSpanishProvince(c)) ?? lpCities[lpCities.length - 1]!;
      city = extractOriginalCaseMatch(rawNorm, cand);
      if (city && work.length > 0 && foldLatin(work[work.length - 1]!) === foldLatin(city)) work.pop();
    }
    if (work.length > 0 && postalCode) {
      const last = work[work.length - 1]!;
      const dupWholeSegRe = city
        ? new RegExp(`^${escapeRegex(postalCode)}\\s*(?:[-–—]\\s*)?(?:\\(\\s*${escapeRegex(city)}\\s*\\)|${escapeRegex(city)})?$`, 'iu')
        : new RegExp(`^${escapeRegex(postalCode)}$`, 'iu');
      if (dupWholeSegRe.test(last)) {
        work.pop();
      } else {
        let s = last;
        if (city && city.length <= MAX_DYNAMIC_TOKEN_LEN) {
          s = s.replace(new RegExp(`\\s*\\(\\s*${escapeRegex(city)}\\s*\\)\\s*$`, 'iu'), '').trim();
        }
        const split = stripPostcodeSegment(s, postalCode, false);
        if (split) {
          s = split.after ? `${split.before}, ${split.after}` : split.before;
        }
        if (s) work[work.length - 1] = s;
        else work.pop();
      }
    }
  } else if (country === 'BR') {
    const lpState = lpStates.at(-1);
    if (lpState) region = H.lookupBrState(lpState);
    const lpCity = lpCities.at(-1);
    if (lpCity) city = extractOriginalCaseMatch(rawNorm, lpCity);

    let cityStripped = false;
    for (let i = work.length - 1; i >= 0; i -= 1) {
      let seg = work[i]!.replace(BR_CEP_LABEL_RE, '').trim();
      if (postalCode) {
        const split = stripPostcodeSegment(seg, postalCode, true);
        if (split) seg = [split.before, split.after].filter(Boolean).join(' ').trim();
        // Also strip dot-formatted CEP like 01.310-100
        const dotCep = `${postalCode.slice(0, 2)}.${postalCode.slice(2)}`;
        const splitDot = stripPostcodeSegment(seg, dotCep, true);
        if (splitDot) seg = [splitDot.before, splitDot.after].filter(Boolean).join(' ').trim();
      }
      if (!region) {
        const brTail = /(?:^|[\s\-–—/])([A-Z]{2})\.?$/u.exec(seg);
        if (brTail && H.BR_STATES.has(brTail[1]!)) region = brTail[1]!;
        else {
          const fullState = H.lookupBrState(seg);
          if (fullState) region = fullState;
        }
      }
      if (region) {
        const withoutReg = stripTrailingTokenLinear(seg, region);
        if (withoutReg !== undefined) seg = withoutReg;
      }
      if (city && !cityStripped) {
        const withoutCity = stripTrailingTokenLinear(seg, city);
        if (withoutCity !== undefined) {
          seg = withoutCity;
          cityStripped = true;
        }
      }
      if (seg) work[i] = seg;
      else work.splice(i, 1);
    }
    if (!city && work.length > 0 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    }
  } else {
    // Generic international (IT, CH, AT, BE, PL, PT, SE, NO, DK, FI, CZ, SK, HU, SI, MX, JP, KR, IN, SG, TW, ZA, ...)
    if (country === 'SG') {
      city = 'Singapore';
    } else {
      for (let i = lpCities.length - 1; i >= 0 && !city; i -= 1) {
        city = extractOriginalCaseMatch(rawNorm, lpCities[i]!);
      }
      for (let i = lpCityDistricts.length - 1; i >= 0 && !city; i -= 1) {
        city = extractOriginalCaseMatch(rawNorm, lpCityDistricts[i]!);
      }
    }
    const lpReg = lpStateDistricts.at(-1) ?? lpStates.at(-1);
    if (lpReg && lpReg.length <= MAX_DYNAMIC_TOKEN_LEN) {
      region = extractOriginalCaseMatch(rawNorm, lpReg);
    }

    let cityStripped = false;
    for (let i = work.length - 1; i >= 0; i -= 1) {
      let seg = work[i]!.replace(PLZ_LABEL_RE, '').trim();
      if (postalCode) {
        const split = stripPostcodeSegment(seg, postalCode, true);
        if (split) {
          if (!city && split.after && !/\d/u.test(split.after)) {
            city = split.after;
            cityStripped = true;
            seg = split.before;
          } else {
            seg = [split.before, split.after].filter(Boolean).join(' ').trim();
          }
        }
      }
      if (region) {
        const parenRe = new RegExp(`(?:^|[\\s,]+)\\(\\s*${escapeRegex(region)}\\s*\\)\\s*$`, 'iu');
        if (parenRe.test(seg)) {
          seg = seg.replace(parenRe, '').trim();
        } else {
          const withoutReg = stripTrailingTokenLinear(seg, region);
          if (withoutReg !== undefined) seg = withoutReg;
        }
      }
      if (city && !cityStripped) {
        const withoutCity = stripTrailingTokenLinear(seg, city);
        if (withoutCity !== undefined) {
          seg = withoutCity;
          cityStripped = true;
        }
      }
      if (seg) work[i] = seg;
      else work.splice(i, 1);
    }
    if (!city && work.length >= 2 && !/\d/u.test(work[work.length - 1]!)) {
      city = work.pop();
    }
  }

  // When a malformed postcode was rejected by strict validation (postalCode === undefined), strip ONLY clearly
  // postcode-shaped tokens (never 1-4 digit house numbers like "Avenida Brasil 1500") so rejected postcodes
  // do not pollute `street`, `streetNumber`, or `region`.
  if (!postalCode && lpPostcodes.length > 0 && work.length > 0) {
    for (const badPc of lpPostcodes) {
      const badTrim = badPc.trim();
      if (badTrim.length < 3 || badTrim.length > MAX_DYNAMIC_TOKEN_LEN) continue;
      const isPostcodeShaped =
        /\d{5,}/u.test(badTrim) ||
        /^0\d{3}$/u.test(badTrim) ||
        /^\d{1,5}-\d{2,4}$/u.test(badTrim) ||
        /(?:[A-Z]\d|\d[A-Z])/iu.test(badTrim);
      for (let i = work.length - 1; i >= 0; i -= 1) {
        const seg = work[i]!;
        const isStandaloneSeg = seg.trim().toLowerCase() === badTrim.toLowerCase();
        if (!isPostcodeShaped && !isStandaloneSeg) continue;
        const split = stripPostcodeSegment(seg, badTrim, true);
        if (split) {
          const joined = [split.before, split.after].filter(Boolean).join(' ').trim();
          if (!joined || (city && foldLatin(joined) === foldLatin(city))) {
            work.splice(i, 1);
          } else {
            work[i] = joined;
          }
          break;
        }
      }
    }
  }

  // Strip standalone malformed postcode residue at tail of `work` when an earlier street segment exists
  // (e.g. libpostal labeled "1-234" or "123456" as `house_number` instead of `postcode`).
  if (!postalCode) {
    while (
      work.length >= 2 &&
      /\p{L}/u.test(work[0]!) &&
      /^(?:(?:[A-Z]{1,2}-)?\d{5,}|0\d{3}(?:\s?[A-Z]{2})?|\d{1,2}-\d{3}|\d{4}-\d{1,2}|\d{5}-\d{1,2}|[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2}|[A-Z]\d[A-Z]\s?\d[A-Z]\d)$/iu.test(
        work[work.length - 1]!,
      )
    ) {
      work.pop();
    }
  }

  // Fallback to DOM-extracted structured hints if libpostal missed them
  city ??= options.fallbackCity?.trim() || undefined;
  region ??= options.fallbackRegion?.trim() || undefined;

  // Sanitize city & region against punctuation-only values, comma-containing artifacts, or postcode prefixes
  if (city && !isCleanLocationToken(city)) city = undefined;
  if (region && (!isCleanLocationToken(region) || /^\d{4,6}\b/u.test(region))) region = undefined;

  // Guard: never let a bare country name sit in `city` for non-city-state countries
  if (city) {
    const cityCountry = H.explicitCountryCode(city);
    if (cityCountry && !H.CITY_STATE_COUNTRIES.has(cityCountry) && (!country || cityCountry === country)) {
      city = undefined;
    }
  }

  // === Step 6: Unified Street Cleanup & Contract Validation (v3 + Rule 3 + Rule 7) ===
  const streetJoined = work.join(', ').replace(BR_CEP_LABEL_RE, '').replace(PLZ_LABEL_RE, '').trim();
  const { street, streetNumber } = streetJoined
    ? H.splitStreetAndNumber(streetJoined, country, options.companyName, getCompanyNorm)
    : {};

  return H.finalizeAddress(
    raw,
    { street, streetNumber, postalCode, city, region, country },
    options.companyName,
    getCompanyNorm,
  );
}

function rawExplicitlyMentionsCountry(raw: string, countryCode: string): boolean {
  for (const seg of raw.split(/[\n,;|\-–—/]+/u)) {
    const trimmed = seg.trim();
    if (trimmed.length >= 2 && H.explicitCountryCode(trimmed) === countryCode) return true;
  }
  return false;
}

function hasRuleCountryContextConflict(
  ruleAddr: DirectoryAddress,
  options?: ParseDirectoryCardAddressOptions,
): boolean {
  if (!ruleAddr.country) return false;
  const expected = options?.catalogSingleCountry ?? options?.pageTldCountryHint;
  if (!expected || ruleAddr.country === expected) return false;
  if (options?.phoneCountryHint === ruleAddr.country) return false;
  if (rawExplicitlyMentionsCountry(ruleAddr.raw, ruleAddr.country)) return false;
  return true;
}

/**
 * Determine whether PR-2c-1's synchronous rule output is incomplete or low-confidence and
 * should trigger libpostal fallback in `hybrid` mode.
 */
export function isLowConfidenceRuleAddress(
  ruleAddr: DirectoryAddress | undefined,
  rawCandidate: string,
  options?: ParseDirectoryCardAddressOptions,
): boolean {
  const cleanedRaw = rawCandidate.trim();
  if (cleanedRaw.length < 6 || !/\p{L}/u.test(cleanedRaw)) return false;
  // Non-Latin scripts bypass libpostal and stay on the rule parser
  if (NON_LATIN_SCRIPT_RE.test(cleanedRaw)) return false;

  // 1) Rule parser failed completely on a plausible candidate
  if (!ruleAddr) {
    return /\d/u.test(cleanedRaw) || /[\n,;]/u.test(cleanedRaw);
  }

  // 2) Missing country, conflicting inferred country vs page/catalog context, or missing city
  if (!ruleAddr.country) return true;
  if (hasRuleCountryContextConflict(ruleAddr, options)) return true;
  if (!ruleAddr.city) {
    const singleToken = !/[\n,;\s]/u.test(ruleAddr.raw);
    if (!singleToken) return true;
  }

  // 3) Missing street when raw has digits or multi-segment structure (not just "City, Country" / "10115 Berlin")
  if (!ruleAddr.street) {
    const segCount = ruleAddr.raw.split(/[\n,;]+/u).filter((s) => s.trim().length > 0).length;
    let strippedCityPc = ruleAddr.raw;
    if (ruleAddr.postalCode && ruleAddr.postalCode.length <= MAX_DYNAMIC_TOKEN_LEN) {
      strippedCityPc = strippedCityPc.replace(new RegExp(escapeRegex(ruleAddr.postalCode), 'iu'), '');
    }
    if (ruleAddr.city && ruleAddr.city.length <= MAX_DYNAMIC_TOKEN_LEN) {
      strippedCityPc = strippedCityPc.replace(new RegExp(escapeRegex(ruleAddr.city), 'iu'), '');
    }
    strippedCityPc = strippedCityPc.replace(/[,;.\s\-–—]+/gu, '');
    if ((segCount >= 2 && strippedCityPc.length >= 6) || (/\d/u.test(strippedCityPc) && strippedCityPc.length >= 4)) {
      return true;
    }
  }

  // 4) Missing or invalid postalCode for country
  if (!ruleAddr.postalCode && POSTCODE_CANDIDATE_HINT_RE.test(ruleAddr.raw)) {
    return true;
  }
  if (ruleAddr.country && ruleAddr.postalCode && !isValidPostcodeForCountry(ruleAddr.country, ruleAddr.postalCode)) {
    return true;
  }

  // 5) Suspicious city (digits outside "Dublin N", street keyword, trailing country, or "(XX)" province code)
  if (isSuspiciousCity(ruleAddr.city)) {
    return true;
  }

  // 6) Unstripped postcode/CEP/PLZ residue inside street
  if (ruleAddr.street) {
    if (/\b(?:CEP|PLZ)\s*:/iu.test(ruleAddr.street)) return true;
    if (ruleAddr.postalCode && ruleAddr.postalCode.length >= 4 && ruleAddr.street.includes(ruleAddr.postalCode)) {
      return true;
    }
  }

  return false;
}

function countStructuredFields(addr: DirectoryAddress | undefined): number {
  if (!addr) return 0;
  let n = 0;
  if (addr.country) n += 1;
  if (addr.postalCode) n += 1;
  if (addr.city) n += 1;
  if (addr.street) n += 1;
  return n;
}

function isSuspiciousCity(city: string | undefined): boolean {
  if (!city) return false;
  if (/\d/u.test(city) && !H.DUBLIN_DISTRICT_RE.test(city)) return true;
  if (SUSPICIOUS_CITY_STREET_RE.test(city)) return true;
  // Trailing parenthesized 2-letter province abbreviation stuck in city (e.g. "Torino (TO)")
  if (/\([A-Z]{2}\)\s*$/u.test(city)) return true;
  // Trailing country name stuck onto city (e.g. "Paris France", "London United Kingdom", "Toronto ON Canada")
  const words = city.trim().split(/\s+/u);
  if (words.length >= 2) {
    const last1 = words[words.length - 1]!;
    if (last1.length > 2 && H.explicitCountryCode(last1)) return true;
    if (words.length >= 3) {
      const last2 = `${words[words.length - 2]!} ${last1}`;
      if (H.explicitCountryCode(last2)) return true;
    }
  }
  return false;
}

/**
 * Precision-first monotonic merge for `hybrid` mode:
 * Keeps validated high-evidence fields from PR-2c-1 rules and selectively fills/repairs
 * missing or broken fields from libpostal without introducing unvalidated country/postcode values.
 */
export function selectBestHybridAddress(
  ruleAddr: DirectoryAddress | undefined,
  lpAddr: DirectoryAddress | undefined,
  options: ParseDirectoryCardAddressOptions = {},
): DirectoryAddress | undefined {
  if (!lpAddr) return ruleAddr;
  if (!ruleAddr) {
    // Only rescue a rule-rejected address if libpostal + deterministic validation yielded >= 2 structured fields
    return countStructuredFields(lpAddr) >= 2 ? lpAddr : undefined;
  }

  const countryConflict = hasRuleCountryContextConflict(ruleAddr, options);
  let finalCountry = countryConflict && lpAddr.country ? lpAddr.country : (ruleAddr.country ?? lpAddr.country);
  const finalRegion = ruleAddr.region ?? lpAddr.region;

  // Defense-in-depth: never let a 2-letter state/province abbreviation double as `country` without postcode/hint/full-name evidence
  if (
    finalCountry &&
    finalRegion &&
    finalRegion.length === 2 &&
    finalRegion.toUpperCase() === finalCountry &&
    H.AMBIGUOUS_STATE_ABBR_SET.has(finalCountry) &&
    !hasStrongCountryHint(finalCountry, options) &&
    !ruleAddr.postalCode &&
    !lpAddr.postalCode
  ) {
    const hasFullCountryInRaw = ruleAddr.raw
      .split(/[\n,;|\-–—/]+/u)
      .some((seg) => seg.trim().length > 2 && H.explicitCountryCode(seg.trim()) === finalCountry);
    if (!hasFullCountryInRaw) {
      finalCountry = undefined;
    }
  }

  // Keep rule postcode ONLY if it passes strict validation for finalCountry; otherwise prefer validated libpostal postcode (or blank!)
  const rulePostalValid = Boolean(
    ruleAddr.postalCode && (!finalCountry || isValidPostcodeForCountry(finalCountry, ruleAddr.postalCode)),
  );
  const canUseLpPostal = Boolean(lpAddr.postalCode) && (!finalCountry || !lpAddr.country || finalCountry === lpAddr.country);
  const finalPostalCode = rulePostalValid ? ruleAddr.postalCode : (canUseLpPostal ? lpAddr.postalCode : undefined);

  const ruleCityBroken = isSuspiciousCity(ruleAddr.city);
  const lpCityClean = Boolean(lpAddr.city) && !isSuspiciousCity(lpAddr.city);
  const rescuedCity = (!ruleAddr.city || ruleCityBroken) && lpCityClean;
  const finalCity = rescuedCity ? lpAddr.city : ruleAddr.city;

  const droppedBadPostal = Boolean(ruleAddr.postalCode && !rulePostalValid);
  const rescuedPostal = !ruleAddr.postalCode && Boolean(finalPostalCode);
  const ruleStreetDirty =
    Boolean(ruleAddr.street) &&
    (/\b(?:CEP|PLZ)\s*:/iu.test(ruleAddr.street!) ||
      Boolean(finalPostalCode && finalPostalCode.length >= 4 && ruleAddr.street!.includes(finalPostalCode)));

  let finalStreet = ruleAddr.street;
  let finalStreetNumber = ruleAddr.streetNumber;
  if ((!ruleAddr.street || ruleStreetDirty || rescuedCity || rescuedPostal || droppedBadPostal) && lpAddr.street) {
    const lpDropsHouseNumber =
      Boolean(ruleAddr.street) &&
      !ruleStreetDirty &&
      !droppedBadPostal &&
      !/\d/u.test(lpAddr.street) &&
      lpAddr.street.length < ruleAddr.street!.length &&
      [...(ruleAddr.street!.matchAll(/(?<!-)\b[1-9]\d{0,3}\b(?!-)/gu))].some((m) => {
        const num = m[0];
        if (num === finalPostalCode || num === ruleAddr.postalCode) return false;
        return !new RegExp(`\\b${num}\\b`, 'u').test(lpAddr.street!);
      });
    if (!lpDropsHouseNumber && (!ruleAddr.street || ruleStreetDirty || droppedBadPostal || lpAddr.street.length <= ruleAddr.street.length)) {
      finalStreet = lpAddr.street;
      finalStreetNumber = lpAddr.streetNumber ?? ruleAddr.streetNumber;
    }
  }

  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= options.companyName ? normalizeCompanyName(options.companyName) : '');
  const merged = H.finalizeAddress(
    ruleAddr.raw,
    {
      street: finalStreet,
      streetNumber: finalStreetNumber,
      postalCode: finalPostalCode,
      city: finalCity,
      region: finalRegion,
      country: finalCountry,
    },
    options.companyName,
    getCompanyNorm,
  );
  if (!merged) return ruleAddr;
  if (droppedBadPostal) return merged;
  return countStructuredFields(merged) >= countStructuredFields(ruleAddr) ? merged : ruleAddr;
}

export interface RefineDirectoryListingAddressesOptions {
  mode?: DirectoryAddressLibpostalMode;
  parseFn?: LibpostalParseFn;
  signal?: AbortSignal;
  pageBudgetMs?: number;
  deadlineMs?: number;
  concurrency?: number;
}

export interface LibpostalRefinementStats {
  readonly mode: DirectoryAddressLibpostalMode;
  readonly considered: number;
  readonly invoked: number;
  readonly refined: number;
  readonly failedOrTimedOut: number;
  readonly budgetSkipped: number;
}

/**
 * Asynchronously refine directory card addresses in a listing/segment using libpostal.
 * Safely degrades to existing PR-2c-1 rule results on any error, timeout, circuit-open, or budget exhaustion.
 */
export async function refineDirectoryListingAddressesWithLibpostal(
  listing: DirectoryListingEvidence,
  options: RefineDirectoryListingAddressesOptions = {},
): Promise<LibpostalRefinementStats> {
  const mode = options.mode ?? resolveDirectoryAddressLibpostalMode();
  if (mode === 'off' || listing.cards.length === 0) {
    return { mode, considered: 0, invoked: 0, refined: 0, failedOrTimedOut: 0, budgetSkipped: 0 };
  }

  let parseFn = options.parseFn;
  if (!parseFn) {
    const client = getDefaultLibpostalClient();
    if (!client) {
      return { mode, considered: 0, invoked: 0, refined: 0, failedOrTimedOut: 0, budgetSkipped: 0 };
    }
    parseFn = (addr, opts) => client.parse(addr, opts);
  }

  const deadlineMs = options.deadlineMs ?? (Date.now() + (options.pageBudgetMs ?? resolveLibpostalPageBudgetMs()));
  const tasks: Array<{
    cardIndex: number;
    rawCandidate: string;
    parseOptions: ParseDirectoryCardAddressOptions;
    secretariatFingerprints?: ReadonlySet<string>;
  }> = [];

  for (let i = 0; i < listing.cards.length; i += 1) {
    const card = listing.cards[i]!;
    if (card.detailRejection) continue;
    const ctx = getDirectoryCardAddressRefinementContext(card);
    const rawCandidate = ctx?.rawCandidate ?? card.address?.raw;
    if (!rawCandidate) continue;
    const parseOptions: ParseDirectoryCardAddressOptions = ctx?.parseOptions ?? { companyName: card.name };
    if (mode === 'hybrid' && !isLowConfidenceRuleAddress(card.address, rawCandidate, parseOptions)) {
      continue;
    }
    tasks.push({
      cardIndex: i,
      rawCandidate,
      parseOptions,
      secretariatFingerprints: ctx?.secretariatFingerprints,
    });
  }

  if (tasks.length === 0) {
    return { mode, considered: listing.cards.length, invoked: 0, refined: 0, failedOrTimedOut: 0, budgetSkipped: 0 };
  }

  let cursor = 0;
  let invoked = 0;
  let refined = 0;
  let failedOrTimedOut = 0;
  let budgetSkipped = 0;

  const workerCount = Math.min(Math.max(1, options.concurrency ?? LIBPOSTAL_CONCURRENCY), tasks.length);
  const runWorker = async () => {
    while (cursor < tasks.length) {
      const idx = cursor;
      cursor += 1;
      const item = tasks[idx]!;
      if (options.signal?.aborted || Date.now() >= deadlineMs) {
        budgetSkipped += 1;
        continue;
      }
      const query = precleanAddressForLibpostal(item.rawCandidate);
      if (!query) continue;

      const remainingMs = deadlineMs - Date.now();
      if (remainingMs <= 15) {
        budgetSkipped += 1;
        continue;
      }

      const configuredTimeoutMs = resolveLibpostalTimeoutMs();
      const effectiveTimeoutMs = Math.min(remainingMs, configuredTimeoutMs);
      invoked += 1;
      const components = await parseFn!(query, {
        signal: options.signal,
        timeoutMs: effectiveTimeoutMs,
        budgetTruncated: remainingMs < configuredTimeoutMs,
      });
      if (!components || components.length === 0) {
        failedOrTimedOut += 1;
        continue;
      }

      const lpParsed = parseAddressWithLibpostalComponents(item.rawCandidate, components, item.parseOptions);
      const card = listing.cards[item.cardIndex]!;
      const nextAddress =
        mode === 'full'
          ? (lpParsed ?? card.address)
          : selectBestHybridAddress(card.address, lpParsed, item.parseOptions);

      if (!nextAddress) continue;
      if (item.secretariatFingerprints && item.secretariatFingerprints.size > 0) {
        const fp = addressSecretariatFingerprint(nextAddress);
        if (fp && item.secretariatFingerprints.has(fp)) continue;
      }
      if (nextAddress !== card.address) {
        card.address = nextAddress;
        refined += 1;
      }
    }
  };

  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
  return { mode, considered: listing.cards.length, invoked, refined, failedOrTimedOut, budgetSkipped };
}
