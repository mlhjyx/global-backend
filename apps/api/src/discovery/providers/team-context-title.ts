import { stripCookieBoilerplateText, stripCookieConsentOverlays } from '../../shared-facts';
import { classifyContactBuyingRole } from '../../enrichment/buying-committee';
import { looksLikeOrganizationName } from './contact-extraction';
import { companyMatchLevel, foldRoleText, hasRoleEvidence } from './social-role-lexicon';

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  nbsp: ' ',
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  ndash: '–',
  mdash: '—',
  middot: '·',
});

function decodeEntitiesOnce(input: string): string {
  return input.replace(/&(?:([a-z]+)|#(\d+)|#x([0-9a-f]+));/giu, (match, name?: string, dec?: string, hex?: string) => {
    if (name) return NAMED_ENTITIES[name.toLowerCase()] ?? match;
    const code = dec ? Number.parseInt(dec, 10) : hex ? Number.parseInt(hex, 16) : Number.NaN;
    return Number.isInteger(code) && code >= 32 && code <= 0x10ffff ? String.fromCodePoint(code) : ' ';
  });
}

function foldForSearch(text: string): string {
  return text
    .toLowerCase()
    .replace(/ß/gu, 'ss')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const GENERIC_NON_ROLE_HEADING_RE =
  /^(?:unser\s+team|our\s+team|the\s+team|team|(?:ihr[er]?|unser[er]?|your|our)?\s*ansprechpartner(?:in|innen)?|kontakt(?:e|personen?|formular|daten)?|contact(?:\s+us|\s+persons?|\s+form|\s+details)?|contatti|contacto|über\s+uns|ueber\s+uns|about(?:\s+us)?|unternehmen|company|chi\s+siamo|impressum|imprint|mitarbeiter(?:innen)?|people|staff|home|startseite|karriere|careers?|jobs?|aktuelles|news|standorte|locations?|referenzen|kundenstimmen|testimonials?|case\s+studies|produkte|products|service|services)$/iu;

const SECTION_ROLE_HEADING_RE =
  /\b(?:geschäftsführung|geschaeftsfuehrung|geschäftsleitung|geschaeftsleitung|vorstand|management|leadership|executive(?:\s+board|\s+team)?|board\s+of\s+directors|managing\s+directors?|vertrieb|sales|commercial|commerciale|vendite|ventas|verkoop|einkauf|beschaffung|procurement|purchasing|supply\s+chain|sourcing|acquisti|achats|compras|inkoop|technik|technische\s+leitung|engineering|technical|r&d|entwicklung|projektentwicklung|project\s+development|projektleitung|project\s+management|operations|betrieb|produktion|production|logistik|logistics|finanzen|finance|controlling|marketing|business\s+development|key\s+account|export|import|international\s+sales|prokura|direktion|direction|direzione|dirección)\b/iu;

const NON_TITLE_LINE_RE =
  /(?:@|https?:\/\/|www\.|mailto:|tel:|^\+?\d[\d\s()./-]{5,}$|[§„“”«»"!?]|i\.?\s*s\.?\s*d\.?|\b(?:mstv|tmg|rstv|mdstv|ddg|verantwortlich|inhaltlich|vertreten\s+durch|registergericht|amtsgericht|handelsregister|tel\.?|telefon|phone|fax|mobil|mobile|e-?mail|kontaktieren|nachricht\s+senden|e-?mail\s+senden|mehr\s+erfahren|read\s+more|learn\s+more|view\s+profile|see\s+more|zurück|back\s+to|straße|strasse|str\.\s*\d|\b\d{5}\s+[A-ZÄÖÜ]))/iu;

const LINKEDIN_BOILERPLATE_RE =
  /\b(?:linkedin|xing|view\s+(?:[^\s\n]{1,24}\s+){0,3}profile|see\s+the\s+complete\s+profile|join\s+to\s+(?:view|connect)|connections?|followers?|mutual\s+connections?|sign\s+in|log\s+in|experience\s+·|education:|ausbildung:|location:|standort:)\b/iu;

const PREVIOUS_ROLE_RE =
  /\b(?:former(?:ly)?|previously|ex[-\s]|ehemalig\p{L}*|ancien(?:ne)?|precedentemente|retired)\b/iu;

/** Reuses the existing title-level previous-role marker (for non-model fallback only, never bio prose). */
export function isPreviousRoleTitleText(raw: string | undefined): boolean {
  return Boolean(raw && PREVIOUS_ROLE_RE.test(raw));
}

const EMPLOYER_PREPOSITION_RE = /\s+(?:@|at|bei|chez|presso|en|in\s+der|der|des)\s+/iu;
const TRAILING_DATE_RANGE_RE = /\((?:\d{4}\s*[-–—]\s*(?:\d{4}|present|heute|now|aktuell)|\d{4})\)$/iu;

const SKIP_BLOCK_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'svg',
  'template',
  'nav',
  'header',
  'footer',
]);

const HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'h4']);

