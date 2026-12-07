import { parseHTML } from 'linkedom';
import { parsePhoneNumberFromString, type CountryCode, type NumberType } from 'libphonenumber-js/max';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { COMPANY_CHANNEL_PHONE_SHAPE } from '../company-contact-channel';
import {
  decodeObfuscatedEmails,
  extractCfEmails,
  extractDeobfuscatedEmailsFromHtml,
  extractHtmlMailtoEmails,
} from '../email-deobfuscation';
import { contactImageOcrEnabled } from '../contact-image-ocr/config';
import { extractInlineSvgContactsFromHtml } from '../contact-image-ocr/svg-text';
import {
  stripCookieBoilerplateText,
  stripCookieConsentOverlays,
} from '../../shared-facts';
import {
  isSafeBusinessText,
  isSafeEmployeeBand,
  isSafeFoundedYear,
  isSafePostalCode,
  normalizeSingleLineText,
} from '../raw-source-field-contract';
import { normalizeCountryValue } from '../company-normalization';
import { hasContactForm } from '../website-profile/contact-paths';

export {
  isSpaShellHtml,
  SPA_THIN_VISIBLE_TEXT_THRESHOLD,
  stripCookieBoilerplateText,
  stripCookieConsentOverlays,
} from '../../shared-facts';

export const THIN_VISIBLE_TEXT_THRESHOLD = 200;
export const MAX_VISIBLE_TEXT_CHARS = 12_000;
const MAX_GROUP_NARRATIVE_HTML_CHARS = 512_000;
const MAX_ARRAY_ITEMS = 25;

const ROLE_EMAIL_LOCAL_RE =
  /^(?:info|sales|contact|export|import|procurement|purchasing|buyer|buying|commercial|commerciale|vendite|vertrieb|einkauf|anfrage|kontakt|office|hello|b2b|wholesale|distribution|distribuzione|grosshandel|partner|partners|support|service|enquiries|inquiries|inquiry|rfq|tender|orders|order|hello|mail|hello|trade|marketing|admin|general)(?:[._+-][a-z0-9]+)?$/iu;

const CONTACT_PATH_RE =
  /(?:^|\/)(?:contact|contacts|contact-us|contactus|contatti|contatto|contattaci|kontakt|kontaktformular|contacto|contactenos|contactez|contato|iletisim|impressum|imprint|anfrage|rfq|inquiry|quote|preventivo)(?:\/|$|\.)/iu;

const IMPRESSUM_PATH_RE =
  /(?:^|\/)(?:impressum|imprint|legal-notice|note-legali|dati-societari|mentions-legales|rechtliches|anbieterkennzeichnung|aviso-legal|kaisha-gaiyou|company-profile|会社概要|会社案内|企業情報)(?:\/|$|\.)/iu;

const STATUTORY_DISCLOSURE_PATH_RE =
  /(?:^|\/)(?:impressum|imprint|legal-notice|note-legali|dati-societari|mentions-legales|informativa-privacy|privacy|privacy-policy|datenschutz|rechtliches|anbieterkennzeichnung|aviso-legal|kaisha-gaiyou|company-profile|会社概要|会社案内|企業情報)(?:\/|$|\.)/iu;

const CAREERS_PATH_RE =
  /(?:^|\/)(?:careers?|jobs?|karriere|stellenangebote|lavora-con-noi|empleo|recrutement|vacancies|join-us)(?:\/|$|\.)/iu;

const OFFICIAL_SOCIAL_RE =
  /^https?:\/\/(?:www\.)?(?:linkedin\.com\/company\/|x\.com\/|twitter\.com\/|facebook\.com\/|instagram\.com\/|youtube\.com\/(?:@|channel\/|c\/))/iu;

const SHARE_SOCIAL_RE = /sharer|share\?|intent\/|\/share\b/iu;

export interface JsonLdJobPosting {
  readonly title: string;
  readonly location: string | null;
}

export interface JsonLdPostalAddress {
  readonly addressLine1?: string;
  readonly addressLine2?: string;
  readonly postalCode?: string;
  readonly city?: string;
  readonly country?: string;
}

export interface JsonLdFacts {
  readonly organizationNames: readonly string[];
  readonly descriptions: readonly string[];
  readonly emails: readonly string[];
  readonly phones: readonly string[];
  readonly faxes?: readonly string[];
  readonly socialLinks: readonly string[];
  readonly products: readonly string[];
  readonly jobPostings: readonly JsonLdJobPosting[];
  readonly foundingYear?: number | null;
  readonly employeeCount?: number | null;
  readonly employeeBand?: string | null;
  readonly addresses?: readonly JsonLdPostalAddress[];
}

export interface HtmlChannelsAndLinks {
  readonly title: string | null;
  readonly metaDescription: string | null;
  readonly roleEmails: readonly string[];
  readonly otherEmails: readonly string[];
  readonly phones: readonly string[];
  readonly faxes?: readonly string[];
  readonly socialLinks: readonly string[];
  readonly hasInquiryForm: boolean;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly statutoryDisclosureUrl?: string | null;
  readonly careersPageUrl: string | null;
}

const DISALLOWED_SWITCHBOARD_PHONE_TYPES: ReadonlySet<NumberType> = new Set([
  'MOBILE',
  'PAGER',
  'VOICEMAIL',
  'PREMIUM_RATE',
  'SHARED_COST',
]);

