/**
 * DOM-faithful directory text serializer for S6 ⑧ Scheme B (model fallback).
 *
 * Runs inside a single DOM parse (before Readability / PII scrubbing):
 * 1. In-place local email deobfuscation via shared `email-deobfuscation*.ts`
 *    (skipping the page-tail `data-deobfuscated-emails="1"` dump so every
 *    restored email stays anchored to its member card);
 * 2. Extracts association secretariat exclusions (domains, emails, phones,
 *    address fingerprints) from top-level non-repeating header/footer chrome
 *    before stripping top-level header/footer/nav and cookie banners;
 * 3. Expands external links, `mailto:`, and `tel:` into explicit verbatim text
 *    while preserving block-level line breaks and table structure;
 * 4. Emits structural heading sentinels and block-boundary chunks (`<= 10,000`
 *    chars, `<= 25` estimated members, max 8 chunks) with linear time complexity
 *    and strict size bounds.
 */

import { parseHTML } from 'linkedom';
import { decodeHtmlEntities } from '../adapters/html-visible-text';
import {
  findAssociationDirectoryByDomain,
} from './association-directory-catalog';
import {
  addressSecretariatFingerprint,
  extractSecretariatAddressFingerprints,
  parseDirectoryCardAddress,
} from './directory-card-address';
import {
  extractSecretariatContactExclusions,
  type SecretariatContactExclusions,
} from './directory-card-contacts';
import { directoryNameKey } from './directory-card-evidence';
import { classifyDirectoryLabel } from './directory-multilingual-labels';
import { directoryCardWebsiteHost } from './directory-record-cleaner';
import {
  decodeObfuscatedEmails,
  restoreObfuscatedEmailsInDocument,
} from './email-deobfuscation';
import {
  decodeMailtoValue,
  normalizeCandidateEmail,
  PLAIN_EMAIL_RE,
  safeDecodeURIComponent,
} from './email-deobfuscation-primitives';
import { normalizeDomain } from './identity';

export const DEFAULT_VERBATIM_MAX_HTML_CHARS = 5_000_000;
export const DEFAULT_VERBATIM_MAX_CHARS = 240_000;
export const DEFAULT_VERBATIM_MAX_CHUNK_CHARS = 10_000;
export const DEFAULT_VERBATIM_MAX_CHUNKS = 8;
export const DEFAULT_VERBATIM_MAX_ESTIMATED_MEMBERS_PER_CHUNK = 25;
export const DEFAULT_VERBATIM_MAX_DOM_NODES = 120_000;
export const DEFAULT_VERBATIM_MAX_DEPTH = 80;

const MAX_INLINE_DEOBF_LINE_CHARS = 4_000;
const MAX_CHROME_SCAN_CHARS = 120_000;
const MAX_COOKIE_OVERLAY_CHARS = 4_000;

export interface DirectoryVerbatimTextOptions {
  readonly pageUrl: string;
  readonly maxHtmlChars?: number;
  readonly maxChars?: number;
  readonly maxChunkChars?: number;
  readonly maxChunks?: number;
  readonly maxEstimatedMembersPerChunk?: number;
  readonly maxDomNodes?: number;
  readonly maxDepth?: number;
  /**
   * When true, deobfuscation runs directly on the provided document without cloning.
   * Defaults to false so callers' live DOM remains unmodified.
   */
  readonly mutateDocument?: boolean;
}

export type DirectoryHeadingSentinelSource =
  | 'heading_tag'
  | 'name_class'
  | 'table_first_cell'
  | 'strong_only_line'
  | 'card_start'
  | 'legal_suffix_line';

export interface DirectoryHeadingSentinel {
  /** 0-based line start character offset in `text`. */
  readonly lineStart: number;
  /** 0-based line end character offset in `text` (exclusive, before `\n`). */
  readonly lineEnd: number;
  /** Trimmed heading line text. */
  readonly text: string;
  /** Normalized company name key (`directoryNameKey`), or `''` if unusable. */
  readonly nameKey: string;
  readonly source: DirectoryHeadingSentinelSource;
  /** HTML heading level (`1..6`) when `source === 'heading_tag'`. */
  readonly headingLevel?: number;
  /** 1-based DOM repeating-card container ID when this line sits inside a detected card. */
  readonly cardId?: number;
  /** Raw-text inclusive start offset of the enclosing DOM card container. */
  readonly cardStart?: number;
  /** Raw-text exclusive end offset of the enclosing DOM card container. */
  readonly cardEnd?: number;
}

export interface DirectoryVerbatimCardSpan {
  readonly cardId: number;
  readonly startOffset: number;
  readonly endOffset: number;
}

export interface DirectoryVerbatimChunk {
  readonly index: number;
  /** Verbatim text of this chunk (may start with a replicated table header row). */
  readonly text: string;
  /** Character offset in full `page.text` where this chunk's body begins. */
  readonly pageStartOffset: number;
  /** Character offset in full `page.text` where this chunk's body ends (exclusive). */
  readonly pageEndOffset: number;
  /** Length of any prepended table header prefix (0 if none). */
  readonly prependedHeaderChars: number;
  /** Heading sentinels mapped to offsets inside `chunk.text`. */
  readonly headingSentinels: readonly DirectoryHeadingSentinel[];
}

export interface DirectoryVerbatimSecretariat {
  readonly domains: ReadonlySet<string>;
  readonly emails: ReadonlySet<string>;
  readonly phoneDigits: ReadonlySet<string>;
  readonly addressFingerprints: ReadonlySet<string>;
}

export interface DirectoryVerbatimPageResult {
  readonly pageUrl: string;
  readonly sourceDirectoryDomain: string;
  readonly catalogSingleCountry?: string;
  readonly pageLangHint?: string;
  readonly pageTldCountryHint?: string;
  readonly text: string;
  readonly truncated: boolean;
  readonly chunks: readonly DirectoryVerbatimChunk[];
  readonly chunksTruncated: boolean;
  readonly headingSentinels: readonly DirectoryHeadingSentinel[];
  readonly cardSpans: readonly DirectoryVerbatimCardSpan[];
  readonly secretariat: DirectoryVerbatimSecretariat;
  readonly deobfuscatedEmailCount: number;
  readonly stats: {
    readonly rawDomNodesVisited: number;
    readonly removedTopLevelChromeCount: number;
    readonly lineCount: number;
    readonly charLength: number;
  };
}

const SKIP_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'svg',
  'iframe',
  'canvas',
  'object',
  'embed',
  'audio',
  'video',
  'map',
  'head',
  'meta',
  'link',
  'title',
  'select',
  'option',
]);

const BLOCK_TAGS = new Set([
  'address',
  'article',
  'aside',
  'blockquote',
  'dd',
  'details',
  'dialog',
  'div',
  'dl',
  'dt',
  'fieldset',
  'figcaption',
  'figure',
  'footer',
  'form',
  'h1',
  'h2',
  'h3',
  'h4',
  'h5',
  'h6',
  'header',
  'hr',
  'li',
  'main',
  'ol',
  'p',
  'pre',
  'section',
  'summary',
  'table',
  'tbody',
  'tfoot',
  'thead',
  'tr',
  'ul',
]);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6']);

const UNIT_BOUNDARY_TAGS = new Set(['article', 'li', 'tr', 'section']);

const TOP_LEVEL_CHROME_CLASS_RE =
  /(?:^|[\s_-])(?:site-header|site-footer|global-header|global-footer|main-header|main-footer|masthead|colophon)(?:$|[\s_-])/iu;

const COOKIE_OVERLAY_RE =
  /(?:^|[\s_-])(?:cookie-?(?:banner|notice|consent|bar|popup|modal|overlay|wall)|onetrust|cookiebot|cybotcookiebot|cc-window|gdpr-?(?:banner|modal|consent|notice))(?:$|[\s_-])/iu;

const NAME_CLASS_HINT_RE =
  /(?:^|[\s_-])(?:company-?name|member-?name|firm-?name|org(?:anisation|anization)?-?name|entry-?title|card-?title|listing-?title|member-?title|company-?title|business-?name)(?:$|[\s_-])/iu;

const GENERIC_IMAGE_ALT_RE =
  /^(?:logo|icon|image|img|photo|picture|pic|avatar|banner|thumbnail|website|web|site|homepage|url|email|e-?mail|mail|phone|tel|telephone|fax|call|link|external|arrow|chevron|close|menu|search|facebook|linkedin|twitter|instagram|youtube|whatsapp|xing|tiktok|pinterest|globe|map|location|pin|marker|download|pdf|print|share|home|next|prev|previous|more|details|info)$/iu;

const SEMANTIC_FAX_ICON_RE =
  /(?:^|[\s_\-/])(?:telefax|facsimile|faks|fax)(?:$|[\s_\-/.0-9])/iu;
const SEMANTIC_TEL_ICON_RE =
  /(?:^|[\s_\-/])(?:tel(?:ephone|efon)?|phone|call|mobile)(?:$|[\s_\-/.0-9])/iu;
const TRAILING_FAX_LABEL_RE =
  /(?:fax|telefax|faks|t[ée]l[ée]copie|facs[íi]mil|belgege[çc]er|ファックス|팩스|传真)\s*[:：-]?\s*$/iu;

/**
 * Detect empty icon / image / SVG elements whose attributes unambiguously denote a fax icon
 * (e.g. `<i class="icon-fax"></i>`, `<i class="fa fa-fax"></i>`, `<img alt="Fax">`,
 * `<svg aria-label="Fax">`), while rejecting combined tel+fax icons.
 */
function isSemanticFaxIconElement(el: Element): boolean {
  const tag = el.localName;
  if (tag !== 'i' && tag !== 'span' && tag !== 'svg' && tag !== 'img' && tag !== 'em') {
    return false;
  }
  if (tag !== 'img' && (el.textContent ?? '').trim().length > 0) {
    return false;
  }
  const attrs = [
    el.getAttribute('class') ?? '',
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('data-icon') ?? '',
    tag === 'img' ? (el.getAttribute('alt') ?? '') : '',
    tag === 'img' ? ((el.getAttribute('src') ?? '').split('/').pop() ?? '') : '',
  ].filter(Boolean);
  if (attrs.length === 0) return false;
  const combined = attrs.join(' ');
  return SEMANTIC_FAX_ICON_RE.test(combined) && !SEMANTIC_TEL_ICON_RE.test(combined);
}

const PHONE_LABEL_SCAN_RE =
  /(?:tel\.?(?:ephone|efon|efone)?|phone|telefon|t[ée]l\.?|tlf\.?|puh\.?|fone)\s*[:.]?\s*(\+?[\d ()\-./]{7,26}\d)/giu;

const INTL_PHONE_SCAN_RE = /\+\d{1,3}[\s().\-/]{0,3}\d(?:[\d ()\-./]{5,22}\d)/gu;

/**
 * Unambiguous corporate legal forms (safe case-insensitively at end of company heading
 * or CJK prefix/suffix). Bounded quantifiers only.
 */
