import { createHash } from 'node:crypto';
import { parseHTML } from 'linkedom';
import { cleanEmail } from '../../acquisition/clean';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { classifyContactBuyingRole } from '../../enrichment/buying-committee';
import { parseSourcePublishedAt } from '../contact-provenance';
import {
  buildDomDeobfuscationContext,
  decodeObfuscatedEmails,
  extractDeobfuscatedEmailsFromHtml,
  restoreCfEmailsInDocument,
  restoreCssAndDomEmailsInContainer,
} from '../email-deobfuscation';
import { MAX_HTML_SCAN_CHARS, safeDecodeURIComponent } from '../email-deobfuscation-primitives';
import { normEvalName } from '../page-person-contact-verifier';

const SNAPSHOT_MAX_HTML_CHARS = Math.max(MAX_HTML_SCAN_CHARS, 3_000_000);
const SNAPSHOT_CACHE_MAX_ENTRIES = 4;
const EMAIL_IN_TEXT_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;
const OBFUSCATED_EMAIL_IN_TEXT_RE =
  /[a-z0-9._%+-]+\s*(?:\(\s*at\s*\)|\[\s*at\s*\]|\{\s*at\s*\})\s*[a-z0-9.-]+(?:\s*(?:\(\s*dot\s*\)|\[\s*dot\s*\])\s*[a-z0-9.-]+|\.[a-z]{2,})+/giu;

function stripEmailsFromText(raw: string): string {
  return raw.replace(EMAIL_IN_TEXT_RE, ' ').replace(OBFUSCATED_EMAIL_IN_TEXT_RE, ' ');
}

const SKIP_TAGS = new Set([
  'SCRIPT', 'STYLE', 'TEMPLATE', 'NOSCRIPT', 'SVG', 'IFRAME',
  'CANVAS', 'OBJECT', 'EMBED', 'AUDIO', 'VIDEO', 'SELECT', 'OPTION',
]);
const CARD_BREAK_TAGS = new Set([
  'ARTICLE', 'LI', 'TR', 'SECTION', 'ASIDE', 'FOOTER', 'HEADER', 'NAV', 'BLOCKQUOTE',
]);
const LINE_BREAK_TAGS = new Set([
  'P', 'DIV', 'BR', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6',
  'DT', 'DD', 'ADDRESS', 'FIGCAPTION', 'FIGURE', 'UL', 'OL',
  'TABLE', 'THEAD', 'TBODY', 'TFOOT',
]);
const HEADING_TAGS = new Set(['H1', 'H2', 'H3', 'H4', 'H5', 'H6']);
const CELL_TAGS = new Set(['TD', 'TH']);
const INLINE_LINE_SEP_TAGS = new Set([
  'BR', 'P', 'H1', 'H2', 'H3', 'H4', 'H5', 'H6', 'LI', 'TD', 'TH', 'DT', 'DD', 'TR', 'DIV',
]);
const BLOCK_CANDIDATE_TAGS = new Set([
  'ARTICLE', 'TR', 'TD', 'TH', 'LI', 'DD', 'SECTION', 'DIV', 'P', 'ADDRESS', 'BLOCKQUOTE',
]);
const STOP_CARD_WALK_TAGS = new Set(['BODY', 'HTML', 'MAIN', 'TABLE', 'TBODY', 'THEAD', 'TFOOT']);
const ALLOWED_EMAIL_CARD_TAGS = new Set([
  'ARTICLE', 'LI', 'TR', 'TD', 'TH', 'DIV', 'SECTION', 'P', 'DD', 'ADDRESS', 'FIGCAPTION', 'BLOCKQUOTE', 'UL',
]);
const TIGHT_MULTI_EMAIL_TAGS = new Set(['ARTICLE', 'LI', 'TR', 'TD', 'DIV', 'P', 'DD']);

const DOM_EXPLICIT_OBF_HINT_RE =
  /(?:bidi-override|<bdo\b|__eae_r13|__eae_cssd|\bspamspan\b|data-user\s*=|data-domain\s*=|data-local\s*=|data-mail-user\s*=|data-email-user\s*=|data-email\s*=|data-mail\s*=|data-mailto\s*=)/iu;