/**
 * Unmistakable country mobile prefixes (also catches synthetic test numbers like
 * `+49 170 5550 777` where libphonenumber metadata may not classify a fake subscriber block).
 */
const MOBILE_PREFIX_RE =
  /^(?:\+491[567]\d|01[567]\d{7,}|\+447[1-9]\d{8}|\+33[67]\d{8}|\+393\d{7,9}|\+34(?:6|7[1-9])\d{7}|\+316\d{8}|\+436[5-9]\d{6,10}|\+417[5-9]\d{7}|\+324[5-9]\d{7}|\+905\d{9}|\+861[3-9]\d{9}|\+614\d{8})$/u;
const UK_NATIONAL_MOBILE_RE = /^07[1-9]\d{8}$/u;

const PHONE_EXT_STRIP_RE = /\s*(?:ext\.?|extension|app\.?|dw\.?|durchwahl|x)\s*\d{1,6}\s*$/iu;

export function normalizeSwitchboardPhoneValue(raw: string): string | null {
  const withoutTel = raw.trim().replace(/^tel:\s*/iu, '');
  const withoutExt = withoutTel.replace(PHONE_EXT_STRIP_RE, '').trim();
  const normalizedIntl = withoutExt
    .replace(/^00(?=[1-9])/u, '+')
    .replace(/^(\+\d{1,3})\s*\(0\)\s*/u, '$1');
  const compact = normalizedIntl.replace(/[^\d+]/gu, '');
  if (!compact) return null;
  const cleaned = compact.startsWith('+')
    ? `+${compact.slice(1).replace(/\+/gu, '')}`
    : compact.replace(/\+/gu, '');
  const digits = cleaned.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (!COMPANY_CHANNEL_PHONE_SHAPE.test(cleaned)) return null;
  return cleaned;
}

export function isLikelyMobilePhone(
  normalizedPhone: string,
  countryHint?: CountryCode,
): boolean {
  const compact = normalizedPhone.replace(/[\s().-]+/gu, '');
  if (MOBILE_PREFIX_RE.test(compact)) return true;
  if (countryHint === 'GB' && UK_NATIONAL_MOBILE_RE.test(compact)) return true;
  const parsed = compact.startsWith('+')
    ? parsePhoneNumberFromString(compact)
    : countryHint
      ? parsePhoneNumberFromString(compact, countryHint)
      : undefined;
  if (!parsed) return false;
  const type = parsed.getType();
  return Boolean(type && DISALLOWED_SWITCHBOARD_PHONE_TYPES.has(type));
}