const UNAMBIGUOUS_END_LEGAL_SUFFIX_RE = new RegExp(
  String.raw`(?:^|[\s,(&/-])(?:` +
    String.raw`gmbh\s*&\s*co\.?\s*kg|gmbh|mbh|kgaa|ohg|ug\s*\(haftungsbeschr[äa]nkt\)|e\.?\s?v\.?` +
    String.raw`|s\.r\.l\.?|s\.p\.a\.?|s\.a\.s\.?|s\.a\.r\.l\.?|s\.n\.c\.?|s\.c\.a\.r\.l\.?|s\.l\.u\.?|s\.a\.u\.?|s\.a\.|s\.l\.` +
    String.raw`|sp\.?\s*z\s*o\.?\s*o\.?|s\.r\.o\.?|spol\.\s*s\s*r\.o\.?|d\.o\.o\.?|d\.d\.|a\.s\.` +
    String.raw`|b\.v\.|n\.v\.|v\.o\.f\.|c\.v\.` +
    String.raw`|ltd\.?\s*şti\.?|a\.?\s?ş\.?|san\.?\s*(?:ve\s*)?tic\.?` +
    String.raw`|pty\.?\s*ltd\.?|sdn\.?\s*bhd\.?|p\.l\.c\.?|l\.l\.c\.?|l\.l\.p\.?` +
    String.raw`|inc\.?|corp\.?|corporation|limited|ltd\.?|ltda\.?|eireli|sarl|sasu|eurl` +
    String.raw`|aps|a\/s|i\/s|k\/s|oyj|zrt\.?|kft\.?|nyrt\.?|ehf\.?` +
    String.raw`)\.?$`,
  'iu',
);

/**
 * Short 2–3 letter corporate suffixes that are ambiguous in lowercase prose
 * (e.g. German "ab", English "as", unit "kg", French "sa"): only match when
 * explicitly UPPERCASE (or canonical mixed case Oy/Srl/SpA/ApS) at the end of a heading line.
 */