const DOM_STYLE_PSEUDO_HINT_RE =
  /::?(?:before|after)[^{]{0,200}\{[^}]{0,400}content\s*:\s*[^;]{0,200}(?:attr\(|@|\\0*40)/iu;
const DOM_HIDDEN_NEAR_AT_RE =
  /(?:(?:display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|\bd-none\b|<!--)[^<]{0,80}(?:<\/[a-z]{1,12}>)?(?:<[a-z]{1,12}\b[^<>]{0,80}>)?[^<]{0,40}@|@[^<]{0,64}(?:<\/[a-z]{1,12}>)?<(?:span|i|b|em|strong|small|font|s|u|sup|sub|abbr|bdi|del|ins|mark|label)\b[^<>]{0,160}(?:display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|\bd-none\b)|@[^<]{0,64}<!--)/iu;
const PROCUREMENT_HREF_RE =
  /(?:supplier|vendor|lieferant|fornitor|fournisseur|procurement|purchasing|einkauf|acquist|achat|tender|ausschreib|rfq|rfp|bidding|portal|qualification|requir|form|contact|kontakt|contatt|linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/|wa\.me\/|whatsapp)/iu;

const PURE_CONTACT_LABEL_RE =
  /^(?:e-?\s*mail|mail|email\s*address|contact|kontakt|contacto|contatti|contato|tel(?:efon|ephone|\.)?|phone|mobile|mobil|cell|fax|whatsapp|zalo|viber|direct|office|ext\.?|skype|linkedin|xing|web(?:site)?|send\s+(?:e-?mail|message)|write\s+us|get\s+in\s+touch)$/iu;
const STRIP_CONTACT_LABEL_RE =
  /(?:(?<!\p{L})(?:e-?\s*mail|mail|tel(?:efon|ephone)?|phone|mob(?:ile|il)?|cell|fax|whatsapp|zalo|viber|direct|office|ext|skype|linkedin|xing|contact|kontakt|contacto|contatti|contato|web(?:site)?)(?!\p{L})[:：.]*)/giu;
const ROLE_WORD_STRIP_RE =
  /\b(?:chief|executive|officer|president|vice|vp|svp|evp|managing|director|head|lead|senior|junior|manager|specialist|coordinator|assistant|engineer|buyer|purchaser|procurement|purchasing|sourcing|supply\s+chain|sales|marketing|finance|operations|production|quality|logistics|technical|engineering|human\s+resources|hr|admin(?:istration)?|reception|front\s+desk|geschäftsführer(?:in)?|geschäftsleitung|leiter(?:in)?|einkauf|vertrieb|technik|produktion|direttore|responsabile|acquisti|vendite|directeur|directrice|responsable|achats|ventes|commercial|compras|ventas|inkoop|verkoop)\b|采购经理|采购主管|采购总监|采购专员|行政前台|行政主管|前台|销售经理|销售总监|技术经理|总经理|副总经理|部長|課長|購買部長|営業部長|代表取締役|팀장|부장|대표/giu;
const INITIAL_NAME_RE =
  /(?:(?<!\p{L})\p{Lu}\.\s*\p{Lu}[\p{L}]{2,}(?!\p{L})|(?<!\p{L})\p{Lu}[\p{L}]{2,}\s+\p{Lu}\.(?!\p{L}))/u;
const CJK_SHORT_NAME_RE = /^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]{2,4}$/u;
const SEMANTIC_CARD_CLASS_RE =
  /(?:^|[\s_-])(?:card|member|person|staff|profile|employee|team|contact|item|entry|box|tile)(?:$|[\s_-])/iu;
const CYRILLIC_RE = /\p{Script=Cyrillic}/u;

export interface PageBlock {
  readonly id: string;
  readonly tag: string;
  readonly text: string;
  readonly lines: readonly string[];
  readonly normalized: string;
  readonly nameText: string;
  readonly isJsonLd: boolean;
  readonly isFooter: boolean;
}

export interface EmailAncestorBlock {
  readonly blockId: string;
  readonly tag: string;
  readonly text: string;
  readonly lines: readonly string[];
  readonly normNoEmail: string;
  readonly blockEmails: readonly string[];
  readonly hasMailto: boolean;
  readonly isTightMultiEmailTag: boolean;
  readonly crossedCardBoundary: boolean;
  readonly branchHasUnindexedHeadingOrPerson: boolean;
}

export interface EmailOccurrence {
  readonly email: string;
  readonly blockId: string;
  readonly tag: string;
  readonly text: string;
  readonly normNoEmail: string;
  readonly isFooter: boolean;
  readonly isJsonLd: boolean;
  readonly isLongUnstructured: boolean;
  readonly ancestors: readonly EmailAncestorBlock[];
}

export interface RenderedSegment {
  readonly quote: string;
  readonly names: string;
}

export interface WebsitePageSnapshot {
  readonly url: string;
  readonly digest: string;
  readonly renderedText: string;
  readonly promptText: string;
  readonly truncatedChars: number;
  readonly nextOffset?: number;
  readonly normalizedQuoteText: string;
  readonly normalizedWords: string;
  readonly normalizedNoEmailNames: string;
  readonly renderedSegments: readonly RenderedSegment[];
  readonly allEmails: readonly string[];
  readonly anchorConflicts: ReadonlySet<string>;
  readonly sameAnchorAliasPairs: ReadonlyMap<string, ReadonlySet<string>>;
  readonly pageHrefs: ReadonlySet<string>;
  readonly footerHrefs: ReadonlySet<string>;
  readonly emailOccurrences: ReadonlyMap<string, readonly EmailOccurrence[]>;
  readonly blocks: readonly PageBlock[];
  readonly publishedAt?: string;
  readonly updatedAt?: string;
  readonly isNews: boolean;
}

export function foldForQuoteMatch(input: string): string {
  return String(input || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}@+]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function foldWords(input: string): string {
  return String(input || '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function containsWholePhraseTokens(haystack: string, needle: string): boolean {
  return Boolean(needle) && (` ${haystack} `).includes(` ${needle} `);
}

export function areSameAnchorOneCharAliasPair(a: string, b: string): boolean {
  const al = a.toLowerCase();
  const bl = b.toLowerCase();
  const aAt = al.lastIndexOf('@');
  const bAt = bl.lastIndexOf('@');
  if (aAt <= 0 || bAt <= 0 || al.slice(aAt + 1) !== bl.slice(bAt + 1)) return false;
  const sA = al.slice(0, aAt).split(/[._-]+/u).filter(Boolean);
  const sB = bl.slice(0, bAt).split(/[._-]+/u).filter(Boolean);
  return (
    (sA.length === 3 && sB.length === 2 && sA[0]!.length === 1 && sA[1] === sB[0] && sA[2] === sB[1]) ||
    (sB.length === 3 && sA.length === 2 && sB[0]!.length === 1 && sB[1] === sA[0] && sB[2] === sA[1])
  );
}

export function needsDomCssDeobfuscation(html: string): boolean {
  if (/>\s*(?:@|&#0*64;|&#x0*40;)\s*<\//iu.test(html)) return true;
  if (/&#(?:0*64|x0*40);/iu.test(html) && /display\s*:\s*none|visibility\s*:\s*hidden|\bhidden\b|d-none|<!--/iu.test(html)) {
    return true;
  }
  if (DOM_EXPLICIT_OBF_HINT_RE.test(html)) return true;
  if (/<style\b/iu.test(html) && DOM_STYLE_PSEUDO_HINT_RE.test(html)) return true;
  if (!html.includes('@')) return false;
  if (DOM_HIDDEN_NEAR_AT_RE.test(html)) return true;
  return /<style\b/iu.test(html) && /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(html);
}

function parseMailtoHref(rawHref: string): string[] {
  const decoded = decodeHtmlEntities(rawHref).trim();
  const out: string[] = [];
  if (/^mailto:\s*/iu.test(decoded)) {
    const body = decoded.replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
    for (const part of body.split(/[,;]/u)) {
      const cleaned = cleanEmail(safeDecodeURIComponent(part))?.value;
      if (cleaned) out.push(cleaned.toLowerCase());
    }
  } else if (decoded.includes('@') && !/[:/\\?#\s]/u.test(decoded)) {
    const cleaned = cleanEmail(safeDecodeURIComponent(decoded))?.value;
    if (cleaned) out.push(cleaned.toLowerCase());
  }
  return [...new Set(out)];
}

/** O(subtree) text extraction preserving block/br line breaks without mutating the DOM. */
function extractElementTextWithLines(el: Element, maxChars = 4_000): { text: string; lines: string[] } {
  const parts: string[] = [];
  let len = 0;
  const walk = (node: Node, depth: number): void => {
    if (depth > 32 || len >= maxChars) return;
    if (node.nodeType === 3) {
      let val = node.nodeValue ?? '';
      if (val) {
        if (val.includes('&')) val = decodeHtmlEntities(val);
        parts.push(val);
        len += val.length;
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const childEl = node as Element;
    const tag = (childEl.tagName ?? '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return;
    if (childEl.hasAttribute?.('hidden') || /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(childEl.getAttribute?.('style') ?? '')) {
      return;
    }
    const isBreak = INLINE_LINE_SEP_TAGS.has(tag);
    if (isBreak) parts.push('\n');
    for (const child of Array.from(childEl.childNodes ?? [])) {
      walk(child, depth + 1);
      if (len >= maxChars) break;
    }
    if (tag === 'A') {
      const mailtos = parseMailtoHref(childEl.getAttribute('href') ?? '');
      if (mailtos.length) {
        const joined = ' ' + mailtos.join(' ');
        parts.push(joined);
        len += joined.length;
      }
    }
    if (isBreak) parts.push('\n');
    else parts.push(' ');
  };
  walk(el, 0);
  const raw = parts.join('');
  const lines = raw
    .split(/\r?\n/u)
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  return { text: lines.join('\n'), lines };
}

function collectEmailsInSubtree(el: Element, text: string): string[] {
  const out = new Set<string>();
  for (const a of Array.from(el.querySelectorAll('a[href]'))) {
    for (const e of parseMailtoHref(a.getAttribute('href') ?? '')) out.add(e);
  }
  for (const m of text.matchAll(EMAIL_IN_TEXT_RE)) {
    const c = cleanEmail(m[0]!)?.value;
    if (c) out.add(c.toLowerCase());
  }
  if (/[([]at[)\]]/iu.test(text) && text.length <= 2_500) {
    for (const dec of decodeObfuscatedEmails(text, 6)) {
      const c = cleanEmail(dec)?.value;
      if (c) out.add(c.toLowerCase());
    }
  }
  return [...out];
}

function stripContactArtifacts(raw: string): string {
  return stripEmailsFromText(raw)
    .replace(/https?:\/\/\S+|www\.\S+/giu, ' ')
    .replace(/\+?\d[\d\s().\-–—/]{5,}\d/gu, ' ')
    .replace(STRIP_CONTACT_LABEL_RE, ' ')
    .replace(/\s+/gu, ' ')
    .trim()
    .replace(/^[^A-Za-z\p{L}\p{N}]+|[^A-Za-z\p{L}\p{N}.]+$/gu, '')
    .trim();
}

function textLooksLikeUnindexedPersonName(raw: string): boolean {
  const cleaned = stripContactArtifacts(raw);
  if (!cleaned || cleaned.length < 2 || PURE_CONTACT_LABEL_RE.test(cleaned)) return false;
  if (INITIAL_NAME_RE.test(cleaned)) return true;

  // Strip known job titles/roles BEFORE checking remaining tokens so a card with
  // "Jacques DUPONT Responsable Ventes" or "王芳 行政前台" is never short-circuited!
  const withoutRoles = cleaned
    .replace(ROLE_WORD_STRIP_RE, ' ')
    .replace(/[,;|·•/–—-]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!withoutRoles) return false;

  // Check each line/fragment for CJK 2-4 char name
  for (const part of withoutRoles.split(/\s+/u)) {
    if (CJK_SHORT_NAME_RE.test(part) && classifyContactBuyingRole(part).track === 'other') {
      return true;
    }
  }

  // Check Latin / ALL-CAPS surname / Cyrillic multi-word person names
  const words = withoutRoles.match(/[\p{L}]+(?:[-'’][\p{L}]+)*/gu) ?? [];
  const personWords = words.filter(
    (w) =>
      /^\p{Lu}\p{Ll}+$/u.test(w) ||
      /^\p{Lu}{2,}$/u.test(w) ||
      (CYRILLIC_RE.test(w) && w.length >= 2),
  );
  // Require at least 2 name words and at least one mixed-case or Cyrillic word (avoid pure acronyms like "ISO CEO")
  const hasMixedOrCyrillic = personWords.some((w) => /^\p{Lu}\p{Ll}+$/u.test(w) || CYRILLIC_RE.test(w));
  return personWords.length >= 2 && hasMixedOrCyrillic;
}

function elementContainsOwnPersonOrHeading(el: Element): boolean {
  const tag = (el.tagName ?? '').toUpperCase();
  const headings = HEADING_TAGS.has(tag) ? [el] : Array.from(el.querySelectorAll('h1,h2,h3,h4,h5,h6'));
  for (const h of headings) {
    const cleaned = stripContactArtifacts(h.textContent ?? '');
    if (cleaned.length >= 2 && !PURE_CONTACT_LABEL_RE.test(cleaned)) return true;
  }
  const labels = ['STRONG', 'B', 'DT', 'FIGCAPTION', 'LABEL'].includes(tag)
    ? [el]
    : Array.from(el.querySelectorAll('strong,b,dt,figcaption,label'));
  for (const ln of labels) {
    const cleaned = stripContactArtifacts(ln.textContent ?? '');
    if (
      cleaned.length >= 2 &&
      /\p{L}{2,}/u.test(cleaned) &&
      !PURE_CONTACT_LABEL_RE.test(cleaned) &&
      classifyContactBuyingRole(cleaned).track === 'other' &&
      textLooksLikeUnindexedPersonName(cleaned)
    ) {
      return true;
    }
  }
  return textLooksLikeUnindexedPersonName(extractElementTextWithLines(el, 600).text);
}

/** Detect whether `container` wraps >= 2 distinct sibling person cards (must NOT be used as a single-person block). */
function isMultiCardParentContainer(container: Element): boolean {
  const tag = (container.tagName ?? '').toUpperCase();
  if (tag === 'P' || tag === 'ADDRESS' || tag === 'DD' || tag === 'BLOCKQUOTE') return false;

  // Multiple articles or table rows inside one container -> multi-card
  if (tag !== 'ARTICLE' && container.querySelectorAll('article').length >= 2) return true;
  if (tag !== 'TR' && container.querySelectorAll('tr').length >= 2) return true;

  // For <tr>: multi-card ONLY if >=2 <td>/<th> cells EACH contain an independent person/heading card (CE11),
  // NEVER for single-person multi-column rows (CE10)!
  if (tag === 'TR') {
    const cells = Array.from(container.children ?? []).filter((c) => CELL_TAGS.has((c.tagName ?? '').toUpperCase()));
    if (cells.length >= 2) {
      let cardCells = 0;
      for (const cell of cells) {
        if (cell.querySelector('h1,h2,h3,h4,h5,h6') || (cell.querySelector('a[href^="mailto:"],a[href^="tel:"]') && elementContainsOwnPersonOrHeading(cell))) {
          cardCells += 1;
        }
      }
      if (cardCells >= 2) return true;
    }
    return false;
  }

  // Check direct children for >=2 sibling card elements (div/li/section/article) that each carry an independent person card.
  // A bare title-only heading widget (e.g. Elementor `<div><h5>Planning & Procurement Specialist</h5></div>`) is a field of the same card, NOT a second card!
  const children = Array.from(container.children ?? []);
  if (children.length < 2) return false;
  let personLikeChildren = 0;
  for (const ch of children) {
    const cTag = (ch.tagName ?? '').toUpperCase();
    if (cTag === 'DIV' || cTag === 'LI' || cTag === 'SECTION' || cTag === 'ARTICLE') {
      const txt = extractElementTextWithLines(ch, 500).text;
      if (!txt) continue;
      const hasName = textLooksLikeUnindexedPersonName(txt);
      const headingEl = ch.querySelector('h1,h2,h3,h4,h5,h6');
      const headingText = headingEl ? (headingEl.textContent ?? '').replace(/\s+/gu, ' ').trim() : '';
      const hasSubstantiveCardHeading =
        Boolean(headingEl) &&
        headingText.length >= 2 &&
        !PURE_CONTACT_LABEL_RE.test(headingText) &&
        (txt.length > headingText.length + 6 || classifyContactBuyingRole(headingText).track === 'other');
      if (hasName || hasSubstantiveCardHeading) {
        personLikeChildren += 1;
        if (personLikeChildren >= 2) return true;
      }
    }
  }
  return false;
}

function crossesSiblingCardBoundary(prevChild: Element, parent: Element): boolean {
  const parentTag = (parent.tagName ?? '').toUpperCase();
  const prevTag = (prevChild.tagName ?? '').toUpperCase();
  // Inside a single-person <tr>, sibling <td> columns are fields of the SAME row unless the
  // email-bearing <td> itself already contains an independent heading/person (CE10 vs CE11).
  if (parentTag === 'TR' && CELL_TAGS.has(prevTag)) {
    return Boolean(prevChild.querySelector('h1,h2,h3,h4,h5,h6')) || textLooksLikeUnindexedPersonName(extractElementTextWithLines(prevChild, 500).text);
  }
  if (elementContainsOwnPersonOrHeading(prevChild)) return true;

  const prevClass = (prevChild.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
  for (const sib of Array.from(parent.children ?? [])) {
    if (sib === prevChild) continue;
    const sibTag = (sib.tagName ?? '').toUpperCase();
    if (sibTag === prevTag && (prevTag === 'ARTICLE' || prevTag === 'SECTION' || prevTag === 'LI')) {
      if (elementContainsOwnPersonOrHeading(sib) && (prevTag !== 'LI' || textLooksLikeUnindexedPersonName(extractElementTextWithLines(prevChild, 300).text) || prevChild.querySelector('p,h1,h2,h3,h4,h5,h6'))) {
        return true;
      }
    }
    if (prevTag === 'DIV' && sibTag === 'DIV') {
      const sibClass = (sib.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
      const sameClass = Boolean(prevClass && prevClass === sibClass);
      if (sameClass && SEMANTIC_CARD_CLASS_RE.test(prevClass) && (sib.querySelector('h1,h2,h3,h4,h5,h6') !== null || sib.children.length >= 2)) {
        return true;
      }
    }
  }
  return false;
}

function extractJsonLdPeople(doc: Document): Array<{
  readonly line: string;
  readonly emails: readonly string[];
}> {
  const out: Array<{ line: string; emails: string[] }> = [];
  for (const script of Array.from(doc.querySelectorAll('script[type="application/ld+json"]'))) {
    const raw = (script.textContent ?? '').trim();
    if (!raw || raw.length > 200_000) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const queue: unknown[] = Array.isArray(parsed) ? [...parsed] : [parsed];
    let visited = 0;
    while (queue.length && visited < 500) {
      visited += 1;
      const node = queue.shift();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        queue.push(...node);
        continue;
      }
      const rec = node as Record<string, unknown>;
      const types = Array.isArray(rec['@type']) ? rec['@type'] : [rec['@type']];
      if (types.some((t) => typeof t === 'string' && t.toLowerCase() === 'person') && typeof rec.name === 'string') {
        const parts = [`[JSON-LD Person] ${rec.name.trim()}`];
        if (typeof rec.jobTitle === 'string' && rec.jobTitle.trim()) parts.push(rec.jobTitle.trim());
        const emails: string[] = [];
        if (typeof rec.email === 'string') {
          const e = cleanEmail(rec.email.replace(/^mailto:/iu, ''))?.value;
          if (e) {
            parts.push(e);
            emails.push(e.toLowerCase());
          }
        }
        if (typeof rec.telephone === 'string' && rec.telephone.trim()) parts.push(rec.telephone.trim());
        if (typeof rec.sameAs === 'string' && rec.sameAs.trim()) parts.push(rec.sameAs.trim());
        else if (Array.isArray(rec.sameAs)) {
          for (const s of rec.sameAs) if (typeof s === 'string' && s.trim()) parts.push(s.trim());
        }
        out.push({ line: parts.join(' | '), emails });
      }
      for (const val of Object.values(rec)) {
        if (val && typeof val === 'object') queue.push(val);
      }
    }
  }
  return out;
}

const snapshotCache = new Map<string, WebsitePageSnapshot>();

function snapshotCacheKey(url: string, html: string): string {
  const len = html.length;
  const sample =
    len <= 1024
      ? html
      : `${html.slice(0, 384)}|${html.slice(len >> 1, (len >> 1) + 256)}|${html.slice(-384)}`;
  const h = createHash('sha256').update(sample).digest('hex').slice(0, 20);
  return `${url}|${len}|${h}`;
}

export function prepareWebsitePage(html: string, url: string, companyDomain?: string): WebsitePageSnapshot {
  const bounded = (html ?? '').slice(0, SNAPSHOT_MAX_HTML_CHARS).replace(/[ \t]{128,}/gu, ' ');
  const cacheKey = snapshotCacheKey(url, bounded);
  const cached = snapshotCache.get(cacheKey);
  if (cached) {
    // Refresh LRU order
    snapshotCache.delete(cacheKey);
    snapshotCache.set(cacheKey, cached);
    return cached;
  }

  const digest = createHash('sha256').update(html ?? '').digest('hex');
  const { document: rawDoc } = parseHTML(bounded.trim() ? bounded : '<html><body></body></html>');
  const doc = rawDoc as unknown as Document;

  const pubMeta =
    doc.querySelector('meta[property="article:published_time"],meta[itemprop="datePublished"]')?.getAttribute('content') ??
    doc.querySelector('article time[datetime]')?.getAttribute('datetime') ??
    undefined;
  const modMeta =
    doc.querySelector('meta[property="article:modified_time"],meta[itemprop="dateModified"],meta[property="og:updated_time"]')?.getAttribute('content') ??
    undefined;
  const publishedAt = parseSourcePublishedAt(pubMeta)?.toISOString();
  const updatedAt = parseSourcePublishedAt(modMeta)?.toISOString() ?? (modMeta?.trim() || undefined);
  const isNews =
    Boolean(doc.querySelector('[itemtype$="NewsArticle"]')) ||
    /\/(news|press|blog|aktuelles|presse)\//iu.test(url);

  const jsonLdPeople = extractJsonLdPeople(doc);

  // Single-pass DOM email deobfuscation (with fixed B4 inline-label isolation!)
  const allEmailsSet = new Set<string>();
  const pushEmail = (raw: string): void => {
    const cleaned = cleanEmail(raw)?.value;
    if (cleaned) allEmailsSet.add(cleaned.toLowerCase());
  };
  for (const jp of jsonLdPeople) {
    for (const e of jp.emails) pushEmail(e);
  }
  restoreCfEmailsInDocument(doc);
  const root = doc.body ?? doc.documentElement;
  if (root && needsDomCssDeobfuscation(bounded)) {
    try {
      const ctx = buildDomDeobfuscationContext(doc);
      for (const e of restoreCssAndDomEmailsInContainer(root, ctx)) pushEmail(e);
    } catch {
      /* ignore partial CSS parse */
    }
  }
  // Also run non-DOM script/SPA deobfuscation only when explicit CF/JS/SPA hints exist in raw HTML
  if (/data-cfemail|__NEXT_DATA__|__NUXT__|String\.fromCharCode|atob\(|rot13|spamspan/iu.test(bounded)) {
    for (const e of extractDeobfuscatedEmailsFromHtml(bounded, {
      cap: 200,
      domain: companyDomain,
      excludeJsonLdPerson: false,
    })) {
      pushEmail(e);
    }
  }

  // Anchor mailto vs display text conflict index + href index (B3!)
  const anchorConflicts = new Set<string>();
  const sameAnchorAliasPairs = new Map<string, Set<string>>();
  const pageHrefs = new Set<string>();
  const footerHrefs = new Set<string>();
  const anchorAnnotation = new Map<Element, string>();
  const mailtoAnchors: Array<{ anchor: Element; emails: string[] }> = [];

  for (const a of Array.from(doc.querySelectorAll('a[href]'))) {
    if (a.closest('script,style,template,noscript')) continue;
    const rawHref = (a.getAttribute('href') ?? '').trim();
    if (!rawHref || rawHref.startsWith('#') || /^javascript:/iu.test(rawHref)) continue;
    const mailtoEmails = parseMailtoHref(rawHref);
    const visibleEmails = [
      ...new Set(
        Array.from((a.textContent ?? '').matchAll(EMAIL_IN_TEXT_RE), (m) => cleanEmail(m[0]!)?.value?.toLowerCase()).filter(
          (v): v is string => Boolean(v),
        ),
      ),
    ];
    if (mailtoEmails.length > 0) {
      let conflict = false;
      for (const h of mailtoEmails) {
        pushEmail(h);
        for (const v of visibleEmails) {
          pushEmail(v);
          if (h !== v) {
            if (areSameAnchorOneCharAliasPair(h, v)) {
              const s1 = sameAnchorAliasPairs.get(h) ?? new Set<string>();
              s1.add(v);
              sameAnchorAliasPairs.set(h, s1);
              const s2 = sameAnchorAliasPairs.get(v) ?? new Set<string>();
              s2.add(h);
              sameAnchorAliasPairs.set(v, s2);
            } else {
              conflict = true;
              anchorConflicts.add(h);
              anchorConflicts.add(v);
            }
          }
        }
      }
      if (conflict) {
        anchorAnnotation.set(a, ` [mailto-conflict: href=${mailtoEmails.join(',')} text=${visibleEmails.join(',')}]`);
      } else {
        const missing = mailtoEmails.filter((e) => !visibleEmails.includes(e));
        if (missing.length) anchorAnnotation.set(a, ` (${missing.join(', ')})`);
      }
      mailtoAnchors.push({ anchor: a, emails: mailtoEmails });
      continue;
    }
    if (/^tel:/iu.test(rawHref)) {
      const num = safeDecodeURIComponent(rawHref.replace(/^tel:\s*/iu, '')).trim();
      const txtDigits = (a.textContent ?? '').replace(/\D/gu, '');
      const numDigits = num.replace(/\D/gu, '');
      if (numDigits.length >= 6 && !txtDigits.includes(numDigits.slice(-6))) {
        anchorAnnotation.set(a, ` (${num})`);
      }
      continue;
    }
    try {
      const resolved = new URL(rawHref, url);
      if (resolved.protocol === 'https:' || resolved.protocol === 'http:') {
        const hrefStr = resolved.toString();
        pageHrefs.add(hrefStr);
        if (a.closest('footer,nav')) {
          footerHrefs.add(hrefStr);
        }
        if (PROCUREMENT_HREF_RE.test(hrefStr) || PROCUREMENT_HREF_RE.test(a.textContent ?? '')) {
          anchorAnnotation.set(a, ` (${hrefStr})`);
        }
      }
    } catch {
      /* ignore malformed URL */
    }
  }

  // Single linear O(N) walk:
  // 1) Render structured text (with clean card/line/cell breaks)
  // 2) Collect ALL email leaf nodes across EVERY tag and ANY length (NO 450-char blind spot, NO tag omissions!)
  // 3) Collect atomic single-person blocks (EXCLUDING multi-card parent containers, INCLUDING td & dd!)
  const chunks: string[] = [];
  let trailingNewlines = 2;
  const pushText = (txt: string): void => {
    const cleaned = txt.replace(/\r?\n/gu, ' ');
    if (!cleaned.trim() && trailingNewlines > 0) return;
    chunks.push(cleaned);
    trailingNewlines = 0;
  };
  const pushLine = (): void => {
    if (trailingNewlines === 0) {
      chunks.push('\n');
      trailingNewlines = 1;
    }
  };
  const pushCard = (): void => {
    if (trailingNewlines === 0) {
      chunks.push('\n\n');
      trailingNewlines = 2;
    } else if (trailingNewlines === 1) {
      chunks.push('\n');
      trailingNewlines = 2;
    }
  };

  const blocks: PageBlock[] = [];
  const emailLeafNodes: Array<{ email: string; el: Element }> = [];
  const leafSeen = new Set<string>();
  const elIdMap = new Map<Element, string>();
  let nextElId = 0;
  const idOf = (el: Element): string => {
    let id = elIdMap.get(el);
    if (!id) {
      id = `el-${++nextElId}`;
      elIdMap.set(el, id);
    }
    return id;
  };

  for (const { anchor, emails } of mailtoAnchors) {
    for (const email of emails) {
      const k = `${email}|${idOf(anchor)}`;
      if (!leafSeen.has(k)) {
        leafSeen.add(k);
        emailLeafNodes.push({ email, el: anchor });
      }
    }
  }

  let insideCellDepth = 0;
  interface SubtreeMeta {
    textLen: number;
    articles: number;
    trs: number;
    hasEmailOrLink: boolean;
    hasHeading: boolean;
    hrefs: string[];
  }
  const EMPTY_META: SubtreeMeta = { textLen: 0, articles: 0, trs: 0, hasEmailOrLink: false, hasHeading: false, hrefs: [] };

  const walkDom = (node: Node, depth: number, inFooterOrNav: boolean): SubtreeMeta => {
    if (depth > 80) return EMPTY_META;
    if (node.nodeType === 3) {
      let val = node.nodeValue ?? '';
      if (!val) return EMPTY_META;
      if (val.includes('&')) val = decodeHtmlEntities(val);
      let hasEmail = false;
      if (/[([]at[)\]]/iu.test(val) && val.length <= 260) {
        const dec = decodeObfuscatedEmails(val, 2);
        if (dec.length === 1) {
          val = `${val} ${dec[0]}`;
          pushEmail(dec[0]!);
          hasEmail = true;
          const pEl = node.parentElement;
          if (pEl) {
            const k = `${dec[0]!.toLowerCase()}|${idOf(pEl)}`;
            if (!leafSeen.has(k)) {
              leafSeen.add(k);
              emailLeafNodes.push({ email: dec[0]!.toLowerCase(), el: pEl });
            }
          }
        }
      }
      if (val.includes('@')) {
        const pEl = node.parentElement;
        for (const m of val.matchAll(EMAIL_IN_TEXT_RE)) {
          const cleaned = cleanEmail(m[0]!)?.value?.toLowerCase();
          if (cleaned) {
            pushEmail(cleaned);
            hasEmail = true;
            if (pEl) {
              const k = `${cleaned}|${idOf(pEl)}`;
              if (!leafSeen.has(k)) {
                leafSeen.add(k);
                emailLeafNodes.push({ email: cleaned, el: pEl });
              }
            }
          }
        }
      }
      pushText(val);
      return { textLen: val.length, articles: 0, trs: 0, hasEmailOrLink: hasEmail, hasHeading: false, hrefs: [] };
    }
    if (node.nodeType !== 1) return EMPTY_META;
    const el = node as Element;
    const tag = (el.tagName ?? '').toUpperCase();
    if (SKIP_TAGS.has(tag)) return EMPTY_META;
    if (
      el.hasAttribute?.('hidden') ||
      /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(el.getAttribute?.('style') ?? '')
    ) {
      return EMPTY_META;
    }

    const nextInFooterOrNav = inFooterOrNav || tag === 'FOOTER' || tag === 'NAV';
    const isCell = CELL_TAGS.has(tag);
    const isCard = !insideCellDepth && CARD_BREAK_TAGS.has(tag);
    const isLine = !isCard && !insideCellDepth && LINE_BREAK_TAGS.has(tag);
    const isHead = HEADING_TAGS.has(tag);

    if (isCard) pushCard();
    else if (isLine) pushLine();
    else if (insideCellDepth > 0 && tag === 'BR') pushText(' / ');
    else if (insideCellDepth > 0 && (tag === 'P' || tag === 'DIV' || tag === 'LI' || isHead)) pushText(' ');
    if (isHead) pushText('## ');

    let textLen = 0;
    let articles = tag === 'ARTICLE' ? 1 : 0;
    let trs = tag === 'TR' ? 1 : 0;
    let hasEmailOrLink = false;
    let hasHeading = isHead;
    const hrefs: string[] = [];
    if (tag === 'A') {
      const h = (el.getAttribute('href') ?? '').trim();
      if (h && !h.startsWith('#') && !/^javascript:/iu.test(h)) {
        hrefs.push(h);
        hasEmailOrLink = true;
      }
    }

    const flushTextRun = (run: string, ownerEl: Element): boolean => {
      if (!run) return false;
      let foundAny = false;
      if (/[([]at[)\]]/iu.test(run) && run.length <= 260) {
        const dec = decodeObfuscatedEmails(run, 2);
        if (dec.length === 1) {
          const email = dec[0]!.toLowerCase();
          pushText(` ${email}`);
          pushEmail(email);
          foundAny = true;
          const k = `${email}|${idOf(ownerEl)}`;
          if (!leafSeen.has(k)) {
            leafSeen.add(k);
            emailLeafNodes.push({ email, el: ownerEl });
          }
        }
      }
      if (run.includes('@')) {
        for (const m of run.matchAll(EMAIL_IN_TEXT_RE)) {
          const cleaned = cleanEmail(m[0]!)?.value?.toLowerCase();
          if (cleaned) {
            pushEmail(cleaned);
            foundAny = true;
            const k = `${cleaned}|${idOf(ownerEl)}`;
            if (!leafSeen.has(k)) {
              leafSeen.add(k);
              emailLeafNodes.push({ email: cleaned, el: ownerEl });
            }
          }
        }
      }
      return foundAny;
    };

    let pendingTextRun = '';
    if (isCell) insideCellDepth += 1;
    for (const child of Array.from(el.childNodes ?? [])) {
      if (child.nodeType === 3) {
        let val = child.nodeValue ?? '';
        if (!val) continue;
        if (val.includes('&')) val = decodeHtmlEntities(val);
        pushText(val);
        pendingTextRun += val;
        textLen += val.length;
        continue;
      }
      if (child.nodeType === 1) {
        const childEl = child as Element;
        const cTag = (childEl.tagName ?? '').toUpperCase();
        if (
          SKIP_TAGS.has(cTag) ||
          childEl.hasAttribute?.('hidden') ||
          /(?:display\s*:\s*none|visibility\s*:\s*hidden)/iu.test(childEl.getAttribute?.('style') ?? '')
        ) {
          continue;
        }
      }
      if (pendingTextRun) {
        if (flushTextRun(pendingTextRun, el)) hasEmailOrLink = true;
        pendingTextRun = '';
      }
      const cm = walkDom(child, depth + 1, nextInFooterOrNav);
      textLen += cm.textLen;
      articles += cm.articles;
      trs += cm.trs;
      if (cm.hasEmailOrLink) hasEmailOrLink = true;
      if (cm.hasHeading) hasHeading = true;
      if (hrefs.length < 16 && cm.hrefs.length > 0) {
        for (const h of cm.hrefs) {
          hrefs.push(h);
          if (hrefs.length >= 16) break;
        }
      }
    }
    if (pendingTextRun) {
      if (flushTextRun(pendingTextRun, el)) hasEmailOrLink = true;
    }
    if (isCell) insideCellDepth -= 1;

    const ann = anchorAnnotation.get(el);
    if (ann) pushText(ann);
    if (isCell) pushText(' | ');
    else if (isCard) pushCard();
    else if (isLine) pushLine();
    else if (insideCellDepth > 0 && (isHead || tag === 'P' || tag === 'DIV' || tag === 'LI' || tag === 'ADDRESS')) {
      pushText(' ');
    }

    // Collect compact single-person candidate blocks using O(1) bottom-up subtree metadata
    // (no per-element querySelectorAll scans and no 12,000-element cutoff that drops 2.95MB cards!)
    if (
      !nextInFooterOrNav &&
      BLOCK_CANDIDATE_TAGS.has(tag) &&
      el.children.length <= 24 &&
      textLen >= 4 &&
      textLen <= 1_400
    ) {
      const nestedMultiArticleOrTr = (tag !== 'ARTICLE' && articles >= 2) || (tag !== 'TR' && trs >= 2);
      if (!nestedMultiArticleOrTr) {
        const mayBeMultiCard = (tag === 'DIV' || tag === 'SECTION' || tag === 'TR' || tag === 'LI') && el.children.length >= 2;
        if (!mayBeMultiCard || !isMultiCardParentContainer(el)) {
          const { text, lines } =
            el.children.length === 0
              ? (() => {
                  const rawLeaf = el.textContent ?? '';
                  const t = (rawLeaf.includes('&') ? decodeHtmlEntities(rawLeaf) : rawLeaf).replace(/\s+/gu, ' ').trim();
                  return { text: t, lines: t ? [t] : [] };
                })()
              : extractElementTextWithLines(el, 1_400);
          if (text && text.length <= 1_200) {
            const decodedEmails = /[([]at[)\]]/iu.test(text) ? decodeObfuscatedEmails(text, 6) : [];
            const extras = [...hrefs, ...decodedEmails];
            const fullText = extras.length ? `${text} ${extras.join(' ')}` : text;
            const prose = fullText.replace(/(?:https?:\/\/|mailto:)\S+|\S+@\S+/giu, ' ');
            blocks.push({
              id: idOf(el),
              tag: tag.toLowerCase(),
              text: fullText,
              lines,
              normalized: foldWords(prose),
              nameText: normEvalName(prose),
              isJsonLd: false,
              isFooter: false,
            });
          }
        }
      }
    }

    return { textLen, articles, trs, hasEmailOrLink, hasHeading, hrefs };
  };

  if (root) walkDom(root, 0, false);

  // Add JSON-LD Person blocks
  for (let i = 0; i < jsonLdPeople.length; i += 1) {
    const jp = jsonLdPeople[i]!;
    const prose = jp.line.replace(/(?:https?:\/\/|mailto:)\S+|\S+@\S+/giu, ' ');
    blocks.push({
      id: `jsonld-${i}`,
      tag: 'jsonld',
      text: jp.line,
      lines: [jp.line],
      normalized: foldWords(prose),
      nameText: normEvalName(prose),
      isJsonLd: true,
      isFooter: false,
    });
  }

  // Build whole-page emailOccurrences map (captures EVERY occurrence across ALL tags and ALL lengths!)
  const emailOccurrences = new Map<string, EmailOccurrence[]>();
  const addOccurrence = (occ: EmailOccurrence): void => {
    const arr = emailOccurrences.get(occ.email) ?? [];
    arr.push(occ);
    emailOccurrences.set(occ.email, arr);
  };

  // 1) JSON-LD occurrences
  for (let i = 0; i < jsonLdPeople.length; i += 1) {
    const jp = jsonLdPeople[i]!;
    const normNoEmail = normEvalName(jp.line.replace(EMAIL_IN_TEXT_RE, ' '));
    for (const email of jp.emails) {
      addOccurrence({
        email,
        blockId: `jsonld-${i}`,
        tag: 'jsonld',
        text: jp.line,
        normNoEmail,
        isFooter: false,
        isJsonLd: true,
        isLongUnstructured: false,
        ancestors: [
          {
            blockId: `jsonld-${i}`,
            tag: 'jsonld',
            text: jp.line,
            lines: [jp.line],
            normNoEmail,
            blockEmails: jp.emails,
            hasMailto: false,
            isTightMultiEmailTag: true,
            crossedCardBoundary: false,
            branchHasUnindexedHeadingOrPerson: false,
          },
        ],
      });
    }
  }

  // 2) DOM leaf occurrences (every tag including th/td/p/section/dt/figcaption/h1-h6/blockquote, any length!)
  for (const { email, el } of emailLeafNodes) {
    const isFooter = Boolean(el.closest('footer,nav'));
    const leafInfo = extractElementTextWithLines(el, 2_000);
    const ancestors: EmailAncestorBlock[] = [];
    let cur: Element | null = el;
    let prevChild: Element | null = null;
    for (let depth = 0; depth <= 6 && cur; depth += 1) {
      const tag = (cur.tagName ?? '').toUpperCase();
      if (STOP_CARD_WALK_TAGS.has(tag)) break;
      const rawLen = (cur.textContent ?? '').length;
      if (rawLen > 1_200) {
        // Still record long leaf/block (>450 chars, e.g. CE04 475-char bio <p>) if it's the leaf itself!
        if (depth === 0) {
          const longInfo = extractElementTextWithLines(cur, 2_500);
          ancestors.push({
            blockId: idOf(cur),
            tag: tag.toLowerCase(),
            text: longInfo.text,
            lines: longInfo.lines,
            normNoEmail: normEvalName(stripEmailsFromText(longInfo.text)),
            blockEmails: collectEmailsInSubtree(cur, longInfo.text),
            hasMailto: Boolean(cur.querySelector('a[href^="mailto:"]') || (tag === 'A' && /^mailto:/iu.test(cur.getAttribute('href') ?? ''))),
            isTightMultiEmailTag: false,
            crossedCardBoundary: false,
            branchHasUnindexedHeadingOrPerson: false,
          });
        }
        break;
      }
      if (ALLOWED_EMAIL_CARD_TAGS.has(tag)) {
        const info = extractElementTextWithLines(cur, 1_400);
        const crossed = Boolean(prevChild && crossesSiblingCardBoundary(prevChild, cur)) || isMultiCardParentContainer(cur);
        const branchHasOther = elementContainsOwnPersonOrHeading(cur);
        ancestors.push({
          blockId: idOf(cur),
          tag: tag.toLowerCase(),
          text: info.text,
          lines: info.lines,
          normNoEmail: normEvalName(stripEmailsFromText(info.text)),
          blockEmails: collectEmailsInSubtree(cur, info.text),
          hasMailto: Boolean(cur.querySelector('a[href^="mailto:"]') || (tag === 'A' && /^mailto:/iu.test(cur.getAttribute('href') ?? ''))),
          isTightMultiEmailTag: TIGHT_MULTI_EMAIL_TAGS.has(tag),
          crossedCardBoundary: crossed,
          branchHasUnindexedHeadingOrPerson: branchHasOther,
        });
      }
      prevChild = cur;
      cur = cur.parentElement;
    }

    const enclosingText =
      ancestors.find((a) => !a.crossedCardBoundary && a.normNoEmail.length >= 4)?.text ??
      ancestors[0]?.text ??
      leafInfo.text;
    const enclosingNorm = normEvalName(stripEmailsFromText(enclosingText));
    const isLongUnstructured = leafInfo.text.length > 450;

    addOccurrence({
      email,
      blockId: idOf(el),
      tag: (el.tagName ?? '').toLowerCase(),
      text: enclosingText,
      normNoEmail: enclosingNorm,
      isFooter,
      isJsonLd: false,
      isLongUnstructured,
      ancestors,
    });
  }

  const metaLines: string[] = [];
  if (publishedAt) metaLines.push(`[Page Published: ${publishedAt}]`);
  if (updatedAt) metaLines.push(`[Page Updated: ${updatedAt}]`);

  const bodyText = chunks
    .join('')
    .replace(/[ \t]+\n/gu, '\n')
    .replace(/\n[ \t]+/gu, '\n')
    .replace(/[ \t]{2,}/gu, ' ')
    .replace(/\n{3,}/gu, '\n\n')
    .trim();

  const renderedText = [...metaLines, ...jsonLdPeople.map((j) => j.line), bodyText].filter(Boolean).join('\n\n');

  // Assemble bounded 30,000-char promptText, prioritizing person/contact/table/procurement sections when >30,000 chars
  let promptText = renderedText;
  let truncatedChars = 0;
  let nextOffset: number | undefined;
  if (renderedText.length > 30_000) {
    const segs = renderedText.split(/\n{2,}/u).map((s) => s.trim()).filter(Boolean);
    const prioritized = segs.filter(
      (s) =>
        s.startsWith('[Page ') ||
        s.startsWith('[JSON-LD') ||
        s.includes(' | ') ||
        /@|\+?\d[\d\s().-]{6,}|supplier|vendor|lieferant|procurement|purchas|einkauf|acquist|achat|director|manager|leiter|head|ceo|chief/iu.test(
          s,
        ),
    );
    const rest = segs.filter((s) => !prioritized.includes(s));
    const assembled = [...prioritized, ...rest].join('\n\n');
    promptText = assembled.slice(0, 30_000);
    truncatedChars = Math.max(0, assembled.length - 30_000);
    if (truncatedChars > 0) nextOffset = 30_000;
  }

  const renderedSegments: RenderedSegment[] = renderedText
    .split(/\n{2,}/u)
    .map((seg) => seg.trim())
    .filter(Boolean)
    .map((seg) => ({
      quote: foldForQuoteMatch(seg),
      names: normEvalName(stripEmailsFromText(seg)),
    }));

  const snapshot: WebsitePageSnapshot = {
    url,
    digest,
    renderedText,
    promptText,
    truncatedChars,
    ...(nextOffset !== undefined ? { nextOffset } : {}),
    normalizedQuoteText: foldForQuoteMatch(renderedText),
    normalizedWords: foldWords(renderedText),
    normalizedNoEmailNames: normEvalName(stripEmailsFromText(renderedText)),
    renderedSegments,
    allEmails: [...allEmailsSet],
    anchorConflicts,
    sameAnchorAliasPairs,
    pageHrefs,
    footerHrefs,
    emailOccurrences,
    blocks,
    ...(publishedAt ? { publishedAt } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    isNews,
  };

  if (snapshotCache.size >= SNAPSHOT_CACHE_MAX_ENTRIES) {
    const oldestKey = snapshotCache.keys().next().value;
    if (oldestKey !== undefined) snapshotCache.delete(oldestKey);
  }
  snapshotCache.set(cacheKey, snapshot);
  return snapshot;
}