const BLOCK_NEWLINE_TAGS = new Set([
  'br',
  'div',
  'section',
  'article',
  'aside',
  'main',
  'li',
  'ul',
  'ol',
  'p',
  'tr',
  'td',
  'th',
  'dt',
  'dd',
  'h5',
  'h6',
  'figcaption',
  'figure',
  'address',
  'blockquote',
]);

function isAsciiTagChar(code: number): boolean {
  return (
    (code >= 97 && code <= 122) || // a-z
    (code >= 65 && code <= 90) || // A-Z
    (code >= 48 && code <= 57) // 0-9
  );
}

function isTagDelimiter(ch: string | undefined): boolean {
  return ch === undefined || ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r';
}

function findClosingTagEnd(lower: string, tagName: string, fromIndex: number): { start: number; end: number } | null {
  const needle = `</${tagName}`;
  let pos = fromIndex;
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos);
    if (idx === -1) return null;
    const after = lower[idx + needle.length];
    if (isTagDelimiter(after)) {
      const gt = lower.indexOf('>', idx + needle.length);
      return { start: idx, end: gt === -1 ? lower.length : gt + 1 };
    }
    pos = idx + needle.length;
  }
  return null;
}

function stripTagsLinear(fragment: string): string {
  const out: string[] = [];
  let cursor = 0;
  while (cursor < fragment.length) {
    const lt = fragment.indexOf('<', cursor);
    if (lt === -1) {
      out.push(fragment.slice(cursor));
      break;
    }
    if (lt > cursor) out.push(fragment.slice(cursor, lt));
    const gt = fragment.indexOf('>', lt + 1);
    if (gt === -1) break;
    out.push(' ');
    cursor = gt + 1;
  }
  return out.join('');
}

function extractBodySliceLinear(html: string): string {
  const lower = html.toLowerCase();
  let pos = 0;
  while (pos < lower.length) {
    const start = lower.indexOf('<body', pos);
    if (start === -1) return html;
    const after = lower[start + 5];
    if (isTagDelimiter(after)) {
      const openEnd = lower.indexOf('>', start + 5);
      if (openEnd === -1) return html;
      const close = findClosingTagEnd(lower, 'body', openEnd + 1);
      return close ? html.slice(openEnd + 1, close.start) : html.slice(openEnd + 1);
    }
    pos = start + 5;
  }
  return html;
}

function trimEdgeChars(input: string, leadingChars: string, trailingChars: string): string {
  let start = 0;
  let end = input.length;
  while (start < end && (input[start]! <= ' ' || leadingChars.includes(input[start]!))) {
    start += 1;
  }
  while (end > start && (input[end - 1]! <= ' ' || trailingChars.includes(input[end - 1]!))) {
    end -= 1;
  }
  return input.slice(start, end);
}

/**
 * Extracts structured visible text from a company team / management / contact HTML page
 * in linear O(n) time while preserving `<h1>..<h4>` section headings (`## Heading`) and
 * card/block line breaks so both LLM extraction and deterministic fallback retain section
 * and card subtitle context.
 */