const FAX_LABEL_RE =
  /(?:^|[\s|·•/;,()])(?:(?:tele)?(?:fax|faks)\b[\s:.\-–—]*|fx\b\.?\s*[:.\-–—]?\s*(?=[+0(])|f(?:\.?\s*:\s*|\.\s+|\s+)(?=[+0(]))/iu;
const PERSONAL_OR_MOBILE_LABEL_RE =
  /\b(?:mobil(?:e)?|handy|cell(?:ular)?|gsm|whatsapp|durchwahl|direkt(?:wahl)?|direct(?:\s*line)?|privat(?:e)?|personal|portable|cellulare|m[oó]vil|cep)\b/iu;
const CORPORATE_SWITCHBOARD_LABEL_RE =
  /\b(?:zentrale|telefonzentrale|switchboard|reception|empfang|headquarters|hq|main(?:\s*(?:line|office|tel|phone|number))?|general(?:\s*(?:enquiries|inquiries|tel|phone))?|office|b[uü]ro|sales|vertrieb|service|support|kundenservice|customer\s*(?:service|support)|hotline|central(?:a|e|ino)?|standard|accueil|santral|niederlassung|branch|filiale|standort|sourcing\s*office|qc\s*office)\b/iu;
const GENERIC_PHONE_LABEL_RE =
  /(?:^|[\s|·•/;,()])(?:tel(?:efon|ephone|efono|éphone|éfone)?\.?|phone|fon\.?|call|t(?:\.?\s*:|\.\s+|\s+(?=[+0(])))\s*[:.\-–—]?\s*/iu;
const STAFF_CONTAINER_SELECTOR =
  '[class*="team" i], [id*="team" i], [class*="staff" i], [id*="staff" i], [class*="person" i], [class*="member" i], [class*="employee" i], [class*="ansprechpartner" i], [class*="contact-person" i], [class*="vcard" i], [class*="author" i], [class*="leadership" i]';
const CORPORATE_SECTION_HEADING_RE =
  /\b(?:kontakt|contact|impressum|imprint|legal|headquarters|hq|standort|zentrale|office|company|unternehmen|about|[uü]ber\s+uns|address|adresse|location|standorte|branches|niederlassungen|footer|customer\s+service|kundenservice|sales|vertrieb|support)\b/iu;
const CORPORATE_LEGAL_SUFFIX_RE =
  /\b(?:gmbh|mbh|ag|kg|ohg|ug|ltd|limited|plc|llc|inc|corp|corporation|sas|sarl|sa|s\.?r\.?l\.?|s\.?p\.?a\.?|b\.?v\.?|n\.?v\.?|a\.?s\.?|oy|ab|s\.?l\.?|co\.?)\b/iu;
const PERSON_ROLE_TITLE_RE =
  /\b(?:vertriebsleiter(?:in)?|gesch[aä]ftsf[uü]hrer(?:in)?|prokurist(?:in)?|einkaufsleiter(?:in)?|ansprechpartner(?:in)?|verkaufsleiter(?:in)?|abteilungsleiter(?:in)?|projektleiter(?:in)?|sales\s*(?:manager|director|rep(?:resentative)?|engineer|lead)|purchasing\s*(?:manager|director)|procurement\s*(?:manager|director)|managing\s*director|account\s*manager|key\s*account|export\s*manager|general\s*manager|operations\s*manager|head\s+of\b|vice\s+president|directeur|responsable|direttore|gerente|ceo|cfo|cto|coo)\b/iu;
const PHONE_SPAN_EXTRACT_RE =
  /(?:\+|00)?(?:\(\d{1,4}\)|\d{1,4})[\s()./\-–—]*(?:\(0\)[\s()./\-–—]*)?(?:\d[\s()./\-–—]*){5,16}(?:\s*(?:ext\.?|extension|app\.?|dw\.?|durchwahl|x)\s*\d{1,6})?/gu;

function looksLikePersonHeading(text: string): boolean {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  if (!cleaned || cleaned.length > 64) return false;
  if (/[0-9@:/|]/.test(cleaned)) return false;
  if (CORPORATE_SECTION_HEADING_RE.test(cleaned) || CORPORATE_LEGAL_SUFFIX_RE.test(cleaned)) {
    return false;
  }
  const stripped = cleaned.replace(/^(?:dr\.?|prof\.?|dipl\.?-ing\.?|herr|frau|mr\.?|mrs\.?|ms\.?|mme\.?|ing\.?)\s+/iu, '').trim();
  const words = stripped.split(/\s+/u);
  if (words.length < 2 || words.length > 4) return false;
  return words.every((w) => /^\p{Lu}[\p{L}'’-]{1,24}$/u.test(w) || /^(?:von|van|de|del|della|da|di|du|la|le)$/iu.test(w));
}

function extractNormalizedPhonesFromSpan(text: string): string[] {
  const out: string[] = [];
  PHONE_SPAN_EXTRACT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PHONE_SPAN_EXTRACT_RE.exec(text)) !== null) {
    const raw = match[0]!;
    // Reject obvious ISO / European dates (2024-05-12 / 12.05.2024).
    if (/^(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}$/u.test(raw.trim())) continue;
    if (/^\d{1,2}[-./]\d{1,2}[-./](?:19|20)\d{2}$/u.test(raw.trim())) continue;
    const normalized = normalizeSwitchboardPhoneValue(raw);
    if (normalized) out.push(normalized);
  }
  return out;
}

/**
 * Extracts ONLY corporate switchboard/department phones (M1) and separates faxes
 * as display-only values. Excludes personal direct lines (in staff/team containers
 * or following a person name/role heading) and mobile numbers (by label or prefix/libphonenumber).
 */
function extractSwitchboardPhonesAndFaxes(html: string): {
  phones: string[];
  faxes: string[];
} {
  if (!html) return { phones: [], faxes: [] };
  const phones: string[] = [];
  const faxes: string[] = [];
  const seenPhones = new Set<string>();
  const seenFaxes = new Set<string>();

  const pushFax = (raw: string) => {
    const norm = normalizeSwitchboardPhoneValue(raw);
    if (!norm) return;
    const key = norm.replace(/\D/gu, '');
    if (seenFaxes.has(key) || faxes.length >= 5) return;
    seenFaxes.add(key);
    faxes.push(norm);
  };

  const pushSwitchboardPhone = (raw: string) => {
    const norm = normalizeSwitchboardPhoneValue(raw);
    if (!norm || isLikelyMobilePhone(norm)) return;
    const key = norm.replace(/\D/gu, '');
    if (seenFaxes.has(key) || seenPhones.has(key) || phones.length >= 15) return;
    seenPhones.add(key);
    phones.push(norm);
  };

  try {
    const bounded = html
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
      .slice(0, MAX_GROUP_NARRATIVE_HTML_CHARS);
    const { document } = parseHTML(bounded);
    const root = document.body ?? document.documentElement;
    if (!root) return { phones, faxes };

    const staffContainers = new Set<object>();
    for (const el of root.querySelectorAll(STAFF_CONTAINER_SELECTOR)) {
      staffContainers.add(el);
    }
    // Also detect unlabeled compact person cards containing a personal (non-role) mailto alongside a heading/title.
    for (const el of root.querySelectorAll('div, article, li, section')) {
      if (staffContainers.has(el)) continue;
      const textLen = (el.textContent ?? '').trim().length;
      if (textLen === 0 || textLen > 500) continue;
      const mailLinks = el.querySelectorAll('a[href^="mailto:" i]');
      if (mailLinks.length === 0 || mailLinks.length > 2) continue;
      let hasPersonalEmail = false;
      for (const a of mailLinks) {
        const addr = (a.getAttribute('href') ?? '').replace(/^mailto:/iu, '').split('?', 1)[0]?.trim().toLowerCase() ?? '';
        if (addr.includes('@') && !isRoleEmail(addr)) {
          hasPersonalEmail = true;
          break;
        }
      }
      if (!hasPersonalEmail) continue;
      const heading = el.querySelector('h2, h3, h4, h5, h6, strong, b');
      if (
        (heading && looksLikePersonHeading(heading.textContent ?? '')) ||
        PERSON_ROLE_TITLE_RE.test(el.textContent ?? '')
      ) {
        staffContainers.add(el);
      }
    }

    const isInsideStaffContainer = (el: unknown): boolean => {
      let cur = el as { parentElement?: unknown } | null;
      while (cur) {
        if (staffContainers.has(cur)) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    };

    const isInsideFooterOrAddress = (el: unknown): boolean => {
      let cur = el as { tagName?: string; parentElement?: unknown } | null;
      while (cur) {
        const tag = cur.tagName?.toLowerCase();
        if (tag === 'footer' || tag === 'address') return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    };

    let inPersonSection = false;
    const elements = root.querySelectorAll('h1, h2, h3, h4, h5, h6, p, li, dt, dd, tr, address, footer, a[href^="tel:" i]');
    const processedTelLinks = new Set<object>();

    for (const el of elements) {
      const tag = el.tagName.toLowerCase();
      if (tag === 'footer' || tag === 'address') {
        inPersonSection = false;
        continue;
      }
      if (isInsideStaffContainer(el)) {
        for (const a of el.querySelectorAll('a[href^="tel:" i]')) processedTelLinks.add(a);
        continue;
      }

      if (tag === 'a') {
        if (processedTelLinks.has(el)) continue;
        processedTelLinks.add(el);
        if (inPersonSection) continue;
        const parentText = (el.parentElement?.textContent ?? '').replace(/\s+/gu, ' ').trim();
        if (FAX_LABEL_RE.test(parentText)) {
          pushFax(el.getAttribute('href') ?? '');
          continue;
        }
        if (PERSONAL_OR_MOBILE_LABEL_RE.test(parentText) || PERSON_ROLE_TITLE_RE.test(parentText)) {
          continue;
        }
        pushSwitchboardPhone(el.getAttribute('href') ?? '');
        continue;
      }

      const rawText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (!rawText) continue;

      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
        if (CORPORATE_SECTION_HEADING_RE.test(rawText) || CORPORATE_LEGAL_SUFFIX_RE.test(rawText)) {
          inPersonSection = false;
        } else if (looksLikePersonHeading(rawText)) {
          inPersonSection = true;
        }
        continue;
      }

      if (rawText.length <= 80 && PERSON_ROLE_TITLE_RE.test(rawText) && !CORPORATE_SWITCHBOARD_LABEL_RE.test(rawText) && extractNormalizedPhonesFromSpan(rawText).length === 0) {
        inPersonSection = true;
        continue;
      }

      // Mark any nested tel: links handled by this block so they aren't double-processed as standalone links.
      const nestedTelLinks = [...el.querySelectorAll('a[href^="tel:" i]')];
      for (const a of nestedTelLinks) processedTelLinks.add(a);

      const inFooter = isInsideFooterOrAddress(el);
      if (inFooter) inPersonSection = false;

      const segments = rawText.split(/[|·•;\n]+/u).map((s) => s.trim()).filter(Boolean);
      for (const seg of segments) {
        // 1) Separate fax segments first -> display-only faxes, never company phone channel.
        let phonePart = seg;
        const faxMatch = FAX_LABEL_RE.exec(seg);
        if (faxMatch) {
          const afterFax = seg.slice(faxMatch.index + faxMatch[0].length);
          for (const faxNum of extractNormalizedPhonesFromSpan(afterFax)) {
            pushFax(faxNum);
          }
          phonePart = seg.slice(0, faxMatch.index).trim();
        }
        if (!phonePart) continue;

        // 2) Never admit mobile / direct / personal-labeled numbers.
        if (PERSONAL_OR_MOBILE_LABEL_RE.test(phonePart)) continue;

        // 3) Explicit corporate switchboard / department / office label (always corporate even after a person block).
        const hasCorporateLabel = CORPORATE_SWITCHBOARD_LABEL_RE.test(phonePart);
        if (hasCorporateLabel) {
          inPersonSection = false;
          for (const num of extractNormalizedPhonesFromSpan(phonePart)) {
            pushSwitchboardPhone(num);
          }
          continue;
        }

        // 4) Generic Tel/Phone label: ONLY outside person context and not paired with a person role/title.
        if (inPersonSection || PERSON_ROLE_TITLE_RE.test(phonePart)) {
          continue;
        }
        const hasGenericPhoneLabel = GENERIC_PHONE_LABEL_RE.test(phonePart);
        if (hasGenericPhoneLabel || inFooter) {
          const candidates = extractNormalizedPhonesFromSpan(phonePart);
          if (candidates.length > 0) {
            for (const num of candidates) pushSwitchboardPhone(num);
          }
        }
      }

      // Also check nested tel: links whose visible label didn't contain digits (e.g. `<a href="tel:+49...">Call us</a>`).
      if (!inPersonSection && nestedTelLinks.length > 0 && !FAX_LABEL_RE.test(rawText) && !PERSONAL_OR_MOBILE_LABEL_RE.test(rawText) && !PERSON_ROLE_TITLE_RE.test(rawText)) {
        for (const a of nestedTelLinks) {
          pushSwitchboardPhone(a.getAttribute('href') ?? '');
        }
      }
    }
  } catch {
    return { phones, faxes };
  }

  return { phones, faxes };
}

function uniqueCapped(values: Iterable<string>, cap = MAX_ARRAY_ITEMS): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= cap) break;
  }
  return out;
}

/**
 * Law 1 (#30): DOM-denoised visible body text (strips script/style/noscript/svg/nav/header/footer/aside).
 * Thin-page Crawl4AI fallback MUST use this length (< 200), never Readability length.
 */
/** Registration disclosures often live in the footer omitted from business-profile text. */
export function websiteLegalText(html: string): string {
  return decodeHtmlEntities(html.replace(/<!--[^]*?-->/gu, ' ')
    .replace(/<(script|style|noscript|template)\b[^>]*>[^]*?<\/\1>/giu, ' ')
    .replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ');
}

function cleanedBodyHtml(html: string): string {
  if (!html) return '';
  const bodyMatch = html.match(/<body\b[^>]*>([\s\S]*?)<\/body>/iu);
  const source = stripCookieConsentOverlays(bodyMatch ? bodyMatch[1]! : html);
  return source
    .replace(/<!--[\s\S]*?-->/gu, ' ')
    .replace(/<(script|style|noscript|svg|template|nav|header|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ');
}

export function extractCompanyAboutText(html: string): string {
  const blocks = cleanedBodyHtml(html).match(/<(h[1-6]|p)\b[^>]*>[\s\S]*?<\/\1>/giu) ?? [];
  const text = blocks.map(block => decodeHtmlEntities(block.replace(/<[^>]+>/gu, ' ')).replace(/\s+/gu, ' ').trim())
    .filter(Boolean).join('\n').slice(0, MAX_VISIBLE_TEXT_CHARS);
  // Keep the ordinary view too: some sites publish their narrative in divs instead of paragraphs.
  return [text, extractSalesPageText(html)].filter(Boolean).join('\n');
}

/** Bounded first-party narrative for group checks when the ordinary about excerpt was clipped. */
export function extractCompanyGroupNarrative(html: string): string {
  try {
    const rawBody = html.match(/<body(?=[\s>])[^<>]*>([\s\S]*?)(?:<\/body\s*>|$)/iu)?.[1] ?? html;
    const bounded = rawBody.replace(
      /<!--[\s\S]*?(?:-->|$)|<(script|style|noscript|svg|template)(?=[\s/>])[^<>]*?(?:\/>|>[\s\S]*?(?:<\/\1\s*>|$))/giu,
      ' ',
    ).slice(0, MAX_GROUP_NARRATIVE_HTML_CHARS);
    const { document } = parseHTML('<html><body>' + bounded + '</body></html>');
    const body = document.body;
    for (const node of body.querySelectorAll(
      'script, style, noscript, svg, template, nav, header, footer, aside, [role="navigation"], [role="menu"], [hidden], [aria-hidden="true"]',
    )) node.remove();
    const main = body.querySelector('main, [role="main"]') ?? body;
    const blocks: string[] = [];
    let remaining = MAX_VISIBLE_TEXT_CHARS;
    for (const node of main.querySelectorAll('h1, h2, h3, h4, h5, h6, p')) {
      const text = stripCookieBoilerplateText(node.textContent ?? '');
      if (!text) continue;
      blocks.push(text.slice(0, remaining));
      remaining -= text.length + 1;
      if (remaining <= 0) break;
    }
    return blocks.join('\n');
  } catch {
    // A malformed page can still provide the original excerpt and registry evidence.
    return '';
  }
}

export function extractSalesPageText(html: string): string {
  const body = cleanedBodyHtml(html);
  const flat = visibleTextFromBody(body);
  const blocks = body.split(/<\/?(?:h[1-6]|p|li|div|br|tr|td|section|article)\b[^>]*>/giu);
  // Replace spaces in the canonical text only. Boilerplate removal, inline tags,
  // punctuation and the length cutoff therefore give both views the same hash.
  const words = flat.split(' ');
  const output: string[] = [];
  let cursor = 0;
  for (const block of blocks) {
    if (cursor >= words.length) break;
    let separator = '\n';
    for (const word of decodeHtmlEntities(block.replace(/<[^>]+>/gu, ' ')).trim().split(/\s+/u)) {
      if (word !== words[cursor]) continue;
      output.push(cursor ? separator : '', word);
      separator = ' ';
      cursor++;
    }
  }
  if (cursor < words.length) output.push(cursor ? ' ' : '', words.slice(cursor).join(' '));
  return output.join('');
}

export function extractVisibleBodyText(html: string): string {
  return visibleTextFromBody(cleanedBodyHtml(html));
}

function visibleTextFromBody(body: string): string {
  const cleaned = body.replace(/<[^>]+>/gu, ' ');
  return stripCookieBoilerplateText(decodeHtmlEntities(cleaned))
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, MAX_VISIBLE_TEXT_CHARS);
}

export function isThinHtmlPage(visibleText: string, threshold = THIN_VISIBLE_TEXT_THRESHOLD): boolean {
  return visibleText.trim().length < threshold;
}

export function isPdfBodyContent(text: string): boolean {
  return text.trimStart().startsWith('%PDF-');
}

function collectJsonLdNodes(node: unknown, out: Record<string, unknown>[], depth = 0): void {
  if (depth > 10 || out.length >= 256 || !node || typeof node !== 'object') return;
  if (Array.isArray(node)) {
    for (const item of node) collectJsonLdNodes(item, out, depth + 1);
    return;
  }
  const record = node as Record<string, unknown>;
  if (nodeTypes(record).includes('person')) return;
  out.push(record);
  if (Array.isArray(record['@graph'])) collectJsonLdNodes(record['@graph'], out, depth + 1);
  for (const nestedKey of ['contactPoint', 'department', 'publisher'] as const) {
    if (record[nestedKey]) collectJsonLdNodes(record[nestedKey], out, depth + 1);
  }
}

function stringList(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  if (Array.isArray(value)) return value.filter((item): item is string => typeof item === 'string');
  return [];
}

function nodeTypes(record: Record<string, unknown>): string[] {
  return stringList(record['@type']).map((item) => item.toLowerCase());
}

function parseJsonLdFoundingYear(raw: unknown): number | null {
  if (typeof raw === 'number' && isSafeFoundedYear(raw)) return raw;
  if (typeof raw !== 'string') return null;
  const match = /\b((?:16|17|18|19|20)\d{2})\b/u.exec(raw.trim());
  if (!match) return null;
  const year = Number(match[1]);
  return isSafeFoundedYear(year) ? year : null;
}

function parsePositiveSafeCount(raw: unknown): number | null {
  const num =
    typeof raw === 'number'
      ? raw
      : typeof raw === 'string' && /^\d{1,8}$/u.test(raw.trim())
        ? Number(raw.trim())
        : Number.NaN;
  if (!Number.isSafeInteger(num) || num < 1 || num > 10_000_000) return null;
  return num;
}

function parseJsonLdEmployees(raw: unknown): { count: number | null; band: string | null } {
  const direct = parsePositiveSafeCount(raw);
  if (direct !== null) return { count: direct, band: null };
  if (typeof raw === 'string') {
    const cleaned = normalizeSingleLineText(raw);
    if (cleaned && isSafeEmployeeBand(cleaned)) return { count: null, band: cleaned };
    return { count: null, band: null };
  }
  if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
    const rec = raw as Record<string, unknown>;
    const val = parsePositiveSafeCount(rec.value);
    if (val !== null) return { count: val, band: null };
    const min = parsePositiveSafeCount(rec.minValue);
    const max = parsePositiveSafeCount(rec.maxValue);
    if (min !== null && max !== null && min <= max) {
      const band = `${min}-${max}`;
      if (isSafeEmployeeBand(band)) return { count: null, band };
    }
    if (min !== null && max === null) {
      const band = `${min}+`;
      if (isSafeEmployeeBand(band)) return { count: null, band };
    }
  }
  return { count: null, band: null };
}

function parseJsonLdPostalAddress(raw: unknown): JsonLdPostalAddress | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = raw as Record<string, unknown>;
  const streetRaw = normalizeSingleLineText(rec.streetAddress);
  const addressLine1 =
    streetRaw && isSafeBusinessText(streetRaw, 200, 600) ? streetRaw : undefined;
  const postalRaw = normalizeSingleLineText(rec.postalCode);
  const postalCode = postalRaw && isSafePostalCode(postalRaw) ? postalRaw : undefined;
  const cityRaw = normalizeSingleLineText(rec.addressLocality);
  const city = cityRaw && isSafeBusinessText(cityRaw, 120, 360) ? cityRaw : undefined;
  const countryRaw =
    typeof rec.addressCountry === 'string'
      ? rec.addressCountry
      : rec.addressCountry && typeof rec.addressCountry === 'object' && !Array.isArray(rec.addressCountry)
        ? (rec.addressCountry as Record<string, unknown>).name
        : undefined;
  const country = normalizeCountryValue(countryRaw) ?? undefined;
  if (!addressLine1 && !postalCode && !city) return null;
  return {
    ...(addressLine1 ? { addressLine1 } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(city ? { city } : {}),
    ...(country ? { country } : {}),
  };
}

export function extractJsonLdFacts(html: string): JsonLdFacts {
  const organizationNames: string[] = [];
  const descriptions: string[] = [];
  const emails: string[] = [];
  const phones: string[] = [];
  const faxes: string[] = [];
  const socialLinks: string[] = [];
  const products: string[] = [];
  const jobPostings: JsonLdJobPosting[] = [];
  let foundingYear: number | null = null;
  let employeeCount: number | null = null;
  let employeeBand: string | null = null;
  const addresses: JsonLdPostalAddress[] = [];
  const seenAddresses = new Set<string>();

  const scriptRe = /<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu;
  let match: RegExpExecArray | null;
  while ((match = scriptRe.exec(html)) !== null) {
    const raw = match[1]?.trim();
    if (!raw || raw.length > 200_000) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      continue;
    }
    const nodes: Record<string, unknown>[] = [];
    collectJsonLdNodes(parsed, nodes);
    for (const node of nodes) {
      const types = nodeTypes(node);
      const isOrgNode = types.some(
        (t) => t.includes('organization') || t.includes('localbusiness') || t.includes('corporation'),
      );
      const isContactPointNode = types.includes('contactpoint');
      if (isOrgNode) {
        if (typeof node.name === 'string') organizationNames.push(node.name);
        if (typeof node.description === 'string') descriptions.push(node.description);
        if (foundingYear === null) {
          foundingYear = parseJsonLdFoundingYear(node.foundingDate);
        }
        if (employeeCount === null && employeeBand === null && node.numberOfEmployees !== undefined) {
          const parsedEmployees = parseJsonLdEmployees(node.numberOfEmployees);
          if (parsedEmployees.count !== null) employeeCount = parsedEmployees.count;
          else if (parsedEmployees.band !== null) employeeBand = parsedEmployees.band;
        }
        const rawAddresses = Array.isArray(node.address) ? node.address : node.address ? [node.address] : [];
        for (const candidateAddr of rawAddresses) {
          if (addresses.length >= 3) break;
          const parsedAddr = parseJsonLdPostalAddress(candidateAddr);
          if (!parsedAddr) continue;
          const key = JSON.stringify(parsedAddr).toLowerCase();
          if (seenAddresses.has(key)) continue;
          seenAddresses.add(key);
          addresses.push(parsedAddr);
        }
      }
      if (types.includes('product') && typeof node.name === 'string') {
        products.push(node.name);
      }
      if (types.includes('jobposting') && typeof node.title === 'string') {
        const loc =
          typeof node.jobLocation === 'string'
            ? node.jobLocation
            : typeof (node.jobLocation as Record<string, unknown> | undefined)?.name === 'string'
              ? String((node.jobLocation as Record<string, unknown>).name)
              : null;
        jobPostings.push({ title: node.title.trim(), location: loc });
      }
      for (const email of stringList(node.email)) {
        const cleaned = email.replace(/^mailto:/iu, '').trim().toLowerCase();
        if (cleaned.includes('@')) emails.push(cleaned);
      }
      if (isOrgNode || isContactPointNode) {
        for (const tel of stringList(node.telephone)) {
          const normalized = normalizeSwitchboardPhoneValue(tel);
          if (normalized && !isLikelyMobilePhone(normalized)) phones.push(normalized);
        }
        for (const fax of stringList(node.faxNumber)) {
          const normalized = normalizeSwitchboardPhoneValue(fax);
          if (normalized) faxes.push(normalized);
        }
      }
      for (const sameAs of stringList(node.sameAs)) {
        if (OFFICIAL_SOCIAL_RE.test(sameAs) && !SHARE_SOCIAL_RE.test(sameAs)) {
          socialLinks.push(sameAs.replace(/[).,]+$/u, ''));
        }
      }
    }
  }

  return {
    organizationNames: uniqueCapped(organizationNames, 10),
    descriptions: uniqueCapped(descriptions, 5),
    emails: uniqueCapped(emails, 15),
    phones: uniqueCapped(phones, 10),
    ...(faxes.length > 0 ? { faxes: uniqueCapped(faxes, 5) } : {}),
    socialLinks: uniqueCapped(socialLinks, 10),
    products: uniqueCapped(products, 20),
    jobPostings: jobPostings.slice(0, 10),
    ...(foundingYear !== null ? { foundingYear } : {}),
    ...(employeeCount !== null ? { employeeCount } : {}),
    ...(employeeBand !== null ? { employeeBand } : {}),
    ...(addresses.length > 0 ? { addresses } : {}),
  };
}