const CASE_SENSITIVE_END_LEGAL_SUFFIX_RE =
  /(?:^|[\s,(&/-])(?:AG|AB|AS|OY|Oy|SA|SL|BV|NV|KG|UG|SAS|SRL|Srl|SPA|SpA|ASA|PLC|LLC|LLP|HB|KB|ApS)\.?$/u;

/** CJK corporate legal forms (may appear at prefix or suffix). */
const CJK_LEGAL_FORM_RE =
  /(?:株式会社|有限会社|合同会社|合資会社|合名会社|社団法人|財団法人|有限公司|股份有限公司|주식회사|\(주\)|㈜)/u;

export const STANDALONE_LEGAL_SUFFIX_RE = new RegExp(
  `${UNAMBIGUOUS_END_LEGAL_SUFFIX_RE.source}|${CJK_LEGAL_FORM_RE.source}`,
  'iu',
);

// Reject street-address / county-code false triggers on legal suffix lines
const STREET_OR_PLACE_FALSE_SUFFIX_RE =
  /(?:^|\s)(?:co\.\s+[a-z]{3,}|st\.\s+[a-z]{3,}|[a-z]+\s+(?:street|road|ave(?:nue)?|blvd|boulevard|lane|drive|way|platz|stra[ßs]e|str\.|rue|via|calle|viale|piazza))\b/iu;

const ADDRESS_LINE_POSTCODE_RE =
  /(?:^|\s)(?:[A-Z]{1,2}-)?\d{4,6}(?:\s*-\s*\d{3,4})?(?:\s+|$)|(?:^|\s)[A-Z]{1,2}\d[A-Z\d]?\s+\d[A-Z]{2}\b/u;

const URL_OR_EMAIL_HINT_RE = /@|https?:\/\/|mailto:|tel:/iu;

const TLD_TO_COUNTRY_ISO: Readonly<Record<string, string>> = Object.freeze({
  at: 'AT', au: 'AU', be: 'BE', bg: 'BG', br: 'BR', ca: 'CA', ch: 'CH', cl: 'CL',
  cn: 'CN', co: 'CO', cz: 'CZ', de: 'DE', dk: 'DK', ee: 'EE', es: 'ES', fi: 'FI',
  fr: 'FR', gb: 'GB', gr: 'GR', hk: 'HK', hr: 'HR', hu: 'HU', ie: 'IE', il: 'IL',
  in: 'IN', it: 'IT', jp: 'JP', kr: 'KR', lt: 'LT', lu: 'LU', lv: 'LV', mx: 'MX',
  my: 'MY', nl: 'NL', no: 'NO', nz: 'NZ', pe: 'PE', pl: 'PL', pt: 'PT', ro: 'RO',
  se: 'SE', sg: 'SG', si: 'SI', sk: 'SK', tr: 'TR', tw: 'TW', uk: 'GB', us: 'US',
  za: 'ZA',
});

function inferTldCountryHint(pageUrl: string): string | undefined {
  const parsed = URL.parse(pageUrl);
  if (!parsed) return undefined;
  const host = parsed.hostname.toLowerCase();
  const lastDot = host.lastIndexOf('.');
  if (lastDot < 0) return undefined;
  const tld = host.slice(lastDot + 1);
  return TLD_TO_COUNTRY_ISO[tld];
}

function phoneDigitsForExclusion(raw: string): string[] {
  const digits = raw.replace(/\D+/gu, '');
  if (digits.length < 7 || digits.length > 16) return [];
  const out = new Set<string>([digits]);
  if (digits.startsWith('00') && digits.length >= 9) out.add(digits.slice(2));
  if (digits.startsWith('0')) {
    const noTrunk = digits.replace(/^0+/u, '');
    if (noTrunk.length >= 8) out.add(noTrunk);
  }
  if (digits.length >= 9) out.add(digits.slice(-9));
  return [...out];
}

const VOLATILE_CLASS_TOKEN_RE =
  /^(?:odd|even|first|last|alt|active|selected|open|closed|expanded|collapsed|highlighted|featured|even-row|odd-row|zebra|(?:post|item|listing|member|card|row|entry|node|id|col|wpbdp-listing|et_pb_[a-z_]+)[-_]?\d+|[a-z_-]+[-_]\d+|\d+)$/iu;

function normalizeCardClassSignature(el: Element): string {
  const raw = (el.getAttribute('class') ?? '').trim();
  if (!raw) return '';
  const tokens = raw
    .split(/\s+/u)
    .map((t) => t.trim().toLowerCase())
    .filter((t) => t.length > 0 && !VOLATILE_CLASS_TOKEN_RE.test(t));
  if (tokens.length === 0) return '';
  tokens.sort();
  return tokens.join(' ');
}

const CARD_SUBSECTION_TITLE_RE =
  /^(?:contact(?:s|\s+(?:us|info(?:rmation)?|details?|person|data))?|key\s+contacts?|address(?:es)?|location(?:s)?|about(?:\s+us)?|overview|profile|description|summary|products?(?:\s*(?:&|and|\/)\s*services?)?|services?|activities|categories|sectors?|industries(?:\s+served)?|markets?|capabilities|brochures?|videos?|downloads?|certifications?|details?|information|links?|website|social(?:\s+(?:media|links?))?|kontakt(?:daten)?|anschrift|adresse|standorte?|produkte|leistungen|coordonn[ée]es|si[èe]ge\s+social|contatti|indirizzo|direcci[óo]n|contacto|endere[çc]o|ileti[şs]im|adres|dane\s+kontaktowe|会社概要|連絡先|所在地)\s*:?$/iu;

interface DomCardScanInfo {
  readonly hasHeadingTag: boolean;
  readonly hasNonSubsectionHeading: boolean;
  readonly hasNameClass: boolean;
  readonly hasStrongTitle: boolean;
  readonly hasContactOrLink: boolean;
  readonly hasTableDataRows: boolean;
  readonly headingTagCount: number;
  readonly strongTitleCount: number;
  readonly textLen: number;
  readonly innerStrongCardGroup: boolean;
  readonly innerHeadingCardGroup: boolean;
}

const CARD_CANDIDATE_TAGS = new Set(['div', 'section', 'article', 'li', 'dd']);
const MAX_SINGLE_CARD_TEXT_CHARS = 6_000;
const MAX_SINGLE_CARD_HEADING_TAGS = 5;
const MAX_SINGLE_CARD_STRONG_TITLES = 9;

/**
 * Identify DOM repeating member-card containers in O(N) time (bounded by `maxDomNodes`)
 * so both chrome-removal protection (S-3) and verifier span bounds (B-2) share the exact
 * same structural card boundaries.
 */
function identifyCardContainers(
  body: Element,
  pageUrl: string,
  sourceDirectoryDomain: string,
  maxDomNodes: number,
  maxDepth: number,
): {
  readonly cardElementIds: Map<Element, number>;
  readonly protectedByCard: Set<Element>;
} {
  const cardElementIds = new Map<Element, number>();
  const protectedByCard = new Set<Element>();
  const infoMap = new Map<Element, DomCardScanInfo>();
  let visited = 0;

  const isCookieOverlay = (el: Element): boolean => {
    const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
    if (!COOKIE_OVERLAY_RE.test(ident)) return false;
    return (el.textContent ?? '').length <= MAX_COOKIE_OVERLAY_CHARS && !el.querySelector('main,article');
  };

  const scan = (el: Element, depth: number): DomCardScanInfo => {
    visited += 1;
    const tag = el.localName;
    if (SKIP_TAGS.has(tag) || depth > maxDepth || visited > maxDomNodes || isCookieOverlay(el)) {
      const empty: DomCardScanInfo = {
        hasHeadingTag: false,
        hasNonSubsectionHeading: false,
        hasNameClass: false,
        hasStrongTitle: false,
        hasContactOrLink: false,
        hasTableDataRows: false,
        headingTagCount: 0,
        strongTitleCount: 0,
        textLen: 0,
        innerStrongCardGroup: false,
        innerHeadingCardGroup: false,
      };
      infoMap.set(el, empty);
      return empty;
    }

    const selfIsHeading = HEADING_TAGS.has(tag);
    let hasHeadingTag = selfIsHeading;
    let hasNonSubsectionHeading = false;
    let headingTagCount = selfIsHeading ? 1 : 0;
    if (selfIsHeading) {
      const hRaw = (el.textContent ?? '').trim();
      if (
        hRaw.length >= 2 &&
        !CARD_SUBSECTION_TITLE_RE.test(hRaw) &&
        !classifyDirectoryLabel(hRaw)
      ) {
        hasNonSubsectionHeading = true;
      }
    }
    let hasNameClass = !hasHeadingTag && hasNameClassHint(el);
    let hasStrongTitle = false;
    let strongTitleCount = 0;
    let hasContactOrLink = false;
    let hasTableDataRows = false;
    let textLen = 0;
    let innerStrongCardGroup = false;
    let innerHeadingCardGroup = false;

    if (tag === 'a') {
      const href = (el.getAttribute('href') ?? '').trim();
      if (href && !href.startsWith('#') && !/^javascript:/iu.test(href)) {
        hasContactOrLink = true;
      }
    }

    if (tag === 'table') {
      const rows = el.querySelectorAll('tr');
      if (rows.length >= 3) {
        // Distinguish real multi-member tables from small 2-column key-value property tables
        let labelFirstCellRows = 0;
        let checkedRows = 0;
        for (let r = 0; r < rows.length && r < 12; r += 1) {
          const cells = Array.from(rows[r]!.children).filter(
            (c) => c.localName === 'td' || c.localName === 'th',
          );
          if (cells.length === 0) continue;
          checkedRows += 1;
          const firstTxt = (cells[0]!.textContent ?? '').trim();
          if (
            cells.length <= 2 &&
            firstTxt.length > 0 &&
            (firstTxt.endsWith(':') || Boolean(classifyDirectoryLabel(firstTxt, { tableHeader: true })))
          ) {
            labelFirstCellRows += 1;
          }
        }
        if (checkedRows >= 3 && labelFirstCellRows < checkedRows * 0.5) {
          hasTableDataRows = true;
        }
      }
    }

    for (const child of el.childNodes) {
      if (child.nodeType === 3) {
        const t = (child.nodeValue ?? '').trim();
        if (t.length > 0) {
          textLen += t.length;
          if (t.includes('@')) hasContactOrLink = true;
        }
      }
    }

    const childElems: Element[] = [];
    for (const child of el.children) {
      if (visited > maxDomNodes) break;
      childElems.push(child);
      const ci = scan(child, depth + 1);
      if (ci.hasHeadingTag) hasHeadingTag = true;
      if (ci.hasNonSubsectionHeading) hasNonSubsectionHeading = true;
      if (ci.hasNameClass) hasNameClass = true;
      if (ci.hasStrongTitle) hasStrongTitle = true;
      if (ci.hasContactOrLink) hasContactOrLink = true;
      if (ci.hasTableDataRows) hasTableDataRows = true;
      if (ci.innerStrongCardGroup) innerStrongCardGroup = true;
      if (ci.innerHeadingCardGroup) innerHeadingCardGroup = true;
      headingTagCount += ci.headingTagCount;
      strongTitleCount += ci.strongTitleCount;
      textLen += ci.textLen;
    }

    if ((tag === 'strong' || tag === 'b') && textLen >= 2 && textLen <= 120) {
      const raw = (el.textContent ?? '').trim();
      if (
        raw.length >= 2 &&
        raw.length <= 120 &&
        /\p{L}/u.test(raw) &&
        !raw.endsWith(':') &&
        !CARD_SUBSECTION_TITLE_RE.test(raw) &&
        !classifyDirectoryLabel(raw)
      ) {
        hasStrongTitle = true;
        strongTitleCount += 1;
      }
    }

    // Check if direct children form a repeating card group (only small card-sized elements)
    const groups = new Map<string, Element[]>();
    for (const c of childElems) {
      const cTag = c.localName;
      if (!CARD_CANDIDATE_TAGS.has(cTag)) continue;
      if (cTag === 'nav' || cTag === 'header' || cTag === 'footer') continue;
      const clsSig = normalizeCardClassSignature(c);
      const key = `${cTag}|${clsSig}`;
      let arr = groups.get(key);
      if (!arr) {
        arr = [];
        groups.set(key, arr);
      }
      arr.push(c);
    }

    for (const [key, group] of groups.entries()) {
      if (group.length < 2) continue;
      const [gTag, gCls] = key.split('|') as [string, string];
      let withNonSubHeading = 0;
      let withAnyTitle = 0;
      let withContact = 0;
      let oversizedCount = 0;
      let totalChars = 0;
      for (const item of group) {
        const ii = infoMap.get(item);
        if (!ii) continue;
        if (
          ii.textLen > MAX_SINGLE_CARD_TEXT_CHARS ||
          ii.headingTagCount > MAX_SINGLE_CARD_HEADING_TAGS ||
          ii.strongTitleCount > MAX_SINGLE_CARD_STRONG_TITLES
        ) {
          oversizedCount += 1;
        }
        if (ii.hasNonSubsectionHeading || ii.hasNameClass) withNonSubHeading += 1;
        if (ii.hasNonSubsectionHeading || ii.hasNameClass || ii.hasStrongTitle) withAnyTitle += 1;
        if (ii.hasContactOrLink) withContact += 1;
        totalChars += ii.textLen;
      }
      if (oversizedCount > 0) continue;
      const threshold = Math.max(2, Math.ceil(group.length * 0.6));
      const avgChars = totalChars / group.length;
      if (withNonSubHeading >= threshold && avgChars >= 8) {
        innerHeadingCardGroup = true;
      }
      const isStrongGroup =
        (gTag === 'article' || gTag === 'li' || gCls.length > 0 || withContact >= threshold) &&
        withAnyTitle >= threshold &&
        avgChars >= 12;
      if (isStrongGroup) {
        innerStrongCardGroup = true;
      }
    }

    const info: DomCardScanInfo = {
      hasHeadingTag,
      hasNonSubsectionHeading,
      hasNameClass,
      hasStrongTitle,
      hasContactOrLink,
      hasTableDataRows,
      headingTagCount,
      strongTitleCount,
      textLen,
      innerStrongCardGroup,
      innerHeadingCardGroup,
    };
    infoMap.set(el, info);
    return info;
  };

  scan(body, 0);

  let nextCardId = 1;
  const assignCards = (el: Element, depth: number) => {
    if (depth > maxDepth || SKIP_TAGS.has(el.localName)) return;
    if (el.localName === 'nav') return;

    const groups = new Map<string, Element[]>();
    for (const c of el.children) {
      const cTag = c.localName;
      if (!CARD_CANDIDATE_TAGS.has(cTag)) continue;
      const clsSig = normalizeCardClassSignature(c);
      const key = `${cTag}|${clsSig}`;
      let arr = groups.get(key);
      if (!arr) {
        arr = [];
        groups.set(key, arr);
      }
      arr.push(c);
    }

    const assignedChildren = new Set<Element>();
    for (const [key, group] of groups.entries()) {
      if (group.length < 2) continue;
      const [gTag, gCls] = key.split('|') as [string, string];
      let withNonSubHeading = 0;
      let withAnyTitle = 0;
      let withContact = 0;
      let withInnerHeadingCards = 0;
      let withTableCards = 0;
      let oversizedCount = 0;
      let totalChars = 0;

      for (const item of group) {
        const ii = infoMap.get(item);
        if (!ii) continue;
        if (
          ii.textLen > MAX_SINGLE_CARD_TEXT_CHARS ||
          ii.headingTagCount > MAX_SINGLE_CARD_HEADING_TAGS ||
          ii.strongTitleCount > MAX_SINGLE_CARD_STRONG_TITLES
        ) {
          oversizedCount += 1;
        }
        if (ii.hasNonSubsectionHeading || ii.hasNameClass) withNonSubHeading += 1;
        if (ii.hasNonSubsectionHeading || ii.hasNameClass || ii.hasStrongTitle) withAnyTitle += 1;
        if (ii.hasContactOrLink) withContact += 1;
        if (ii.innerHeadingCardGroup) withInnerHeadingCards += 1;
        if (ii.hasTableDataRows) withTableCards += 1;
        totalChars += ii.textLen;
      }

      // Never treat giant page sections or multi-member containers as single cards
      if (oversizedCount > 0 || withTableCards > 0) continue;

      const threshold = Math.max(2, Math.ceil(group.length * 0.6));
      const avgChars = totalChars / group.length;
      if (avgChars < 8) continue;

      // Reject skewed 2-block page wrappers (e.g. tiny hero title + entire directory div)
      if (group.length === 2) {
        const len0 = infoMap.get(group[0]!)?.textLen ?? 0;
        const len1 = infoMap.get(group[1]!)?.textLen ?? 0;
        const maxLen = Math.max(len0, len1);
        const minLen = Math.max(1, Math.min(len0, len1));
        if (maxLen >= 1_500 && maxLen / minLen >= 8) continue;
      }

      // If siblings are outer section/row wrappers that contain inner repeating heading cards,
      // delegate down instead of marking the outer wrapper as one card.
      if (withInnerHeadingCards >= Math.ceil(group.length * 0.5)) {
        continue;
      }

      // A single member card never hosts >= 4 distinct external website domains
      let hasMultiDomainDirectoryContainer = false;
      for (const item of group) {
        if (countDistinctExternalDomains(item, pageUrl, sourceDirectoryDomain, 4) >= 4) {
          hasMultiDomainDirectoryContainer = true;
          break;
        }
      }
      if (hasMultiDomainDirectoryContainer) continue;

      // Require non-subsection title signal (`<li>` contact lists with only links and no titles are NOT separate cards)
      const qualifies =
        withNonSubHeading >= threshold ||
        (gTag === 'article' && avgChars >= 15) ||
        (gTag === 'li' && withAnyTitle >= threshold && avgChars >= 12) ||
        ((gTag === 'div' || gTag === 'section' || gTag === 'dd') &&
          withAnyTitle >= threshold &&
          avgChars >= 12 &&
          (gCls.length > 0 || withContact >= threshold));

      if (!qualifies) continue;

      // Also avoid marking outer container if its children have an inner strong card group AND
      // this container itself has no direct heading outside that inner group.
      const delegatesDown = group.every((item) => {
        const ii = infoMap.get(item);
        if (!ii || !ii.innerStrongCardGroup) return false;
        return !ii.hasNonSubsectionHeading && !ii.hasNameClass;
      });
      if (delegatesDown) continue;

      for (const item of group) {
        cardElementIds.set(item, nextCardId);
        nextCardId += 1;
        assignedChildren.add(item);
        // Protect descendant elements (e.g. card-level <footer> / <header>) from site-chrome stripping
        protectedByCard.add(item);
        for (const desc of item.querySelectorAll('header, footer, [role="banner"], [role="contentinfo"]')) {
          protectedByCard.add(desc);
        }
      }
    }

    for (const c of el.children) {
      if (!assignedChildren.has(c)) {
        assignCards(c, depth + 1);
      }
    }
  };

  assignCards(body, 0);
  return { cardElementIds, protectedByCard };
}

function isInsideProtectedContainer(el: Element, protectedByCard?: ReadonlySet<Element>): boolean {
  if (protectedByCard?.has(el)) return true;
  let parent = el.parentElement;
  let depth = 0;
  while (parent && depth < 40) {
    if (protectedByCard?.has(parent)) return true;
    const tag = parent.localName;
    if (
      tag === 'article' ||
      tag === 'main' ||
      tag === 'table' ||
      tag === 'ul' ||
      tag === 'ol' ||
      tag === 'dl'
    ) {
      return true;
    }
    parent = parent.parentElement;
    depth += 1;
  }
  return false;
}

function countDistinctExternalDomains(
  root: Element,
  pageUrl: string,
  sourceDirectoryDomain: string,
  limit: number,
): number {
  const seen = new Set<string>();
  const anchors = root.querySelectorAll('a[href]');
  for (let i = 0; i < anchors.length && i < 200; i += 1) {
    const href = (anchors[i]!.getAttribute('href') ?? '').trim();
    if (!href || href.startsWith('#') || /^(?:mailto:|tel:|javascript:)/iu.test(href)) continue;
    const resolved = URL.parse(href, pageUrl);
    if (!resolved || (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) continue;
    const host = directoryCardWebsiteHost(resolved.hostname, sourceDirectoryDomain);
    if (!host) continue;
    seen.add(host);
    if (seen.size >= limit) return seen.size;
  }
  return seen.size;
}

function isSafeToRemoveChrome(
  el: Element,
  body: Element,
  pageUrl: string,
  sourceDirectoryDomain: string,
): boolean {
  if (el === body || el.localName === 'html' || el.localName === 'body') return false;
  if (el.querySelector('main')) return false;
  // Never strip a container that appears to host the directory member listing itself.
  const externalDomains = countDistinctExternalDomains(el, pageUrl, sourceDirectoryDomain, 5);
  if (externalDomains >= 5) return false;
  return true;
}

function collectRemovableChromeElements(
  body: Element,
  pageUrl: string,
  sourceDirectoryDomain: string,
  protectedByCard: ReadonlySet<Element>,
): {
  readonly removedSet: Set<Element>;
  readonly secretariatElements: Element[];
} {
  const removedSet = new Set<Element>();
  const secretariatElements: Element[] = [];

  const headers = Array.from(body.querySelectorAll('header'));
  const footers = Array.from(body.querySelectorAll('footer'));
  const banners = Array.from(body.querySelectorAll('[role="banner"]'));
  const contentinfos = Array.from(body.querySelectorAll('[role="contentinfo"]'));
  const navs = Array.from(body.querySelectorAll('nav, [role="navigation"]'));

  const maybeAddSecretariat = (el: Element) => {
    if (!isSafeToRemoveChrome(el, body, pageUrl, sourceDirectoryDomain)) return;
    removedSet.add(el);
    secretariatElements.push(el);
  };

  if (headers.length > 0 && headers.length < 3) {
    for (const el of headers) {
      if (!isInsideProtectedContainer(el, protectedByCard)) maybeAddSecretariat(el);
    }
  }
  if (footers.length > 0 && footers.length < 3) {
    for (const el of footers) {
      if (!isInsideProtectedContainer(el, protectedByCard)) maybeAddSecretariat(el);
    }
  }
  if (banners.length > 0 && banners.length < 3) {
    for (const el of banners) {
      if (!isInsideProtectedContainer(el, protectedByCard)) maybeAddSecretariat(el);
    }
  }
  if (contentinfos.length > 0 && contentinfos.length < 3) {
    for (const el of contentinfos) {
      if (!isInsideProtectedContainer(el, protectedByCard)) maybeAddSecretariat(el);
    }
  }

  // Top-level explicit site-header / site-footer wrappers (non-semantic divs)
  const classCandidates = Array.from(
    body.querySelectorAll(
      'div[class], div[id], section[class], section[id]',
    ),
  );
  const chromeWrappers: Element[] = [];
  for (let i = 0; i < classCandidates.length && i < 2000; i += 1) {
    const el = classCandidates[i]!;
    if (removedSet.has(el) || isInsideProtectedContainer(el, protectedByCard)) continue;
    const ident = `${el.getAttribute('id') ?? ''} ${el.getAttribute('class') ?? ''}`;
    if (COOKIE_OVERLAY_RE.test(ident)) {
      const txtLen = (el.textContent ?? '').length;
      if (txtLen <= MAX_COOKIE_OVERLAY_CHARS && !el.querySelector('main,article')) {
        removedSet.add(el);
      }
      continue;
    }
    if (TOP_LEVEL_CHROME_CLASS_RE.test(ident)) {
      chromeWrappers.push(el);
    }
  }
  if (chromeWrappers.length > 0 && chromeWrappers.length < 3) {
    for (const el of chromeWrappers) {
      if (el.querySelectorAll('tr, article').length >= 10) continue;
      maybeAddSecretariat(el);
    }
  }

  // Navigation blocks (`<nav>` / `[role="navigation"]`)
  for (const el of navs) {
    if (removedSet.has(el)) continue;
    if (protectedByCard.has(el)) continue;
    // Allow keeping nav only if it somehow wraps a large member list
    if (countDistinctExternalDomains(el, pageUrl, sourceDirectoryDomain, 5) >= 5) continue;
    if (el.querySelector('main')) continue;
    removedSet.add(el);
  }

  return { removedSet, secretariatElements };
}

function buildSecretariatExclusions(
  secretariatElements: readonly Element[],
  pageUrl: string,
  catalogSingleCountry?: string,
  pageTldCountryHint?: string,
  pageLangHint?: string,
): DirectoryVerbatimSecretariat {
  const base: SecretariatContactExclusions = extractSecretariatContactExclusions(
    secretariatElements,
    pageUrl,
  );
  const domains = new Set<string>(base.domains);
  const phoneDigits = new Set<string>(base.phoneDigits);
  const emails = new Set<string>();
  const addressFingerprints = new Set<string>(
    extractSecretariatAddressFingerprints(secretariatElements),
  );

  const seenRoots = new Set<Element>();
  for (const el of secretariatElements) {
    if ([...seenRoots].some((r) => r.contains(el))) continue;
    seenRoots.add(el);

    for (const a of Array.from(el.querySelectorAll('a[href]'))) {
      const href = decodeHtmlEntities(a.getAttribute('href') ?? '').trim();
      if (/^mailto:/iu.test(href)) {
        const body = href.slice('mailto:'.length).split(/[?#]/u, 1)[0] ?? '';
        for (const part of body.split(/[,;]/u)) {
          const email = normalizeCandidateEmail(safeDecodeURIComponent(part));
          if (email) emails.add(email);
        }
      } else if (/^(?:tel|callto):/iu.test(href)) {
        for (const k of phoneDigitsForExclusion(href)) phoneDigits.add(k);
      }
    }

    const rawText = (el.textContent ?? '').slice(0, MAX_CHROME_SCAN_CHARS);
    PLAIN_EMAIL_RE.lastIndex = 0;
    for (const m of rawText.matchAll(PLAIN_EMAIL_RE)) {
      const email = normalizeCandidateEmail(m[0]);
      if (email) emails.add(email);
    }
    for (const email of decodeObfuscatedEmails(rawText, 20)) {
      emails.add(email);
    }

    PHONE_LABEL_SCAN_RE.lastIndex = 0;
    for (const m of rawText.matchAll(PHONE_LABEL_SCAN_RE)) {
      for (const k of phoneDigitsForExclusion(m[1]!)) phoneDigits.add(k);
    }
    INTL_PHONE_SCAN_RE.lastIndex = 0;
    for (const m of rawText.matchAll(INTL_PHONE_SCAN_RE)) {
      for (const k of phoneDigitsForExclusion(m[0])) phoneDigits.add(k);
    }

    // Parse candidate address lines in top-level header/footer for non-UK secretariat fingerprints
    const lines = rawText
      .replace(/\r\n?/gu, '\n')
      .split('\n')
      .map((l) => l.replace(/[ \t\u00A0]+/gu, ' ').trim())
      .filter((l) => l.length >= 6 && l.length <= 220);
    for (let i = 0; i < lines.length && i < 40; i += 1) {
      const window = lines.slice(i, Math.min(lines.length, i + 3)).join('\n');
      if (!/\d{4,6}/u.test(window)) continue;
      const parsed = parseDirectoryCardAddress(window, {
        catalogSingleCountry,
        pageTldCountryHint,
        pageLangHint,
      });
      if (!parsed) continue;
      const fp = addressSecretariatFingerprint(parsed);
      if (fp) addressFingerprints.add(fp);
    }
  }

  return { domains, emails, phoneDigits, addressFingerprints };
}

function normalizeInlineSpaces(raw: string): string {
  // Linear scan: strip C0 control chars except \t, collapse horizontal blanks to single space.
  let out = '';
  let prevSpace = false;
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (
      code === 0x20 ||
      code === 0x09 ||
      code === 0x0a ||
      code === 0x0d ||
      code === 0x00a0 ||
      code === 0x3000 ||
      (code >= 0x2000 && code <= 0x200a) ||
      code === 0x202f ||
      code === 0x205f
    ) {
      if (!prevSpace) {
        out += ' ';
        prevSpace = true;
      }
      continue;
    }
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    out += raw[i]!;
    prevSpace = false;
  }
  return out;
}

function cleanUsefulImageAlt(img: Element): string {
  const raw = (img.getAttribute('alt') ?? img.getAttribute('title') ?? '').trim();
  if (!raw) return '';
  const collapsed = normalizeInlineSpaces(raw).trim();
  if (collapsed.length < 2 || collapsed.length > 160) return '';
  if (GENERIC_IMAGE_ALT_RE.test(collapsed)) return '';
  if (/\.(?:png|jpe?g|gif|svg|webp|ico|bmp)$/iu.test(collapsed)) return '';
  return collapsed;
}

function hasUsefulTextNode(el: Element): boolean {
  return normalizeInlineSpaces(el.textContent ?? '').trim().length > 0;
}

function hasBlockDescendant(el: Element): boolean {
  const children = el.children;
  for (let i = 0; i < children.length && i < 64; i += 1) {
    const child = children[i]!;
    const tag = child.localName;
    if (tag === 'br' || BLOCK_TAGS.has(tag)) return true;
    if (child.children.length > 0 && hasBlockDescendant(child)) return true;
  }
  return false;
}

function hasNameClassHint(el: Element): boolean {
  const itemprop = (el.getAttribute('itemprop') ?? '').trim().toLowerCase();
  if (itemprop === 'name' || itemprop === 'legalname') return true;
  const cls = el.getAttribute('class') ?? '';
  return cls.length > 0 && NAME_CLASS_HINT_RE.test(cls);
}

/**
 * Determine whether a standalone line looks like a company title carrying a legal suffix.
 * Pure, linear-time check shared by both serializer and verifier.
 */
export function isStandaloneLegalSuffixLine(line: string): boolean {
  const trimmed = line.trim();
  if (trimmed.length < 3 || trimmed.length > 120) return false;
  if (URL_OR_EMAIL_HINT_RE.test(trimmed)) return false;
  if (trimmed.includes('|')) return false;
  if (classifyDirectoryLabel(trimmed)) return false;
  // Reject lines starting with an explicit field label like "Address: ..." or "Contact: ..."
  const colonIdx = trimmed.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 28) {
    const prefix = trimmed.slice(0, colonIdx).trim();
    if (classifyDirectoryLabel(prefix)) return false;
  }
  // Reject lines that look like a postal code + city or street address
  if (ADDRESS_LINE_POSTCODE_RE.test(trimmed)) return false;
  if (STREET_OR_PLACE_FALSE_SUFFIX_RE.test(trimmed)) return false;

  // Strip optional trailing parenthetical annotation like "(Germany)" when checking end suffix
  const core = trimmed.replace(/\s*\([^()]{1,40}\)\s*$/u, '').trim();
  if (!core) return false;

  const hasCjk = CJK_LEGAL_FORM_RE.test(core);
  const hasUnambiguous = UNAMBIGUOUS_END_LEGAL_SUFFIX_RE.test(core);
  let hasCaseSensitive = false;
  if (!hasCjk && !hasUnambiguous && CASE_SENSITIVE_END_LEGAL_SUFFIX_RE.test(core)) {
    const words = core.split(/\s+/u);
    const prevWord = words.length >= 2 ? words[words.length - 2]! : '';
    // Avoid matching unit expressions like "50 KG" or single-token abbreviations like "AG"
    if (words.length >= 2 && words.length <= 10 && !/^\d+(?:[.,]\d+)?$/u.test(prevWord)) {
      hasCaseSensitive = true;
    }
  }
  if (!hasCjk && !hasUnambiguous && !hasCaseSensitive) return false;

  const stripped = core
    .replace(CJK_LEGAL_FORM_RE, ' ')
    .replace(UNAMBIGUOUS_END_LEGAL_SUFFIX_RE, ' ')
    .replace(CASE_SENSITIVE_END_LEGAL_SUFFIX_RE, ' ')
    .trim();
  if (!/[\p{L}\p{N}]{2,}/u.test(stripped)) return false;
  return true;
}

function appendInlineDeobfuscatedEmails(line: string): { line: string; count: number } {
  if (!line || line.length > MAX_INLINE_DEOBF_LINE_CHARS) return { line, count: 0 };
  const mayHaveObfuscated =
    line.includes('[') ||
    line.includes('(') ||
    line.includes('{') ||
    line.includes('&') ||
    /\b(?:dot|punkt)\b/iu.test(line);
  if (!mayHaveObfuscated) return { line, count: 0 };

  const decoded = decodeObfuscatedEmails(line, 10);
  if (decoded.length === 0) return { line, count: 0 };

  const lower = line.toLowerCase();
  const additions: string[] = [];
  for (const email of decoded) {
    if (!lower.includes(email)) {
      additions.push(`<mailto:${email}>`);
    }
  }
  if (additions.length === 0) return { line, count: 0 };
  return {
    line: `${line} ${additions.join(' ')}`,
    count: additions.length,
  };
}

function formatAnchorSuffix(href: string, innerText: string, pageUrl: string): string {
  const trimmed = decodeHtmlEntities(href).trim();
  if (!trimmed || trimmed.startsWith('#') || /^javascript:/iu.test(trimmed)) return '';

  const innerLower = innerText.toLowerCase();

  if (/^mailto:/iu.test(trimmed)) {
    const body = trimmed.slice('mailto:'.length).split(/[?#]/u, 1)[0] ?? '';
    const parts = body.split(/[,;]/u);
    const additions: string[] = [];
    const seen = new Set<string>();
    for (const part of parts) {
      const email = decodeMailtoValue(`mailto:${part}`);
      if (!email || seen.has(email)) continue;
      seen.add(email);
      if (!innerLower.includes(email)) {
        additions.push(`<mailto:${email}>`);
      }
    }
    return additions.join(' ');
  }

  if (/^(?:tel|callto):/iu.test(trimmed)) {
    const clean = safeDecodeURIComponent(
      trimmed.replace(/^(?:tel|callto):\s*/iu, '').split(/[?#]/u, 1)[0] ?? '',
    ).trim();
    const telDigits = clean.replace(/\D+/gu, '');
    if (telDigits.length < 6 || telDigits.length > 16) return '';
    const innerDigits = innerText.replace(/\D+/gu, '');
    // Skip suffix if inner text already shows the same phone (and doesn't miss leading '+')
    const telHasPlus = clean.startsWith('+');
    const innerHasPlus = innerText.includes('+');
    if (innerDigits.includes(telDigits) && (!telHasPlus || innerHasPlus)) {
      return '';
    }
    return `<tel:${clean}>`;
  }

  // HTTP(S) external or same-site detail URL
  const resolved = URL.parse(trimmed, pageUrl);
  if (!resolved || (resolved.protocol !== 'http:' && resolved.protocol !== 'https:')) return '';
  if (resolved.username || resolved.password) return '';

  // Skip self-link pointing to the exact listing page itself (with only hash change)
  const pageParsed = URL.parse(pageUrl);
  if (
    pageParsed &&
    resolved.origin === pageParsed.origin &&
    resolved.pathname === pageParsed.pathname &&
    resolved.search === pageParsed.search
  ) {
    return '';
  }

  resolved.hash = '';
  const absUrl = resolved.href;
  const absNoSlash = absUrl.endsWith('/') ? absUrl.slice(0, -1) : absUrl;
  if (innerLower.includes(absNoSlash.toLowerCase())) return '';
  return `<${absUrl}>`;
}

interface BuiltLine {
  readonly text: string;
  readonly startOffset: number;
  readonly endOffset: number;
  readonly headingSource?: DirectoryHeadingSentinelSource;
  readonly headingLevel?: number;
  readonly headingText?: string;
  readonly isUnitBoundary: boolean;
  readonly tableHeader?: string;
  readonly cardId?: number;
}

function isStrongOnlyTitleLine(rawLine: string): string | undefined {
  if (!rawLine || rawLine.length > 240) return undefined;
  if (rawLine.includes('@') || rawLine.includes('mailto:') || rawLine.includes('tel:')) return undefined;
  const cleaned = rawLine.replace(/\s*<https?:\/\/[^>\s]+>\s*$/u, '').trim();
  if (cleaned.length < 2 || cleaned.length > 120) return undefined;
  if (!/\p{L}/u.test(cleaned)) return undefined;
  if (cleaned.endsWith(':') || cleaned.includes('|')) return undefined;
  if (/\d{7,}/u.test(cleaned)) return undefined;
  if (classifyDirectoryLabel(cleaned)) return undefined;
  const colonIdx = cleaned.indexOf(':');
  if (colonIdx > 0 && colonIdx <= 28) {
    const prefix = cleaned.slice(0, colonIdx).trim();
    if (classifyDirectoryLabel(prefix)) return undefined;
  }
  if (ADDRESS_LINE_POSTCODE_RE.test(cleaned)) return undefined;
  return cleaned;
}

class VerbatimLineBuilder {
  readonly lines: BuiltLine[] = [];
  private currentParts: string[] = [];
  private currentHeadingSource: DirectoryHeadingSentinelSource | undefined;
  private currentHeadingLevel: number | undefined;
  private currentUnitBoundary = false;
  private currentTableHeader: string | undefined;
  private currentCardId: number | undefined;
  private strongDepth = 0;
  private currentLineHasStrongText = false;
  private currentLineHasNonStrongText = false;
  private nextAutoCardId: number;
  private charCount = 0;
  private nodesVisited = 0;
  private inlineDeobfCount = 0;
  private isTruncated = false;

  constructor(
    private readonly pageUrl: string,
    private readonly maxChars: number,
    private readonly maxDomNodes: number,
    private readonly maxDepth: number,
    private readonly removedSet: ReadonlySet<Element>,
    private readonly cardElementIds: ReadonlyMap<Element, number> = new Map(),
    startAutoCardId = 1,
  ) {
    this.nextAutoCardId = startAutoCardId;
  }

  private allocCardId(): number {
    const id = this.nextAutoCardId;
    this.nextAutoCardId += 1;
    return id;
  }

  get truncated(): boolean {
    return this.isTruncated;
  }

  get rawDomNodesVisited(): number {
    return this.nodesVisited;
  }

  get inlineDeobfuscatedCount(): number {
    return this.inlineDeobfCount;
  }

  private budgetExceeded(): boolean {
    return this.isTruncated || this.nodesVisited >= this.maxDomNodes || this.charCount >= this.maxChars;
  }

  private pushText(text: string): void {
    if (!text || this.isTruncated) return;
    this.currentParts.push(text);
    if (text.trim().length > 0) {
      if (this.strongDepth > 0) {
        this.currentLineHasStrongText = true;
      } else {
        this.currentLineHasNonStrongText = true;
      }
    }
  }

  private markHeading(source: DirectoryHeadingSentinelSource, level?: number): void {
    if (!this.currentHeadingSource) {
      this.currentHeadingSource = source;
      this.currentHeadingLevel = level;
    }
  }

  flushLine(overrideHeadingSource?: DirectoryHeadingSentinelSource, overrideHeadingText?: string): void {
    const isStrongOnly = this.currentLineHasStrongText && !this.currentLineHasNonStrongText;
    this.currentLineHasStrongText = false;
    this.currentLineHasNonStrongText = false;
    if (this.currentParts.length === 0) {
      this.currentHeadingSource = undefined;
      this.currentHeadingLevel = undefined;
      return;
    }
    const rawLine = normalizeInlineSpaces(this.currentParts.join('')).trim();
    this.currentParts = [];
    const headingSource = overrideHeadingSource ?? this.currentHeadingSource;
    const headingLevel = overrideHeadingSource ? undefined : this.currentHeadingLevel;
    this.currentHeadingSource = undefined;
    this.currentHeadingLevel = undefined;

    if (!rawLine) return;

    const deobf = appendInlineDeobfuscatedEmails(rawLine);
    this.inlineDeobfCount += deobf.count;
    let line = deobf.line;

    const sepLen = this.lines.length > 0 ? 1 : 0;
    if (this.charCount + sepLen + line.length > this.maxChars) {
      const remaining = this.maxChars - this.charCount - sepLen;
      if (remaining > 0) {
        line = line.slice(0, remaining).trimEnd();
      } else {
        this.isTruncated = true;
        return;
      }
      this.isTruncated = true;
      if (!line) return;
    }

    const startOffset = this.charCount + sepLen;
    const endOffset = startOffset + line.length;
    this.charCount = endOffset;

    const strongTitle = !headingSource && isStrongOnly ? isStrongOnlyTitleLine(line) : undefined;
    const effectiveHeadingSource =
      headingSource ??
      (strongTitle
        ? 'strong_only_line'
        : isStandaloneLegalSuffixLine(line)
          ? 'legal_suffix_line'
          : undefined);

    const cleanedHeadingLine = line
      .replace(/\s*<(?:https?:\/\/|mailto:|tel:)[^>\s]+>\s*/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();

    this.lines.push({
      text: line,
      startOffset,
      endOffset,
      headingSource: effectiveHeadingSource,
      headingLevel: effectiveHeadingSource === 'heading_tag' ? headingLevel : undefined,
      headingText:
        overrideHeadingText ??
        (effectiveHeadingSource === 'strong_only_line'
          ? strongTitle
          : effectiveHeadingSource
            ? (cleanedHeadingLine || line)
            : undefined),
      isUnitBoundary: this.currentUnitBoundary,
      tableHeader: this.currentTableHeader,
      ...(this.currentCardId !== undefined ? { cardId: this.currentCardId } : {}),
    });
    this.currentUnitBoundary = false;
  }

  private serializeInlineSubtree(root: Element, depth: number): string {
    const parts: string[] = [];
    const visit = (node: Node, d: number) => {
      if (d > this.maxDepth || this.nodesVisited >= this.maxDomNodes) return;
      this.nodesVisited += 1;
      if (node.nodeType === 3) {
        const val = node.nodeValue;
        if (val) parts.push(val);
        return;
      }
      if (node.nodeType !== 1) return;
      const el = node as Element;
      if (this.removedSet.has(el)) return;
      if (el.getAttribute('data-deobfuscated-emails') === '1') return;
      const tag = el.localName;
      if (SKIP_TAGS.has(tag)) return;
      if (tag === 'br') {
        parts.push(' ');
        return;
      }
      if (tag === 'img') {
        if (isSemanticFaxIconElement(el)) {
          parts.push(' Fax: ');
          return;
        }
        const alt = cleanUsefulImageAlt(el);
        if (alt && !hasUsefulTextNode(root)) parts.push(` ${alt} `);
        return;
      }
      if (isSemanticFaxIconElement(el)) {
        parts.push(' Fax: ');
        return;
      }
      if (tag === 'a') {
        const href = el.getAttribute('href') ?? '';
        const inner = this.serializeInlineSubtree(el, d + 1);
        const suffix = formatAnchorSuffix(href, inner, this.pageUrl);
        if (inner && suffix) parts.push(` ${inner} ${suffix} `);
        else if (inner) parts.push(` ${inner} `);
        else if (suffix) parts.push(` ${suffix} `);
        return;
      }
      if (BLOCK_TAGS.has(tag)) parts.push(' ');
      for (const child of el.childNodes) {
        visit(child, d + 1);
      }
      if (BLOCK_TAGS.has(tag)) parts.push(' ');
    };
    for (const child of root.childNodes) {
      visit(child, depth + 1);
    }
    return normalizeInlineSpaces(parts.join('')).trim();
  }

  private serializeCellLines(cell: Element, depth: number): string[] {
    const sub = new VerbatimLineBuilder(
      this.pageUrl,
      Math.min(12_000, Math.max(256, this.maxChars - this.charCount)),
      Math.max(100, this.maxDomNodes - this.nodesVisited),
      this.maxDepth,
      this.removedSet,
    );
    sub.walkChildren(cell, depth + 1);
    sub.flushLine();
    this.nodesVisited += sub.nodesVisited;
    this.inlineDeobfCount += sub.inlineDeobfCount;
    return sub.lines.map((l) => l.text).filter(Boolean);
  }

  private isLayoutTableRow(cells: readonly Element[]): boolean {
    if (cells.length === 0) return false;
    for (const cell of cells) {
      if (cell.querySelector('table')) return true;
      if (cell.querySelectorAll('h1,h2,h3,h4,h5,h6').length >= 2) return true;
    }
    // Check if multiple sibling cells each look like a separate multi-line member card
    if (cells.length >= 2 && cells.length <= 4) {
      let cardLikeCells = 0;
      for (const cell of cells) {
        const hasHeading = Boolean(cell.querySelector('h1,h2,h3,h4,h5,h6,strong,b'));
        const hasContactOrLink = Boolean(
          cell.querySelector('a[href^="mailto:"],a[href^="tel:"],a[href^="http"]'),
        );
        if (hasHeading && hasContactOrLink && (cell.textContent ?? '').trim().length >= 40) {
          cardLikeCells += 1;
        }
      }
      if (cardLikeCells >= 2) return true;
    }
    return false;
  }

  private isKeyValueAttributeTable(table: Element): boolean {
    const rows = Array.from(table.querySelectorAll('tr')).slice(0, 16);
    if (rows.length === 0) return false;
    let kvRows = 0;
    let checked = 0;
    for (const row of rows) {
      const cells = Array.from(row.children).filter(
        (c) => c.localName === 'td' || c.localName === 'th',
      );
      if (cells.length === 0) continue;
      checked += 1;
      if (cells.length === 2) {
        const firstTxt = (cells[0]!.textContent ?? '').trim();
        if (
          firstTxt.length > 0 &&
          firstTxt.length <= 48 &&
          (firstTxt.endsWith(':') ||
            Boolean(classifyDirectoryLabel(firstTxt, { tableHeader: true })) ||
            Boolean(classifyDirectoryLabel(firstTxt)))
        ) {
          kvRows += 1;
        }
      }
    }
    return checked > 0 && kvRows >= Math.ceil(checked * 0.5);
  }

  private walkTable(table: Element, depth: number): void {
    this.flushLine();
    const prevTableHeader = this.currentTableHeader;
    const isKeyValueTable = this.isKeyValueAttributeTable(table);
    let tableHeaderLine: string | undefined;
    let tableHeaderColCount: number | undefined;

    const visitTableNode = (node: Element, d: number) => {
      if (d > this.maxDepth || this.budgetExceeded()) return;
      for (const child of node.children) {
        if (this.budgetExceeded()) return;
        this.nodesVisited += 1;
        if (this.removedSet.has(child)) continue;
        const tag = child.localName;
        if (SKIP_TAGS.has(tag)) continue;
        if (tag === 'thead' || tag === 'tbody' || tag === 'tfoot') {
          visitTableNode(child, d + 1);
          continue;
        }
        if (tag !== 'tr') {
          this.walkElement(child, d + 1);
          continue;
        }

        const cells = Array.from(child.children).filter(
          (c) => c.localName === 'td' || c.localName === 'th',
        );
        if (cells.length === 0) continue;

        if (this.isLayoutTableRow(cells)) {
          const prevCardId = this.currentCardId;
          const cellsAreIndividualCards =
            cells.length >= 2 &&
            cells.every(
              (c) =>
                !c.querySelector('table') &&
                c.querySelectorAll('h1,h2,h3,h4,h5,h6').length <= 1,
            );
          for (const cell of cells) {
            if (this.budgetExceeded()) return;
            this.currentUnitBoundary = true;
            if (prevCardId === undefined && !isKeyValueTable && cellsAreIndividualCards) {
              this.currentCardId = this.allocCardId();
            }
            this.walkChildren(cell, d + 2);
            this.flushLine();
          }
          this.currentCardId = prevCardId;
          continue;
        }

        const isHeaderRow =
          !isKeyValueTable &&
          (node.localName === 'thead' ||
            (cells.length > 0 && cells.every((c) => c.localName === 'th')));

        const cellLineLists = cells.map((cell) => this.serializeCellLines(cell, d + 1));
        const nonEmptyCells = cellLineLists.filter((list) => list.length > 0);
        if (nonEmptyCells.length === 0) continue;

        const allSingleLine = nonEmptyCells.every((list) => list.length === 1);
        this.currentUnitBoundary = !isKeyValueTable;

        if (isHeaderRow) {
          const headerText = cellLineLists.map((list) => list.join(' ').trim()).join(' | ');
          tableHeaderLine = headerText;
          tableHeaderColCount = cells.length;
          this.currentTableHeader = tableHeaderLine;
          this.pushText(headerText);
          this.flushLine();
          continue;
        }

        this.currentTableHeader = tableHeaderLine;
        const prevCardId = this.currentCardId;
        if (prevCardId === undefined && !isKeyValueTable) {
          this.currentCardId = this.allocCardId();
        }
        const firstCellRaw = nonEmptyCells[0]![0]!;
        const firstCellIsHeading =
          !isKeyValueTable &&
          nonEmptyCells.length >= 2 &&
          firstCellRaw.length >= 2 &&
          firstCellRaw.length <= 160 &&
          /\p{L}/u.test(firstCellRaw) &&
          !classifyDirectoryLabel(firstCellRaw, { tableHeader: true }) &&
          !URL_OR_EMAIL_HINT_RE.test(firstCellRaw);

        if (allSingleLine) {
          const preserveColumnSlots =
            tableHeaderColCount !== undefined && cells.length === tableHeaderColCount;
          const rowLine = preserveColumnSlots
            ? cellLineLists.map((list) => (list[0] ?? '').trim()).join(' | ')
            : nonEmptyCells.map((list) => list[0]!).join(' | ');
          this.pushText(rowLine);
          this.flushLine(
            firstCellIsHeading ? 'table_first_cell' : undefined,
            firstCellIsHeading ? firstCellRaw : undefined,
          );
        } else {
          // Multi-line table row: emit first cell cleanly on opening line, then remaining cells
          let firstEmitted = false;
          for (let cIdx = 0; cIdx < nonEmptyCells.length; cIdx += 1) {
            const lines = nonEmptyCells[cIdx]!;
            for (let lIdx = 0; lIdx < lines.length; lIdx += 1) {
              if (this.budgetExceeded()) return;
              this.pushText(lines[lIdx]!);
              if (!firstEmitted) {
                firstEmitted = true;
                this.flushLine(
                  firstCellIsHeading ? 'table_first_cell' : undefined,
                  firstCellIsHeading ? firstCellRaw : undefined,
                );
              } else {
                this.flushLine();
              }
            }
          }
        }
        this.currentCardId = prevCardId;
      }
    };

    visitTableNode(table, depth + 1);
    this.flushLine();
    this.currentTableHeader = prevTableHeader;
  }

  private walkAnchor(anchor: Element, depth: number): void {
    const href = anchor.getAttribute('href') ?? '';
    if (hasBlockDescendant(anchor)) {
      // Card-wrapping anchor: preserve internal block breaks, append explicit URL after content
      const innerPreview = normalizeInlineSpaces(anchor.textContent ?? '').trim();
      const suffix = formatAnchorSuffix(href, innerPreview, this.pageUrl);
      this.walkChildren(anchor, depth + 1);
      if (suffix) {
        if (this.currentParts.length > 0) this.pushText(' ');
        this.pushText(suffix);
      }
      return;
    }

    const inner = this.serializeInlineSubtree(anchor, depth);
    const suffix = formatAnchorSuffix(href, inner, this.pageUrl);
    if (inner && suffix) {
      this.pushText(` ${inner} ${suffix} `);
    } else if (inner) {
      this.pushText(` ${inner} `);
    } else if (suffix) {
      this.pushText(` ${suffix} `);
    }
  }

  private walkElement(el: Element, depth: number): void {
    if (depth > this.maxDepth || this.budgetExceeded()) return;
    if (this.removedSet.has(el)) return;
    if (el.getAttribute('data-deobfuscated-emails') === '1') return;

    const tag = el.localName;
    if (SKIP_TAGS.has(tag)) return;

    if (tag === 'br') {
      this.flushLine();
      return;
    }

    if (tag === 'table') {
      this.walkTable(el, depth);
      return;
    }

    if (tag === 'a') {
      this.walkAnchor(el, depth);
      return;
    }

    if (tag === 'img') {
      if (isSemanticFaxIconElement(el)) {
        const tail = this.currentParts.slice(-3).join('');
        if (!TRAILING_FAX_LABEL_RE.test(tail)) this.pushText(' Fax: ');
        return;
      }
      const parent = el.parentElement;
      if (parent && (HEADING_TAGS.has(parent.localName) || hasNameClassHint(parent)) && !hasUsefulTextNode(parent)) {
        const alt = cleanUsefulImageAlt(el);
        if (alt) this.pushText(` ${alt} `);
      }
      return;
    }

    if (isSemanticFaxIconElement(el)) {
      const tail = this.currentParts.slice(-3).join('');
      if (!TRAILING_FAX_LABEL_RE.test(tail)) this.pushText(' Fax: ');
      return;
    }

    const isBlock = BLOCK_TAGS.has(tag);
    const isHeading = HEADING_TAGS.has(tag);
    const isNameClass = !isHeading && hasNameClassHint(el);
    const isStrong = tag === 'strong' || tag === 'b';
    const assignedCardId = this.currentCardId === undefined ? this.cardElementIds.get(el) : undefined;

    if (isBlock || assignedCardId !== undefined) {
      this.flushLine();
      if (UNIT_BOUNDARY_TAGS.has(tag) || assignedCardId !== undefined) {
        this.currentUnitBoundary = true;
      }
    }

    const prevCardId = this.currentCardId;
    if (assignedCardId !== undefined) {
      this.currentCardId = assignedCardId;
    }

    if (isHeading) {
      const level = Number(tag.slice(1));
      this.markHeading('heading_tag', Number.isInteger(level) ? level : undefined);
    } else if (isNameClass) {
      this.markHeading('name_class');
    }

    if (isStrong) this.strongDepth += 1;
    this.walkChildren(el, depth + 1);
    if (isStrong) this.strongDepth -= 1;

    if (isBlock || assignedCardId !== undefined) {
      this.flushLine();
    }
    if (assignedCardId !== undefined) {
      this.currentCardId = prevCardId;
    }
  }

  private lastCharInCurrentParts(): string {
    for (let i = this.currentParts.length - 1; i >= 0; i -= 1) {
      const s = this.currentParts[i]!;
      if (s.length > 0) return s[s.length - 1]!;
    }
    return '';
  }

  private shouldSeparateAdjacentInline(prevEl: Element, nextEl: Element): boolean {
    if (BLOCK_TAGS.has(prevEl.localName) || BLOCK_TAGS.has(nextEl.localName)) return false;
    const lastCh = this.lastCharInCurrentParts();
    if (!lastCh || /\s/u.test(lastCh)) return false;
    // Never break split email tokens (`<span>user</span><span>@domain.de</span>`)
    if (lastCh === '@' || lastCh === '.' || lastCh === '-' || lastCh === '_') return false;
    const nextRaw = (nextEl.textContent ?? '').trimStart();
    if (!nextRaw) return false;
    const firstNext = nextRaw[0]!;
    if (firstNext === '@' || firstNext === '.' || firstNext === ',' || firstNext === ';' || firstNext === ':') {
      return false;
    }
    // Insert a space between distinct adjacent field spans (e.g. `<span class="company-referent">...</span><span class="company-mail">E-mail:...</span>`)
    // or around anchor elements (`<a ...>www.site.com</a><a ...>More Details</a>`)
    if (prevEl.localName === 'a' || nextEl.localName === 'a') return true;
    const prevCls = prevEl.getAttribute('class') ?? '';
    const nextCls = nextEl.getAttribute('class') ?? '';
    if (prevCls && nextCls && prevCls !== nextCls) return true;
    // Or when next element begins with an explicit label + colon (`E-mail:`, `Tel:`, `Work Phone:`)
    const colonIdx = nextRaw.indexOf(':');
    if (colonIdx > 0 && colonIdx <= 24) return true;
    return false;
  }

  walkChildren(parent: Node, depth: number): void {
    if (depth > this.maxDepth || this.budgetExceeded()) return;
    let prevElement: Element | null = null;
    for (const child of parent.childNodes) {
      if (this.budgetExceeded()) return;
      this.nodesVisited += 1;
      if (child.nodeType === 3) {
        const val = child.nodeValue;
        if (val) {
          this.pushText(val);
          if (val.trim().length > 0) prevElement = null;
        }
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        if (prevElement && this.shouldSeparateAdjacentInline(prevElement, childEl)) {
          this.pushText(' ');
        }
        this.walkElement(childEl, depth);
        prevElement = BLOCK_TAGS.has(childEl.localName) || childEl.localName === 'br' ? null : childEl;
      }
    }
  }
}

function buildCardSpansAndSentinels(lines: readonly BuiltLine[]): {
  readonly cardSpans: readonly DirectoryVerbatimCardSpan[];
  readonly headingSentinels: readonly DirectoryHeadingSentinel[];
} {
  const cardBounds = new Map<number, { startOffset: number; endOffset: number; firstLineIdx: number }>();
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line.cardId === undefined) continue;
    const existing = cardBounds.get(line.cardId);
    if (!existing) {
      cardBounds.set(line.cardId, {
        startOffset: line.startOffset,
        endOffset: line.endOffset,
        firstLineIdx: i,
      });
    } else {
      existing.endOffset = Math.max(existing.endOffset, line.endOffset);
    }
  }

  const cardSpans: DirectoryVerbatimCardSpan[] = [...cardBounds.entries()]
    .map(([cardId, b]) => ({
      cardId,
      startOffset: b.startOffset,
      endOffset: b.endOffset,
    }))
    .sort((a, b) => a.startOffset - b.startOffset);

  const sentinels: DirectoryHeadingSentinel[] = [];
  const emittedCardStarts = new Set<number>();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const cardInfo = line.cardId !== undefined ? cardBounds.get(line.cardId) : undefined;
    const isCardFirstLine = cardInfo !== undefined && cardInfo.firstLineIdx === i;

    if (line.headingSource) {
      const text = (line.headingText ?? line.text).trim();
      if (!text) continue;
      if (isCardFirstLine && line.cardId !== undefined) emittedCardStarts.add(line.cardId);
      sentinels.push({
        lineStart: line.startOffset,
        lineEnd: line.endOffset,
        text,
        nameKey: directoryNameKey(text),
        source: line.headingSource,
        ...(line.headingLevel !== undefined ? { headingLevel: line.headingLevel } : {}),
        ...(cardInfo && line.cardId !== undefined
          ? {
              cardId: line.cardId,
              cardStart: cardInfo.startOffset,
              cardEnd: cardInfo.endOffset,
            }
          : {}),
      });
    } else if (isCardFirstLine && line.cardId !== undefined && !emittedCardStarts.has(line.cardId)) {
      const text = line.text.trim();
      if (!text) continue;
      emittedCardStarts.add(line.cardId);
      sentinels.push({
        lineStart: line.startOffset,
        lineEnd: line.endOffset,
        text,
        nameKey: directoryNameKey(text),
        source: 'card_start',
        cardId: line.cardId,
        cardStart: cardInfo.startOffset,
        cardEnd: cardInfo.endOffset,
      });
    }
  }

  return { cardSpans, headingSentinels: sentinels };
}

function collectMemberStartOffsets(
  allSentinels: readonly DirectoryHeadingSentinel[],
  fullText: string,
): ReadonlySet<number> {
  // Repeating identical non-card heading_tag text (e.g. `<h4>Address</h4>`, `<h4>Website</h4>`
  // repeated across every member card) are structural field labels, not distinct members.
  const nonCardHeadingFreq = new Map<string, number>();
  for (const s of allSentinels) {
    if (s.cardId === undefined && s.source === 'heading_tag') {
      const key = s.text.trim().toLowerCase();
      if (key) nonCardHeadingFreq.set(key, (nonCardHeadingFreq.get(key) ?? 0) + 1);
    }
  }

  const starts = new Set<number>();
  const seenCardIds = new Set<number>();
  let prevNonCardStart = -1;
  let prevNonCardKey = '';

  for (const s of allSentinels) {
    if (s.cardId !== undefined) {
      if (seenCardIds.has(s.cardId)) continue;
      seenCardIds.add(s.cardId);
      starts.add(s.lineStart);
      continue;
    }
    const key = s.text.trim().toLowerCase();
    if (s.source === 'heading_tag' && (nonCardHeadingFreq.get(key) ?? 0) >= 3) {
      continue;
    }
    // Collapse immediately duplicated company headings (e.g. card header + modal title back-to-back)
    if (
      prevNonCardStart >= 0 &&
      key &&
      key === prevNonCardKey &&
      s.lineStart - prevNonCardStart <= s.text.length + 4 &&
      fullText.slice(prevNonCardStart, s.lineStart).trim().toLowerCase() === key
    ) {
      continue;
    }
    starts.add(s.lineStart);
    prevNonCardStart = s.lineStart;
    prevNonCardKey = key;
  }

  return starts;
}

function splitLinesIntoChunks(
  lines: readonly BuiltLine[],
  allSentinels: readonly DirectoryHeadingSentinel[],
  fullText: string,
  maxChunkChars: number,
  maxChunks: number,
  maxMembersPerChunk: number,
): { readonly chunks: readonly DirectoryVerbatimChunk[]; readonly chunksTruncated: boolean } {
  if (lines.length === 0 || !fullText) {
    return {
      chunks: [
        {
          index: 0,
          text: '',
          pageStartOffset: 0,
          pageEndOffset: 0,
          prependedHeaderChars: 0,
          headingSentinels: [],
        },
      ],
      chunksTruncated: false,
    };
  }

  const memberStartOffsets = collectMemberStartOffsets(allSentinels, fullText);
  if (fullText.length <= maxChunkChars && memberStartOffsets.size <= maxMembersPerChunk) {
    return {
      chunks: [
        {
          index: 0,
          text: fullText,
          pageStartOffset: 0,
          pageEndOffset: fullText.length,
          prependedHeaderChars: 0,
          headingSentinels: allSentinels,
        },
      ],
      chunksTruncated: false,
    };
  }

  const chunks: DirectoryVerbatimChunk[] = [];
  let lineIdx = 0;

  while (lineIdx < lines.length && chunks.length < maxChunks) {
    const chunkIndex = chunks.length;
    const firstLine = lines[lineIdx]!;
    const prependHeader =
      chunkIndex > 0 &&
      firstLine.tableHeader &&
      firstLine.text !== firstLine.tableHeader
        ? `${firstLine.tableHeader}\n`
        : '';
    const prefixLen = prependHeader.length;
    const bodyBudget = Math.max(512, maxChunkChars - prefixLen);
    const bodyStartOffset = firstLine.startOffset;

    let endLineIdx = lineIdx;
    let lastMemberCut = -1;
    let lastUnitCut = -1;
    let membersInChunk = 0;
    let stoppedOnMemberCap = false;

    while (endLineIdx < lines.length) {
      const candidate = lines[endLineIdx]!;
      const nextBodyLen = candidate.endOffset - bodyStartOffset;
      const isHeading = candidate.headingSource !== undefined;
      const isMemberStart = memberStartOffsets.has(candidate.startOffset);

      if (endLineIdx > lineIdx) {
        if (isMemberStart) lastMemberCut = endLineIdx;
        if (candidate.isUnitBoundary || isHeading || isMemberStart) lastUnitCut = endLineIdx;

        if (nextBodyLen > bodyBudget) break;
        if (isMemberStart && membersInChunk >= maxMembersPerChunk) {
          stoppedOnMemberCap = true;
          break;
        }
      }

      if (isMemberStart) membersInChunk += 1;
      endLineIdx += 1;
    }

    // Prefer cutting cleanly right before a member start when splitting mid-page;
    // on sentinel-sparse pages where the previous member heading is far back (<50% budget),
    // fall back to the nearest block/unit boundary so chunk capacity is not wasted.
    if (endLineIdx < lines.length && !stoppedOnMemberCap) {
      if (
        lastMemberCut > lineIdx &&
        lines[lastMemberCut - 1]!.endOffset - bodyStartOffset >= bodyBudget * 0.5
      ) {
        endLineIdx = lastMemberCut;
      } else if (lastUnitCut > lineIdx) {
        endLineIdx = lastUnitCut;
      }
    }
    if (endLineIdx === lineIdx) {
      endLineIdx = lineIdx + 1;
    }

    const lastLine = lines[endLineIdx - 1]!;
    const bodyEndOffset = lastLine.endOffset;
    const bodyText = fullText.slice(bodyStartOffset, bodyEndOffset);
    const chunkText = prependHeader + bodyText;

    const chunkSentinels: DirectoryHeadingSentinel[] = [];
    for (const sentinel of allSentinels) {
      if (sentinel.lineStart >= bodyStartOffset && sentinel.lineEnd <= bodyEndOffset) {
        const mappedCardStart =
          sentinel.cardStart !== undefined
            ? Math.max(prefixLen, sentinel.cardStart - bodyStartOffset + prefixLen)
            : undefined;
        const mappedCardEnd =
          sentinel.cardEnd !== undefined
            ? Math.min(chunkText.length, sentinel.cardEnd - bodyStartOffset + prefixLen)
            : undefined;
        chunkSentinels.push({
          lineStart: sentinel.lineStart - bodyStartOffset + prefixLen,
          lineEnd: sentinel.lineEnd - bodyStartOffset + prefixLen,
          text: sentinel.text,
          nameKey: sentinel.nameKey,
          source: sentinel.source,
          ...(sentinel.headingLevel !== undefined ? { headingLevel: sentinel.headingLevel } : {}),
          ...(sentinel.cardId !== undefined &&
          mappedCardStart !== undefined &&
          mappedCardEnd !== undefined &&
          mappedCardEnd > mappedCardStart
            ? {
                cardId: sentinel.cardId,
                cardStart: mappedCardStart,
                cardEnd: mappedCardEnd,
              }
            : {}),
        });
      }
    }

    chunks.push({
      index: chunkIndex,
      text: chunkText,
      pageStartOffset: bodyStartOffset,
      pageEndOffset: bodyEndOffset,
      prependedHeaderChars: prefixLen,
      headingSentinels: chunkSentinels,
    });

    lineIdx = endLineIdx;
  }

  return {
    chunks,
    chunksTruncated: lineIdx < lines.length,
  };
}

function resolveDocumentBody(doc: Document): Element | null {
  // linkedom synthesizes an empty placeholder <body> before the real <body> when
  // malformed markup (e.g. a stray <meta> inside <html> before <head>) precedes <head>.
  const candidates: Element[] = [];
  const seen = new Set<Element>();
  const add = (el: Element | null | undefined) => {
    if (!el || seen.has(el)) return;
    seen.add(el);
    candidates.push(el);
  };

  add(doc.body);
  const root = doc.documentElement;
  if (root) {
    for (const child of root.children) {
      if (child.localName === 'body') add(child);
    }
  }
  for (const el of Array.from(doc.querySelectorAll('body'))) {
    add(el);
  }

  let best: Element | null = null;
  let bestScore = -1;
  for (const cand of candidates) {
    const score = (cand.textContent ?? '').trim().length + cand.childNodes.length * 4;
    if (score > bestScore) {
      bestScore = score;
      best = cand;
    }
  }
  if (best && bestScore > 0) return best;
  return root ?? best;
}

/**
 * Serialize an already-parsed DOM `Document` into verbatim directory text `T`
 * plus secretariat exclusions, structural heading sentinels, and safe chunks.
 */
export function extractDirectoryVerbatimTextFromDocument(
  document: Document,
  options: DirectoryVerbatimTextOptions,
): DirectoryVerbatimPageResult {
  const maxChars = Math.max(1_024, options.maxChars ?? DEFAULT_VERBATIM_MAX_CHARS);
  const maxChunkChars = Math.max(1_024, options.maxChunkChars ?? DEFAULT_VERBATIM_MAX_CHUNK_CHARS);
  const maxChunks = Math.max(1, options.maxChunks ?? DEFAULT_VERBATIM_MAX_CHUNKS);
  const maxMembersPerChunk = Math.max(
    1,
    options.maxEstimatedMembersPerChunk ?? DEFAULT_VERBATIM_MAX_ESTIMATED_MEMBERS_PER_CHUNK,
  );
  const maxDomNodes = Math.max(1_000, options.maxDomNodes ?? DEFAULT_VERBATIM_MAX_DOM_NODES);
  const maxDepth = Math.max(16, options.maxDepth ?? DEFAULT_VERBATIM_MAX_DEPTH);

  const sourceDirectoryDomain = normalizeDomain(options.pageUrl) ?? '';
  const catalogEntry = sourceDirectoryDomain
    ? findAssociationDirectoryByDomain(sourceDirectoryDomain)
    : undefined;
  const catalogSingleCountry =
    catalogEntry && !catalogEntry.internationalMembers ? catalogEntry.countryIso : undefined;
  const pageTldCountryHint = inferTldCountryHint(options.pageUrl);
  const pageLangHint =
    (document.documentElement?.getAttribute('lang') ?? '').trim() || undefined;

  const workDoc = options.mutateDocument
    ? document
    : (document.cloneNode(true) as Document);

  const resolvedBody = resolveDocumentBody(workDoc);
  const needsBodyOverride = Boolean(
    resolvedBody &&
      resolvedBody.localName === 'body' &&
      workDoc.body !== resolvedBody,
  );
  if (needsBodyOverride && resolvedBody) {
    Object.defineProperty(workDoc, 'body', {
      value: resolvedBody,
      configurable: true,
    });
  }

  const cfBeforeCount = workDoc.querySelectorAll(
    '[data-cfemail], a[href*="/cdn-cgi/l/email-protection#"]',
  ).length;

  let restoredEmails: readonly string[];
  try {
    // Run shared local email deobfuscation in-place (rawHtml: '' avoids page-tail dump
    // while executing CF, CSS/RTL/decoys/pseudo/data-attrs, WP/TYPO3/Joomla/SpamSpan,
    // and inline <script> in-place restoration).
    restoredEmails = restoreObfuscatedEmailsInDocument(workDoc, { rawHtml: '' });
  } finally {
    if (needsBodyOverride) {
      delete (workDoc as unknown as { body?: unknown }).body;
    }
  }

  const cfAfterCount = workDoc.querySelectorAll(
    '[data-cfemail], a[href*="/cdn-cgi/l/email-protection#"]',
  ).length;
  const cfRestoredCount = Math.max(0, cfBeforeCount - cfAfterCount);

  const body = resolvedBody ?? workDoc.body ?? workDoc.documentElement;
  if (!body) {
    const emptySecretariat = buildSecretariatExclusions(
      [],
      options.pageUrl,
      catalogSingleCountry,
      pageTldCountryHint,
      pageLangHint,
    );
    return {
      pageUrl: options.pageUrl,
      sourceDirectoryDomain,
      catalogSingleCountry,
      pageLangHint,
      pageTldCountryHint,
      text: '',
      truncated: false,
      chunks: [
        {
          index: 0,
          text: '',
          pageStartOffset: 0,
          pageEndOffset: 0,
          prependedHeaderChars: 0,
          headingSentinels: [],
        },
      ],
      chunksTruncated: false,
      headingSentinels: [],
      cardSpans: [],
      secretariat: emptySecretariat,
      deobfuscatedEmailCount: Math.max(restoredEmails.length, cfRestoredCount),
      stats: {
        rawDomNodesVisited: 0,
        removedTopLevelChromeCount: 0,
        lineCount: 0,
        charLength: 0,
      },
    };
  }

  // First detect repeating DOM member-card containers so card-level <header>/<footer> elements
  // are protected from top-level chrome stripping (S-3) and verifier receives hard card bounds (B-2).
  const { cardElementIds, protectedByCard } = identifyCardContainers(
    body,
    options.pageUrl,
    sourceDirectoryDomain,
    maxDomNodes,
    maxDepth,
  );

  // Identify top-level non-repeating chrome and extract secretariat fingerprints before stripping.
  const { removedSet, secretariatElements } = collectRemovableChromeElements(
    body,
    options.pageUrl,
    sourceDirectoryDomain,
    protectedByCard,
  );
  const secretariat = buildSecretariatExclusions(
    secretariatElements,
    options.pageUrl,
    catalogSingleCountry,
    pageTldCountryHint,
    pageLangHint,
  );

  const builder = new VerbatimLineBuilder(
    options.pageUrl,
    maxChars,
    maxDomNodes,
    maxDepth,
    removedSet,
    cardElementIds,
    cardElementIds.size + 1,
  );
  builder.walkChildren(body, 0);
  builder.flushLine();

  const text = builder.lines.map((l) => l.text).join('\n');
  const { cardSpans, headingSentinels } = buildCardSpansAndSentinels(builder.lines);
  const { chunks, chunksTruncated } = splitLinesIntoChunks(
    builder.lines,
    headingSentinels,
    text,
    maxChunkChars,
    maxChunks,
    maxMembersPerChunk,
  );

  return {
    pageUrl: options.pageUrl,
    sourceDirectoryDomain,
    catalogSingleCountry,
    pageLangHint,
    pageTldCountryHint,
    text,
    truncated: builder.truncated,
    chunks,
    chunksTruncated,
    headingSentinels,
    cardSpans,
    secretariat,
    deobfuscatedEmailCount:
      Math.max(restoredEmails.length, cfRestoredCount) + builder.inlineDeobfuscatedCount,
    stats: {
      rawDomNodesVisited: builder.rawDomNodesVisited,
      removedTopLevelChromeCount: removedSet.size,
      lineCount: builder.lines.length,
      charLength: text.length,
    },
  };
}

/**
 * Parse raw HTML once and produce verbatim directory text `T`, secretariat exclusions,
 * heading sentinels, and chunk slices.
 */
export function extractDirectoryVerbatimTextFromHtml(
  html: string,
  options: DirectoryVerbatimTextOptions,
): DirectoryVerbatimPageResult {
  const maxHtmlChars = Math.max(4_096, options.maxHtmlChars ?? DEFAULT_VERBATIM_MAX_HTML_CHARS);
  const boundedHtml = html.length > maxHtmlChars ? html.slice(0, maxHtmlChars) : html;
  const { document } = parseHTML(boundedHtml);
  return extractDirectoryVerbatimTextFromDocument(document as unknown as Document, {
    ...options,
    mutateDocument: true,
  });
}