export function extractStructuredTeamPageText(html: string): string {
  if (!html) return '';
  const bodyHtml = extractBodySliceLinear(html);
  const withoutOverlays = stripCookieConsentOverlays(bodyHtml);
  const lower = withoutOverlays.toLowerCase();
  const out: string[] = [];
  let cursor = 0;

  while (cursor < withoutOverlays.length) {
    const lt = withoutOverlays.indexOf('<', cursor);
    if (lt === -1) {
      out.push(withoutOverlays.slice(cursor));
      break;
    }
    if (lt > cursor) {
      out.push(withoutOverlays.slice(cursor, lt));
    }

    if (withoutOverlays.startsWith('<!--', lt)) {
      const commentEnd = withoutOverlays.indexOf('-->', lt + 4);
      out.push(' ');
      cursor = commentEnd === -1 ? withoutOverlays.length : commentEnd + 3;
      continue;
    }

    const gt = withoutOverlays.indexOf('>', lt + 1);
    if (gt === -1) {
      break;
    }

    let nameStart = lt + 1;
    let isClosing = false;
    if (withoutOverlays[nameStart] === '/') {
      isClosing = true;
      nameStart += 1;
    }
    let nameEnd = nameStart;
    while (nameEnd < gt && isAsciiTagChar(withoutOverlays.charCodeAt(nameEnd))) {
      nameEnd += 1;
    }
    const tagName = lower.slice(nameStart, nameEnd);
    const isSelfClosing = gt > lt + 1 && withoutOverlays[gt - 1] === '/';

    if (!isClosing && !isSelfClosing && SKIP_BLOCK_TAGS.has(tagName)) {
      const close = findClosingTagEnd(lower, tagName, gt + 1);
      out.push(' ');
      cursor = close ? close.end : withoutOverlays.length;
      continue;
    }

    if (!isClosing && !isSelfClosing && HEADING_TAGS.has(tagName)) {
      const close = findClosingTagEnd(lower, tagName, gt + 1);
      const inner = close ? withoutOverlays.slice(gt + 1, close.start) : withoutOverlays.slice(gt + 1);
      const heading = decodeEntitiesOnce(stripTagsLinear(inner))
        .replace(/\s+/gu, ' ')
        .trim();
      out.push(heading ? `\n## ${heading}\n` : '\n');
      cursor = close ? close.end : withoutOverlays.length;
      continue;
    }

    if (BLOCK_NEWLINE_TAGS.has(tagName)) {
      out.push('\n');
    } else {
      out.push(' ');
    }
    cursor = gt + 1;
  }

  const lines = decodeEntitiesOnce(out.join(''))
    .split(/\r?\n/u)
    .map((line) => stripCookieBoilerplateText(line).replace(/\s+/gu, ' ').trim())
    .filter((line) => line.length > 0);

  return lines.join('\n').trim();
}

function isJustCompanyName(candidate: string, company?: { name?: string; domain?: string }): boolean {
  const trimmed = candidate.trim();
  if (!trimmed) return true;
  if (classifyContactBuyingRole(trimmed).track !== 'other') return false;
  if (SECTION_ROLE_HEADING_RE.test(trimmed)) return false;
  if (company?.name) {
    const foldedCand = foldForSearch(trimmed);
    const foldedCompany = foldForSearch(company.name);
    if (foldedCand && foldedCompany && (foldedCand === foldedCompany || foldedCompany.startsWith(`${foldedCand} `))) {
      return true;
    }
    if (companyMatchLevel(trimmed, { name: company.name, domain: company.domain }) === 'distinctive') {
      return !hasRoleEvidence(trimmed, '', { name: company.name, domain: company.domain });
    }
  }
  return looksLikeOrganizationName(trimmed);
}