export function extractTitle(html: string): string | null {
  const m = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/iu);
  if (!m) return null;
  const text = decodeHtmlEntities(m[1]!).replace(/\s+/gu, ' ').trim();
  return text ? text.slice(0, 300) : null;
}

function extractMetaDescription(html: string): string | null {
  const m =
    html.match(/<meta\b[^>]*name=["']description["'][^>]*content=["']([^"']+)["'][^>]*>/iu) ??
    html.match(/<meta\b[^>]*content=["']([^"']+)["'][^>]*name=["']description["'][^>]*>/iu);
  if (!m) return null;
  const text = decodeHtmlEntities(m[1]!).replace(/\s+/gu, ' ').trim();
  return text ? text.slice(0, 600) : null;
}

function isSameCompanyHost(candidateHost: string, baseDomain: string): boolean {
  const normalizedCandidate = candidateHost.replace(/^www\./iu, '').toLowerCase();
  const normalizedBase = baseDomain.replace(/^www\./iu, '').toLowerCase();
  return normalizedCandidate === normalizedBase;
}

function isRoleEmail(email: string): boolean {
  const local = email.split('@', 1)[0] ?? '';
  return ROLE_EMAIL_LOCAL_RE.test(local);
}

function hasUsableInquiryForm(html: string): boolean {
  if (hasContactForm(html)) return true;
  const formRe = /<form\b([^>]*)>([\s\S]*?)<\/form>/giu;
  let m: RegExpExecArray | null;
  while ((m = formRe.exec(html)) !== null) {
    const attrs = m[1] ?? '';
    const body = m[2] ?? '';
    if (/(?:role=["']search["']|search-form|login|signin|password)/iu.test(attrs)) continue;
    const hasEmailOrTextarea = /<textarea\b|type=["']email["']|name=["'][^"']*email/iu.test(body);
    if (hasEmailOrTextarea) return true;
  }
  return false;
}

export function extractHtmlChannelsAndLinks(
  html: string,
  pageUrl: string,
  domain: string,
): HtmlChannelsAndLinks {
  const jsonLd = extractJsonLdFacts(html);
  const visibleText = extractVisibleBodyText(html);
  const publicContacts = extractPublicContacts([{ url: pageUrl, text: visibleText }]);

  const svgContacts = contactImageOcrEnabled()
    ? extractInlineSvgContactsFromHtml(html, pageUrl)
    : null;
  const allEmails: string[] = [
    ...jsonLd.emails,
    ...extractCfEmails(html, 30),
    ...extractHtmlMailtoEmails(html, 30),
    ...decodeObfuscatedEmails(websiteLegalText(html), 30),
    ...(svgContacts ? svgContacts.emails : []),
  ];
  const switchboard = extractSwitchboardPhonesAndFaxes(html);
  const allPhones: string[] = [
    ...jsonLd.phones,
    ...switchboard.phones,
    ...(svgContacts
      ? svgContacts.phones
          .map((p) => normalizeSwitchboardPhoneValue(p))
          .filter((p): p is string => p !== null && !isLikelyMobilePhone(p))
      : []),
  ];
  const allFaxes: string[] = [...(jsonLd.faxes ?? []), ...switchboard.faxes];
  const allSocials: string[] = [...jsonLd.socialLinks];
  for (const contact of publicContacts) {
    if (contact.type === 'email') allEmails.push(contact.value);
    else if (contact.type === 'social' && OFFICIAL_SOCIAL_RE.test(contact.value)) allSocials.push(contact.value);
  }

  let contactPageUrl: string | null = null;
  let impressumUrl: string | null = null;
  let statutoryDisclosureUrl: string | null = null;
  let careersPageUrl: string | null = null;

  let base: URL | null = null;
  try {
    base = new URL(pageUrl);
  } catch {
    base = null;
  }

  const hrefRe = /href\s*=\s*(?:"([^"]{1,1000})"|'([^']{1,1000})')/giu;
  let m: RegExpExecArray | null;
  while ((m = hrefRe.exec(html)) !== null) {
    const rawHref = decodeHtmlEntities(m[1] ?? m[2] ?? '').trim();
    if (!rawHref || rawHref.startsWith('#')) continue;
    if (/^mailto:/iu.test(rawHref)) {
      const email = rawHref.replace(/^mailto:/iu, '').split('?', 1)[0]?.trim().toLowerCase() ?? '';
      if (email.includes('@') && !email.includes('%')) allEmails.push(email);
      continue;
    }
    if (/^tel:/iu.test(rawHref)) {
      // Handled strictly by extractSwitchboardPhonesAndFaxes (with staff/fax/mobile guards).
      continue;
    }
    if (!base) continue;
    let resolved: URL;
    try {
      resolved = new URL(rawHref, base);
    } catch {
      continue;
    }
    // Strict scheme allowlist (automatically blocks javascript:, data:, vbscript:, etc.).
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') continue;
    const cleanUrl = `${resolved.origin}${resolved.pathname}`.replace(/\/+$/u, '') || `${resolved.origin}/`;
    if (OFFICIAL_SOCIAL_RE.test(resolved.href) && !SHARE_SOCIAL_RE.test(resolved.href)) {
      allSocials.push(resolved.href.replace(/[).,]+$/u, ''));
      continue;
    }
    if (!isSameCompanyHost(resolved.hostname, domain)) continue;
    if (isPdfDocumentUrl(resolved.href)) continue;
    let pathname = resolved.pathname;
    try {
      pathname = decodeURIComponent(pathname);
    } catch {
      /* keep raw pathname */
    }
    if (!impressumUrl && IMPRESSUM_PATH_RE.test(pathname)) {
      impressumUrl = cleanUrl;
    }
    if (!statutoryDisclosureUrl && STATUTORY_DISCLOSURE_PATH_RE.test(pathname)) {
      statutoryDisclosureUrl = cleanUrl;
    }
    if (!contactPageUrl && CONTACT_PATH_RE.test(pathname) && cleanUrl !== pageUrl.replace(/\/+$/u, '')) {
      contactPageUrl = cleanUrl;
    }
    if (!careersPageUrl && CAREERS_PATH_RE.test(pathname)) {
      careersPageUrl = cleanUrl;
    }
  }

  for (const email of extractDeobfuscatedEmailsFromHtml(html, { cap: 30, domain })) {
    allEmails.push(email);
  }

  const dedupedEmails = uniqueCapped(allEmails, 20);
  const roleEmails = dedupedEmails.filter(isRoleEmail);
  const otherEmails = dedupedEmails.filter((email) => !isRoleEmail(email));

  const dedupedFaxes = uniqueCapped(allFaxes, 5);
  const faxDigitKeys = new Set(dedupedFaxes.map((f) => f.replace(/\D/gu, '')));
  const dedupedPhones = uniqueCapped(
    allPhones.filter((p) => !faxDigitKeys.has(p.replace(/\D/gu, ''))),
    15,
  );

  return {
    title: extractTitle(html),
    metaDescription: extractMetaDescription(html),
    roleEmails,
    otherEmails,
    phones: dedupedPhones,
    ...(dedupedFaxes.length > 0 ? { faxes: dedupedFaxes } : {}),
    socialLinks: uniqueCapped(allSocials, 15),
    hasInquiryForm: hasUsableInquiryForm(html),
    contactPageUrl: contactPageUrl ?? impressumUrl,
    impressumUrl,
    statutoryDisclosureUrl: impressumUrl ?? statutoryDisclosureUrl,
    careersPageUrl,
  };
}