function isPlausibleRoleText(
  raw: string,
  company?: { name?: string; domain?: string },
): boolean {
  const cleaned = raw.replace(/^#+\s*/u, '').trim();
  if (cleaned.length < 3 || cleaned.length > 90) return false;
  if (GENERIC_NON_ROLE_HEADING_RE.test(cleaned)) return false;
  if (NON_TITLE_LINE_RE.test(cleaned)) return false;
  if (isJustCompanyName(cleaned, company)) return false;
  if (classifyContactBuyingRole(cleaned).track !== 'other') return true;
  if (SECTION_ROLE_HEADING_RE.test(cleaned)) return true;
  return hasRoleEvidence(cleaned, '', { name: company?.name ?? '', domain: company?.domain });
}

function lineContainsFullName(line: string, fullName: string): boolean {
  const nameTokens = foldForSearch(fullName)
    .split(' ')
    .filter((token) => token.length >= 2);
  if (nameTokens.length < 2) return false;
  const hay = ` ${foldForSearch(line)} `;
  return nameTokens.every((token) => hay.includes(` ${token} `));
}

function extractInlineTitleFromLine(
  line: string,
  fullName: string,
  company?: { name?: string; domain?: string },
): string | undefined {
  const plain = line.replace(/^#+\s*/u, '').trim();
  // Pattern 1: "Role: Full Name" or "Geschäftsführung: Max Mustermann"
  const colonIdx = plain.indexOf(':');
  if (colonIdx > 2 && colonIdx < 60) {
    const left = plain.slice(0, colonIdx).trim();
    const right = plain.slice(colonIdx + 1).trim();
    if (lineContainsFullName(right, fullName) && isPlausibleRoleText(left, company)) {
      return left;
    }
    if (lineContainsFullName(left, fullName) && isPlausibleRoleText(right, company)) {
      return right;
    }
  }
  // Pattern 2: "Full Name – Title" / "Full Name | Title" / "Full Name, Title"
  const parts = plain
    .split(/\s*[|·]\s*|\s+[–—-]\s+|,\s+/u)
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length >= 2) {
    for (const part of parts) {
      if (lineContainsFullName(part, fullName)) continue;
      if (isPlausibleRoleText(part, company)) return part;
    }
  }
  return undefined;
}

function extractNearestSectionHeading(
  lines: readonly string[],
  personIndex: number,
  company?: { name?: string; domain?: string },
): string | undefined {
  const start = Math.max(0, personIndex - 20);
  let fallbackPlainHeading: string | undefined;

  for (let i = personIndex - 1; i >= start; i -= 1) {
    const line = lines[i]!;
    const isMarkdownHeading = /^#{1,4}\s+/u.test(line);
    const cleaned = line.replace(/^#+\s*/u, '').replace(/[:：]\s*$/u, '').trim();
    if (!cleaned || cleaned.length > 80) continue;
    if (GENERIC_NON_ROLE_HEADING_RE.test(cleaned)) {
      continue;
    }
    if (isMarkdownHeading) {
      if (isPlausibleRoleText(cleaned, company)) return cleaned;
      // Non-role markdown heading (e.g. "## Imprint" or "## Products") stops section inheritance.
      return undefined;
    }
    // Plain-text standalone section heading (e.g. "Vertrieb" / "Einkauf:" in plain text without <h2>):
    // must be <= 2 words and NOT directly below a person/contact line (avoid sibling card subtitle bleed).
    if (
      !fallbackPlainHeading &&
      cleaned.split(/\s+/u).length <= 2 &&
      SECTION_ROLE_HEADING_RE.test(cleaned) &&
      !NON_TITLE_LINE_RE.test(cleaned) &&
      !isJustCompanyName(cleaned, company)
    ) {
      const above = lines[i - 1];
      const looksLikeCardSubtitle = Boolean(above && !/^#{1,4}\s+/u.test(above) && !NON_TITLE_LINE_RE.test(above) && above.split(/\s+/u).length >= 2 && above.split(/\s+/u).length <= 4);
      if (!looksLikeCardSubtitle) {
        fallbackPlainHeading = cleaned;
      }
    }
  }
  return fallbackPlainHeading;
}

/**
 * Infers a contact's job title / department from surrounding DOM card subtitle or nearest
 * preceding section heading (`## Vertrieb`, `## Einkauf`, `## Geschäftsführung`, `## Procurement`, `## Sales`)
 * when extraction returns a person without a `title`.
 */
export function inferTitleFromPageContext(
  fullName: string,
  pageText: string,
  company?: { name?: string; domain?: string },
): string | undefined {
  if (!fullName?.trim() || !pageText?.trim()) return undefined;
  const lines = pageText
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  if (lines.length === 0) return undefined;

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (!lineContainsFullName(line, fullName)) continue;

    // 1) Same-line inline role (e.g. "Max Mustermann – Vertriebsleiter" or "Einkauf: Max Mustermann")
    const inline = extractInlineTitleFromLine(line, fullName, company);
    if (inline) return inline;

    // 2) Immediate card subtitle (next 1-2 lines before a heading or another person/contact field)
    for (let offset = 1; offset <= 2; offset += 1) {
      const next = lines[i + offset];
      if (!next || /^#{1,4}\s+/u.test(next)) break;
      if (isPlausibleRoleText(next, company)) return next;
      if (NON_TITLE_LINE_RE.test(next)) break;
    }

    // 3) Preceding card subtitle line right above the name
    const prev = lines[i - 1];
    if (prev && !/^#{1,4}\s+/u.test(prev) && isPlausibleRoleText(prev, company)) {
      return prev;
    }

    // 4) Nearest preceding department/management section heading (`## Vertrieb`, `## Einkauf`, etc.)
    const heading = extractNearestSectionHeading(lines, i, company);
    if (heading) return heading;
  }

  return undefined;
}

function cleanLinkedInRoleCandidate(
  raw: string,
  company: { name: string; domain?: string },
  options: { readonly requireRoleSignal: boolean },
): string | undefined {
  let text = trimEdgeChars(
    trimContactTitleMarkup(raw).replace(TRAILING_DATE_RANGE_RE, '').trim(),
    '•·|–—-:,;("\'',
    '•·|–—-:,;)"\'',
  )
    .replace(/\s+/gu, ' ')
    .trim();
  if (!text || text.length < 2 || text.length > 110) return undefined;
  if (PREVIOUS_ROLE_RE.test(text)) return undefined;
  if (LINKEDIN_BOILERPLATE_RE.test(text)) return undefined;
  if (NON_TITLE_LINE_RE.test(text)) return undefined;

  // Strip trailing "at / bei / @ / chez / presso <Company>" when employer matches target company.
  const prepMatch = EMPLOYER_PREPOSITION_RE.exec(text);
  if (prepMatch && prepMatch.index > 1) {
    const rolePart = text.slice(0, prepMatch.index).trim();
    const employerPart = text.slice(prepMatch.index + prepMatch[0].length).trim();
    if (
      rolePart.length >= 2 &&
      employerPart &&
      companyMatchLevel(employerPart, company) !== 'none'
    ) {
      text = rolePart;
    }
  }

  if (!text || text.length < 2 || text.length > 95) return undefined;
  if (isJustCompanyName(text, company)) return undefined;
  if (GENERIC_NON_ROLE_HEADING_RE.test(text)) return undefined;

  if (options.requireRoleSignal) {
    const hasSignal =
      classifyContactBuyingRole(text).track !== 'other' ||
      SECTION_ROLE_HEADING_RE.test(text) ||
      hasRoleEvidence(text, '', company);
    if (!hasSignal) return undefined;
  }
  return text;
}

function stripLeadingPersonName(clause: string, personNames: readonly string[]): string {
  const trimmed = trimContactTitleMarkup(clause);
  const words = Array.from(trimmed.matchAll(/[\p{L}\p{M}\p{N}]+/gu));
  const foldedWords = words.map(([word]) => foldRoleText(word));
  const names = personNames.map(foldRoleText).filter(Boolean).sort((a, b) => b.length - a.length);
  for (const name of names) {
    const parts = name.split(' ');
    if (!parts.every((part, i) => part === foldedWords[i])) continue;
    const last = words[parts.length - 1]!;
    const remainder = trimContactTitleMarkup(trimmed.slice(last.index + last[0].length));
    if (remainder && hasRoleEvidence(remainder, '', { name: '' })) return remainder;
  }
  // Earlier writers could leave a lowercase suffix of the person's name in front of the role.
  const legacy = /^([a-z]{1,3})\s+(?=\p{Lu})(.+)$/u.exec(trimmed);
  if (legacy && names.some((name) => name.split(' ').some((part) =>
    part.length > legacy[1].length && part.endsWith(legacy[1]),
  )) && hasRoleEvidence(legacy[2], '', { name: '' })) return legacy[2];
  return trimmed;
}

function trimContactTitleMarkup(raw: string): string {
  return trimEdgeChars(raw, '•·|–—-:,;("#*_>', '•·|–—-:,;)"#*_>')
    .replace(/^(?:experience|berufserfahrung|current|aktuell|role|title|position|funktion)(?:\s*[:：]\s*|\s+#+\s*)/iu, '')
    .replace(/#+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function cleanDiscoveredContactTitle(
  raw: string | null | undefined,
  fullName: string,
): string | undefined {
  return raw ? stripLeadingPersonName(raw, [fullName]) || undefined : undefined;
}

/**
 * Extracts a clean job title from LinkedIn/XING search headline segments and snippet/highlights:
 * handles `"Name - Title at Company"`, `"Name | Title | Company"`, `"Name · Title"`,
 * `"Title at/bei/@ Company"`, and `"Experience: Title · Company"`, while ignoring company-only
 * segments and previous-employment clauses (`Former`, `Previously`, `Ex-`).
 */
export function extractSocialProfileTitle(input: {
  readonly headlineSegments: readonly string[];
  readonly personNames: readonly string[];
  readonly snippet?: string;
  readonly highlights?: readonly string[];
  readonly company: { name: string; domain?: string };
}): string | undefined {
  const { headlineSegments, personNames, snippet, highlights, company } = input;

  // 1) Headline segments after the person's name (segments[1..]), preferring role-bearing segments
  const tailSegments = headlineSegments.slice(1);
  for (const segment of tailSegments) {
    const roleMatch = cleanLinkedInRoleCandidate(segment, company, { requireRoleSignal: true });
    if (roleMatch) return roleMatch;
  }
  for (const segment of tailSegments) {
    const clean = cleanLinkedInRoleCandidate(segment, company, { requireRoleSignal: false });
    if (clean) return clean;
  }

  // 2) Fallback to snippet & highlights when headline was `"Name | LinkedIn"` or `"Name - Company | LinkedIn"`
  const contextTexts = [snippet ?? '', ...(highlights ?? [])]
    .map((part) => part.trim())
    .filter(Boolean);

  for (const block of contextTexts) {
    const clauses = block
      .split(/\r?\n|\s*[|·•]\s*|\s+[–—-]\s+|(?<=[.!?])\s+/u)
      .map((c) => c.trim())
      .filter(Boolean);

    for (const rawClause of clauses) {
      if (PREVIOUS_ROLE_RE.test(rawClause)) continue;

      // Sub-clauses split by comma/semicolon (e.g. "Procurement Director at Valleverde, previously at Altacrest")
      const subClauses = rawClause.split(/[;,]\s+/u).map((s) => s.trim()).filter(Boolean);
      for (const sub of subClauses) {
        if (PREVIOUS_ROLE_RE.test(sub)) continue;

        // Strip label prefixes like "Experience: ", "Current: ", "Title: ", "Position: "
        const unlabeled = sub
          .replace(/^(?:experience|berufserfahrung|current|aktuell|role|title|position|funktion)\s*[:：]\s*/iu, '')
          .trim();
        const withoutName = stripLeadingPersonName(unlabeled, personNames);
        const extracted = cleanLinkedInRoleCandidate(withoutName, company, {
          requireRoleSignal: true,
        });
        if (extracted) return extracted;
      }
    }
  }

  return undefined;
}
