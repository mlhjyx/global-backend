import { isBuyerContact } from '../../enrichment/buyer-contact';
import { createHash } from 'node:crypto';
import { findPhoneNumbersInText } from 'libphonenumber-js/max';
import { cleanEmail } from '../../acquisition/clean';
import { normalizePhoneCountryHint } from '../company-channel-phone-guard';
import type { CompanyChannelInput, CompanyChannelSourceType } from '../company-contact-channel';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import { classifyContactEmail, isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { parseSourcePublishedAt, safeNonSocialSourceUrl } from '../contact-provenance';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import type { NumberPageLocation, NumberSourceType } from '../number-attribution';
import { normEvalName } from '../page-person-contact-verifier';
import type {
  CompanyProcurementEvidenceInput,
  ProviderContactRecord,
  WebsitePersonEvidenceDetails,
} from '../provider-contract';
import { classifyPersonalSocialOrImUrl } from '../shared-contact-channel-extractor';
import { attachWebsiteAvatarCandidates } from './website-avatar';
import { websiteObservationDigest } from '../website-observation';
import type { ExtractedCompanyEntry, ExtractedPerson } from './contact-extraction';
import { isThirdPartyCompanyAttribution } from './contact-quality-filter';
import { isPreviousRoleTitleText } from './team-context-title';
import { companyEmailDomain } from './website-mailbox';
import {
  canonicalizeSocialUrlForLookup,
  containsWholePhraseTokens,
  foldForQuoteMatch,
  foldWords,
  isNewsPageUrl,
  prepareWebsitePage,
  textLooksLikeUnindexedPersonName,
  type WebsitePageSnapshot,
} from './website-page-snapshot';
import {
  buildSameCardEmailMatcher,
  emailAlignsWithSameCardPerson,
} from './website-person-card-evidence';
import {
  emailMatchesPersonV3,
  emailMatchesPersonV5,
  isCompanyFunctionalMailbox,
  isPlaceholderPersonalEmail,
  type WebsitePageInput,
  type WebsitePersonCandidate,
} from './website-personal-email';

type Person = Pick<
  ProviderContactRecord,
  | 'fullName'
  | 'title'
  | 'appointedOn'
  | 'roleStatus'
  | 'affiliationStatus'
  | 'email'
  | 'additionalEmails'
  | 'emailSourcePage'
  | 'phone'
  | 'phoneType'
  | 'phoneExt'
  | 'phoneAlsoCompanyHotline'
  | 'phonePageLocation'
  | 'phoneRawLabel'
  | 'additionalPhones'
  | 'whatsapp'
  | 'whatsappAlsoCompanyHotline'
  | 'whatsappPageLocation'
  | 'whatsappRawLabel'
  | 'linkedin'
  | 'xing'
  | 'additionalPoints'
  | 'isTargetRole'
  | 'department'
  | 'seniority'
  | 'buyingRole'
  | 'sourcePublishedAt'
  | 'avatarCandidate'
  | 'pageBinding'
> & {
  /** Model-direct structured extraction payload from `contact.find_decision_makers` (prompt-v3). */
  modelSource?: ExtractedPerson;
};

export interface BindWebsitePeopleOutputs {
  readonly companyChannels?: CompanyChannelInput[];
  readonly publishedNumbers?: PublishedNumberWriteInput[];
  readonly companyEvidence?: CompanyProcurementEvidenceInput[];
  readonly companyEntries?: readonly ExtractedCompanyEntry[];
  readonly pageUpdatedAt?: string;
  readonly pageUpdatedQuote?: string;
  readonly sourceType?: NumberSourceType;
  readonly channelSourceType?: CompanyChannelSourceType;
  readonly avatarExcludedNames?: readonly string[];
}

const HAS_CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const TITLE_CONNECTOR_WORDS = new Set([
  'of', 'the', 'and', 'for', 'in', 'at', 'to', 'de', 'del', 'della', 'delle', 'dei', 'di', 'da',
  'du', 'des', 'la', 'le', 'les', 'el', 'en', 'y', 'e', 'et', 'und', 'der', 'die', 'das', 'für',
  'fuer', 'van', 'voor', 'per', 'para', 'por', 'a', 'o', 'os', 'as', 'i', 'w', 'z', 'na', 'do',
  've', 'och', 'og', 'ja',
]);
const SECTION_HEADING_TAGS = new Set(['h1', 'h2', 'h3', 'th', 'caption', 'legend']);

function collapseInlineCjkSpaces(text: string): string {
  return text.replace(
    /(?<=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])[ \t\u00A0\u3000]+(?=[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}])/gu,
    '',
  );
}

function matchesPersonNameNorm(haystack: string, nameKey: string): boolean {
  if (!nameKey || !haystack) return false;
  if (containsWholePhraseTokens(haystack, nameKey)) return true;
  if (HAS_CJK_SCRIPT_RE.test(nameKey)) {
    const compactKey = collapseInlineCjkSpaces(nameKey);
    if (compactKey.length >= 2 && collapseInlineCjkSpaces(haystack).includes(compactKey)) {
      return true;
    }
  }
  return false;
}

/** Match explicit same-line "Surname, Given" directory notation without crossing person boundaries. */
function hasCommaInvertedNameInRaw(raw: string, nameKey: string): boolean {
  if (!raw || !nameKey || HAS_CJK_SCRIPT_RE.test(nameKey)) return false;
  const tokens = nameKey.split(/\s+/u).filter(Boolean);
  if (tokens.length < 2 || tokens.length > 3) return false;
  const last = tokens[tokens.length - 1]!;
  const given = tokens.slice(0, -1).join(' ');
  for (const line of raw.split(/\r?\n/u)) {
    if (!line.includes(',')) continue;
    for (const seg of line.split(/[|;\t–—]+/u)) {
      const commaIdx = seg.indexOf(',');
      if (commaIdx <= 0) continue;
      const leftRaw = seg.slice(0, commaIdx).trim();
      const rightRaw = seg.slice(commaIdx + 1).trim();
      if (!leftRaw || !rightRaw) continue;
      const leftNorm = normEvalName(leftRaw.replace(/\S+@\S+/gu, ' '));
      const rightHead = rightRaw.split(/\s*(?:[-:(]|$)/u, 1)[0] ?? '';
      const rightNorm = normEvalName(rightHead.replace(/\S+@\S+/gu, ' '));
      if (leftNorm === last && rightNorm === given) return true;
    }
  }
  return false;
}

function isGroundedTitle(
  titleFold: string,
  fallbackWords: string,
  selfContextWords: string,
  sectionHeadingWords: string,
): boolean {
  if (!titleFold) return false;
  if (containsWholePhraseTokens(fallbackWords, titleFold)) return true;
  if (HAS_CJK_SCRIPT_RE.test(titleFold)) {
    const compactTitle = collapseInlineCjkSpaces(titleFold);
    if (compactTitle.length >= 2) {
      if (collapseInlineCjkSpaces(fallbackWords).includes(compactTitle)) return true;
      if (selfContextWords) {
        const selfCompact = collapseInlineCjkSpaces(selfContextWords);
        const allCompact = collapseInlineCjkSpaces(`${selfContextWords} ${sectionHeadingWords}`);
        for (let i = 1; i < compactTitle.length; i += 1) {
          const left = compactTitle.slice(0, i);
          const right = compactTitle.slice(i);
          const leftOverlap = compactTitle.slice(0, i + 1);
          const pairMatches = (a: string, b: string): boolean =>
            a.length >= 2 &&
            b.length >= 2 &&
            allCompact.includes(a) &&
            allCompact.includes(b) &&
            (selfCompact.includes(a) || selfCompact.includes(b));
          if (pairMatches(left, right) || pairMatches(leftOverlap, right)) {
            return true;
          }
        }
      }
    }
  }
  if (!selfContextWords) return false;
  const meaningful = titleFold
    .split(/\s+/u)
    .filter((tok) => tok.length >= 2 && !TITLE_CONNECTOR_WORDS.has(tok));
  if (meaningful.length < 1) return false;
  let selfHits = 0;
  for (const tok of meaningful) {
    const inSelf = containsWholePhraseTokens(selfContextWords, tok);
    if (inSelf) {
      selfHits += 1;
      continue;
    }
    if (!sectionHeadingWords || !containsWholePhraseTokens(sectionHeadingWords, tok)) {
      return false;
    }
  }
  return selfHits >= 1;
}

const ANNOUNCEMENT_URL_RE =
  /\b(?:appoint(?:ed|ment|s)?|joins?|joined|welcomes?|named as|new (?:[\w-]+ ){0,3}(?:manager|director|ceo))\b/iu;
const CORPORATE_PROXY_ENTITY_RE =
  /(?:represented by|vertreten durch)\s+[^.,;\n]{1,90}\b(?:gmbh|se|ag|ltd|limited|inc|llc|plc|sarl|sas|bv|nv|kg|management|holding)\b/iu;
const CORPORATE_GROUP_OR_PROXY_RE =
  /\b(?:group of companies|across (?:the |our )?group|group\s+(?:ceo|cfo|coo|chief|executive|board|management|leadership)|subsidiar(?:y|ies) of)\b|(?:represented by|vertreten durch)\s+[^.,;\n]{1,90}\b(?:gmbh|se|ag|ltd|limited|inc|llc|plc|sarl|sas|bv|nv|kg|management|holding)\b/iu;
const WITHIN_CORPORATE_GROUP_RE =
  /\b(?:within|across|at|part\s+of)\s+(?:the\s+)?([A-Z][A-Za-z0-9&-]{1,30})\s+Group\b/gu;
const INTERNAL_DIVISION_GROUP_PREFIXES = new Set([
  'product', 'products', 'business', 'working', 'research', 'engineering', 'solutions', 'solution',
  'technology', 'tech', 'development', 'operating', 'operations', 'advisory', 'steering', 'design',
  'sales', 'commercial', 'manufacturing', 'production', 'service', 'services', 'support', 'technical',
  'management', 'leadership', 'executive', 'project', 'projects', 'procurement', 'purchasing',
  'sourcing', 'supply', 'quality', 'marketing', 'finance', 'core', 'industrial', 'electronics',
  'automotive', 'medical', 'energy', 'software', 'hardware', 'digital', 'systems', 'system',
]);

function hasCorporateGroupOrProxySignal(text: string, companyName?: string): boolean {
  if (CORPORATE_GROUP_OR_PROXY_RE.test(text)) return true;
  const companyNorm = foldWords(companyName ?? '');
  if (/\bgroup\b/u.test(companyNorm)) return false;
  for (const m of text.matchAll(WITHIN_CORPORATE_GROUP_RE)) {
    const prefix = (m[1] ?? '').toLowerCase();
    if (!prefix || INTERNAL_DIVISION_GROUP_PREFIXES.has(prefix)) continue;
    return true;
  }
  return false;
}
const OPEN_TENURE_PREFIX_RE = /\b(?:since|seit|ab|from|depuis|dal|desde)\s*(?:19|20)\d{2}\b/iu;
const OPEN_TENURE_SUFFIX_RE = /(?:19|20)\d{2}\s*[-–—]\s*(?:present|now|heute|aktuell|current|oggi|aujourd)/iu;
const CLOSED_YEAR_RANGE_RE = /(?:^|[^\d])(19\d{2}|20\d{2})\s*[-–—]\s*(19\d{2}|20\d{2})(?:$|[^\d])/gu;
const PAST_YEAR_RE = /(?:^|[^\d])(19\d{2}|20\d{2})(?:$|[^\d])/gu;
const EMAIL_STRIP_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;
const PERSONAL_SOCIAL_URL_RE =
  /https?:\/\/[^\s<>"')]+(?:linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/|wa\.me\/|t\.me\/)[^\s<>"')]*/giu;
const PHONE_IN_COMPANY_ENTRY_RE = /(?:\+|00)\d[\d\s().\-–—/]{5,}\d|\b\d{3,5}[-–—]\d{2,5}\b/gu;
const LATIN_OR_CYRILLIC_RE = /[\p{Script=Latin}\p{Script=Cyrillic}]/u;

function buildCompanyWordsForAlignment(name?: string, domain?: string): Set<string> {
  const words = new Set<string>();
  const add = (raw?: string): void => {
    if (!raw) return;
    for (const tok of foldWords(raw).split(/\s+/u)) {
      if (tok.length >= 3) words.add(tok);
    }
  };
  add(name);
  if (domain) {
    const root = domain.toLowerCase().replace(/^www\./u, '').split('.')[0] ?? '';
    add(root.replace(/[-_]+/gu, ' '));
  }
  return words;
}

function titleHasClosedPastYear(raw: string | undefined): boolean {
  if (!raw) return false;
  const noUrlOrEmail = raw
    .replace(EMAIL_STRIP_RE, ' ')
    .replace(/https?:\/\/\S+/giu, ' ');
  if (OPEN_TENURE_PREFIX_RE.test(noUrlOrEmail) || OPEN_TENURE_SUFFIX_RE.test(noUrlOrEmail)) return false;
  const currentYear = new Date().getUTCFullYear();
  for (const m of noUrlOrEmail.matchAll(CLOSED_YEAR_RANGE_RE)) {
    const startYear = Number.parseInt(m[1]!, 10);
    const endYear = Number.parseInt(m[2]!, 10);
    if (startYear >= 1970 && endYear >= startYear && endYear < currentYear) return true;
  }
  // Strip explicit international/long phone numbers WITHOUT eating 8-digit year ranges like "2015–2023".
  const cleaned = noUrlOrEmail.replace(/(?:\+|00|\(0)\d[\d\s().\-–—/]{6,}\d|\b\d[\d\s().\-–—/]{9,}\d\b/gu, ' ');
  for (const m of cleaned.matchAll(PAST_YEAR_RE)) {
    const year = Number.parseInt(m[1]!, 10);
    if (year >= 1970 && year < currentYear) return true;
  }
  return false;
}

function appointmentEvidence(texts: string[], published?: string) {
  const notices = texts.filter((text) => /\b(?:appointed|named as)\b/iu.test(text));
  return {
    present: notices.length > 0,
    historical: notices.some((text) => Boolean(published) || titleHasClosedPastYear(text)),
  };
}

function normalizeIsoDate(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.trim();
  if (/^\d{4}-\d{2}-\d{2}$/u.test(trimmed)) return trimmed;
  const parsed = parseSourcePublishedAt(trimmed);
  return parsed ? parsed.toISOString().slice(0, 10) : undefined;
}

function addUniqueCompanyChannel(list: CompanyChannelInput[] | undefined, entry: CompanyChannelInput): void {
  if (!list) return;
  if (list.some((c) => c.channel === entry.channel && c.value.toLowerCase() === entry.value.toLowerCase())) return;
  list.push(entry);
}

function addUniquePublishedNumber(list: PublishedNumberWriteInput[] | undefined, entry: PublishedNumberWriteInput): void {
  if (!list) return;
  if (list.some((p) => p.channel === entry.channel && p.value === entry.value && (p.phoneExt ?? '') === (entry.phoneExt ?? ''))) {
    return;
  }
  list.push(entry);
}

function addUniqueCompanyEvidence(
  list: CompanyProcurementEvidenceInput[] | undefined,
  entry: CompanyProcurementEvidenceInput,
): void {
  if (!list) return;
  if (list.some((e) => e.kind === entry.kind && e.value === entry.value && e.sourceUrl === entry.sourceUrl)) return;
  list.push(entry);
}

const INLINE_PAREN_HREF_RE = /\s*\((https?:\/\/[^\s()]+)\)/giu;

function buildVerifiedHrefLookup(pageHrefs?: ReadonlySet<string>): ReadonlySet<string> {
  const out = new Set<string>();
  if (!pageHrefs || pageHrefs.size === 0) return out;
  for (const href of pageHrefs) {
    const low = href.trim().toLowerCase();
    if (!low) continue;
    out.add(low);
    const noSlash = low.replace(/\/+$/u, '');
    if (noSlash) out.add(noSlash);
  }
  return out;
}

/**
 * Normalize model-facing `promptText` and verification block text with the exact same rule:
 * strip inline ` (https://...)` annotations ONLY when the URL is a real href in `snapshot.pageHrefs`
 * (e.g., `<a href=".../contact.vcf">Name</a>` rendered as `Name (https://.../contact.vcf)` in promptText).
 * Fabricated URLs not present in `snapshot.pageHrefs` are never stripped and keep failing verification.
 */
function stripVerifiedInlinePageHrefs(text: string, verifiedHrefLookup: ReadonlySet<string>): string {
  if (!text || verifiedHrefLookup.size === 0 || !text.includes('(http')) return text;
  return text.replace(INLINE_PAREN_HREF_RE, (match, rawUrl: string) => {
    const trimmed = rawUrl.replace(/[),.;:]+$/u, '');
    const low = trimmed.toLowerCase();
    if (verifiedHrefLookup.has(low) || verifiedHrefLookup.has(low.replace(/\/+$/u, ''))) return '';
    try {
      const canonical = new URL(trimmed).toString().toLowerCase();
      if (verifiedHrefLookup.has(canonical) || verifiedHrefLookup.has(canonical.replace(/\/+$/u, ''))) {
        return '';
      }
    } catch {
      /* ignore malformed URL */
    }
    return match;
  });
}

function verifyQuoteOnPage(snapshot: WebsitePageSnapshot, quote: string | undefined): boolean {
  if (!quote) return false;
  const folded = foldForQuoteMatch(quote);
  if (folded.length >= 3 && snapshot.normalizedQuoteText.includes(folded)) return true;
  const hrefLookup = buildVerifiedHrefLookup(snapshot.pageHrefs);
  if (hrefLookup.size === 0) return false;
  const normQuote = foldForQuoteMatch(stripVerifiedInlinePageHrefs(quote, hrefLookup));
  if (normQuote.length < 3) return false;
  const normPage = foldForQuoteMatch(stripVerifiedInlinePageHrefs(snapshot.renderedText, hrefLookup));
  return normPage.includes(normQuote);
}

function isPersonalSocialOrImUrl(rawUrl: string): boolean {
  if (classifyPersonalSocialOrImUrl(rawUrl) !== null) return true;
  return /linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/|wa\.me\/|t\.me\//iu.test(rawUrl);
}

/**
 * Deterministic verification of company-level procurement entries & page update date
 * extracted by the decision-maker model (`prompt-v3`).
 *
 * Personal data red line (Blocking 3): company entries are persisted as plaintext `green`/`amber`
 * evidence and MUST NEVER contain person names, personal emails, phone numbers, or personal
 * social/IM profile URLs. URL entries only accept real hrefs present on the page (never synthesized
 * from ordinary prose).
 */
export function verifyWebsiteCompanyEntries(
  snapshot: WebsitePageSnapshot,
  entries: readonly ExtractedCompanyEntry[],
  company: { domain: string; name?: string; country?: string },
  url: string,
  outputs?: BindWebsitePeopleOutputs,
  indexedPersonNames: readonly string[] = [],
): void {
  const sourceUrl = safeNonSocialSourceUrl(url);
  if (!sourceUrl || !outputs) return;
  const channelSourceType: CompanyChannelSourceType = outputs.channelSourceType ?? 'contact_page';
  const numberSourceType: NumberSourceType = outputs.sourceType ?? 'team_page';
  const countryHint = normalizePhoneCountryHint(company.country);

  const pageHrefsByNorm = new Map<string, string>();
  for (const href of snapshot.pageHrefs) {
    const low = href.trim().toLowerCase();
    if (!low) continue;
    pageHrefsByNorm.set(low, href);
    const noSlash = low.replace(/\/+$/u, '');
    if (noSlash && !pageHrefsByNorm.has(noSlash)) pageHrefsByNorm.set(noSlash, href);
  }

  const resolveVerifiedPageHref = (rawVal: string): string | undefined => {
    const trimmed = rawVal.trim();
    if (!trimmed) return undefined;
    // Only consider explicit URLs or rooted paths — never turn plain text into a synthetic URL.
    if (!/^(?:https?:\/\/|\/)/iu.test(trimmed)) return undefined;
    try {
      const parsed = new URL(trimmed, url);
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return undefined;
      const str = parsed.toString();
      const matched =
        pageHrefsByNorm.get(str.toLowerCase()) ??
        pageHrefsByNorm.get(str.toLowerCase().replace(/\/+$/u, ''));
      if (!matched) return undefined;
      if (isPersonalSocialOrImUrl(matched)) return undefined;
      return matched;
    } catch {
      return undefined;
    }
  };

  const indexedNameKeys = [
    ...new Set(indexedPersonNames.map((n) => normEvalName(n)).filter((k) => k.length >= 3)),
  ];

  const hasNonRoleEmail = (text: string, allowRoleEmail: boolean): boolean => {
    for (const m of text.matchAll(EMAIL_STRIP_RE)) {
      const e = cleanEmail(m[0]!)?.value?.toLowerCase();
      if (!e) continue;
      if (!allowRoleEmail || !isBusinessRoleMailbox(e)) return true;
    }
    return false;
  };

  const hasPhoneLikeData = (text: string): boolean => {
    if (findPhoneNumbersInText(text, countryHint ?? undefined).length > 0) return true;
    // Strip ISO standard codes (e.g. "ISO 9001:2015", "ISO 14001") and ISO dates ("2026-09-02") before checking phone digits
    const withoutDatesAndStd = text
      .replace(/\b(?:19|20)\d{2}-\d{2}-\d{2}\b/gu, ' ')
      .replace(/\bISO\s*\d{3,5}(?:[-:]\d{2,5})?\b/giu, ' ');
    return PHONE_IN_COMPANY_ENTRY_RE.test(withoutDatesAndStd);
  };

  const hasIndexedPersonName = (text: string): boolean => {
    if (!indexedNameKeys.length) return false;
    const norm = normEvalName(text.replace(EMAIL_STRIP_RE, ' '));
    return indexedNameKeys.some((nk) => containsWholePhraseTokens(norm, nk));
  };

  const hasUnindexedContactPerson = (text: string): boolean =>
    /\b(?:contact|reach|call|email|write(?:\s+to)?|ask|ansprechpartner|kontakt)\s+(?:mr\.?|mrs\.?|ms\.?|dr\.?|herr|frau)?\s*\p{Lu}\p{Ll}+\s+\p{Lu}[\p{L}]+/u.test(
      text,
    );

  const clauseContainsPersonalData = (clause: string, allowRoleEmail: boolean): boolean =>
    hasIndexedPersonName(clause) ||
    hasNonRoleEmail(clause, allowRoleEmail) ||
    hasPhoneLikeData(clause) ||
    PERSONAL_SOCIAL_URL_RE.test(clause) ||
    hasUnindexedContactPerson(clause);

  const sanitizeCompanyText = (raw: string | undefined, allowRoleEmail: boolean): string | undefined => {
    if (!raw) return undefined;
    const trimmed = raw.trim();
    if (!trimmed) return undefined;
    if (!clauseContainsPersonalData(trimmed, allowRoleEmail)) return trimmed;

    // Drop any sentence/clause that carries personal data while keeping clean non-personal company clauses.
    const keptClauses = trimmed
      .split(/(?<=[.!?])\s+|\s*[:;|\n]+\s*/u)
      .map((part) => part.trim())
      .filter((part) => part.length >= 2 && !clauseContainsPersonalData(part, allowRoleEmail));
    const joined = keptClauses.join('; ').replace(/^[,;:\-\s]+|[,;:\-\s]+$/gu, '').trim();
    if (!joined) return undefined;
    if (clauseContainsPersonalData(joined, allowRoleEmail)) return undefined;
    return joined;
  };

  const verifiedPageUpdatedAt =
    outputs.pageUpdatedAt && (!outputs.pageUpdatedQuote || verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote))
      ? outputs.pageUpdatedAt.trim()
      : snapshot.updatedAt;

  if (verifiedPageUpdatedAt && outputs.pageUpdatedQuote && verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote)) {
    const cleanUpdatedQuote = sanitizeCompanyText(outputs.pageUpdatedQuote, true);
    if (cleanUpdatedQuote) {
      addUniqueCompanyEvidence(outputs.companyEvidence, {
        kind: 'page_updated',
        value: verifiedPageUpdatedAt,
        quote: cleanUpdatedQuote,
        sourceUrl,
        pageUpdatedAt: verifiedPageUpdatedAt,
      });
    }
  }

  for (const entry of entries) {
    const kind = entry.kind;
    const rawValue = entry.value?.trim();
    const quote = entry.quote?.trim();
    if (!kind || !rawValue || !verifyQuoteOnPage(snapshot, quote)) continue;

    const valueOnPage =
      quote!.toLowerCase().includes(rawValue.toLowerCase()) ||
      snapshot.pageHrefs.has(rawValue) ||
      Boolean(resolveVerifiedPageHref(rawValue)) ||
      snapshot.normalizedQuoteText.includes(foldForQuoteMatch(rawValue));
    if (!valueOnPage) continue;

    const rawPurpose = entry.purpose?.trim() || undefined;
    if (kind === 'department_email') {
      const cleaned = cleanEmail(rawValue)?.value?.toLowerCase();
      if (!cleaned || !companyEmailDomain(cleaned, company.domain)) continue;
      if (snapshot.anchorConflicts.has(cleaned)) continue;
      const { emailType } = classifyContactEmail(cleaned);
      if (emailType === 'personal' && !isBusinessRoleMailbox(cleaned)) continue;
      addUniqueCompanyChannel(outputs.companyChannels, {
        channel: 'email',
        value: cleaned,
        emailType: emailType === 'personal' || emailType === 'other' ? 'role' : emailType,
        sourceUrl,
        sourceType: channelSourceType,
      });
      const cleanPurpose = sanitizeCompanyText(rawPurpose, true);
      const cleanQuote = sanitizeCompanyText(quote, true);
      if (entry.supplier_access === 'purchasing_contact' && quote?.toLowerCase().includes(cleaned)) {
        addUniqueCompanyEvidence(outputs.companyEvidence, {
          kind,
          value: cleaned,
          supplierAccess: 'purchasing_contact',
          ...(cleanPurpose ? { purpose: cleanPurpose } : {}),
          ...(cleanQuote ? { quote: cleanQuote } : {}),
          sourceUrl,
          ...(verifiedPageUpdatedAt ? { pageUpdatedAt: verifiedPageUpdatedAt } : {}),
        });
      }
      continue;
    }

    if (kind === 'switchboard' || kind === 'hotline') {
      const parsed = findPhoneNumbersInText(rawValue, countryHint ?? undefined)[0];
      const e164 = parsed?.number?.number;
      if (!e164) continue;
      const ext = parsed?.number?.ext;
      const cleanLabel = sanitizeCompanyText(rawPurpose, false);
      addUniquePublishedNumber(outputs.publishedNumbers, {
        channel: 'phone',
        value: e164,
        ...(ext ? { phoneExt: ext } : {}),
        sourceType: numberSourceType,
        sourceUrl,
        phoneType: 'landline',
        attributionScope: 'COMPANY_HOTLINE',
        labelStatus: cleanLabel ? 'explicit_label' : 'no_label_on_page',
        ...(cleanLabel ? { rawLabel: cleanLabel.slice(0, 120) } : {}),
        pageLocation: 'branch_or_dept_block',
        attributionMethod: 'model_verified',
        credibilityTier: 'HIGH',
        confidence: 80,
      });
      continue;
    }

    const verifiedHref = resolveVerifiedPageHref(rawValue);
    if (kind === 'supplier_portal' || kind === 'procurement_form') {
      const access = entry.supplier_access;
      if (access !== 'new_supplier' && !(kind === 'procurement_form' && access === 'purchasing_contact')) continue;
      // A quote from a different link on the same page cannot verify this destination.
      if (!verifiedHref || !quote?.includes(verifiedHref) || /\.pdf$/iu.test(new URL(verifiedHref).pathname)) continue;
      // URL-only procurement channels: MUST be a real non-personal https href present on the page.
      if (!verifiedHref.startsWith('https://') || verifiedHref.length < 8) continue;
      if (kind === 'supplier_portal' && /[#\s]/u.test(verifiedHref)) continue;
      if (kind === 'procurement_form' && /[?#\s]/u.test(verifiedHref)) continue;
      addUniqueCompanyChannel(outputs.companyChannels, {
        channel: kind === 'supplier_portal' ? 'supplier_portal' : 'form_url',
        supplierAccess: access,
        value: verifiedHref,
        subjectVerified: true,
        sourceUrl,
        sourceType: channelSourceType,
      });
      const cleanPurpose = sanitizeCompanyText(rawPurpose, true);
      const cleanQuote = sanitizeCompanyText(quote, true);
      addUniqueCompanyEvidence(outputs.companyEvidence, {
        kind,
        value: verifiedHref,
        supplierAccess: access,
        ...(cleanPurpose ? { purpose: cleanPurpose } : {}),
        ...(cleanQuote ? { quote: cleanQuote } : {}),
        sourceUrl,
        ...(verifiedPageUpdatedAt ? { pageUpdatedAt: verifiedPageUpdatedAt } : {}),
      });
      continue;
    }

    // supplier_requirements / tender_notice: accept a real verified href OR clean non-PII plain text (never fabricate URLs)
    if (isPersonalSocialOrImUrl(rawValue)) continue;
    const storedValue = verifiedHref ?? sanitizeCompanyText(rawValue, true);
    if (!storedValue) continue;
    const cleanPurpose = sanitizeCompanyText(rawPurpose, true);
    const cleanQuote = sanitizeCompanyText(quote, true);
    addUniqueCompanyEvidence(outputs.companyEvidence, {
      kind,
      value: storedValue,
      ...(cleanPurpose ? { purpose: cleanPurpose } : {}),
      ...(cleanQuote ? { quote: cleanQuote } : {}),
      sourceUrl,
      ...(verifiedPageUpdatedAt ? { pageUpdatedAt: verifiedPageUpdatedAt } : {}),
    });
  }
}

/**
 * Bind and deterministically verify website people and channels against a single-pass parsed page snapshot.
 *
 * - Model-direct mode (`p.modelSource?.employment_status` present): relies on the model's semantic
 *   employment/scope/channel extraction and verifies every quote, co-presence, `mailto` conflict,
 *   cross-person sharing, and whole-page email occurrence deterministically (zero historical word lists).
 * - Fallback / non-model mode (structured DOM whitelist fallback, public_web, statutory Impressum,
 *   or legacy injected callers): reuses the exact same single-pass snapshot blocks and card matcher.
 */
export function bindWebsitePeople<T extends Person>(
  page: WebsitePageInput,
  people: readonly T[],
  company: { domain: string; name?: string; country?: string },
  verifiedOrigins?: readonly string[],
  statutory = false,
  addresses: readonly string[] = [],
  outputs?: BindWebsitePeopleOutputs,
): T[] {
  if (!isCompanyWebsitePageUrl(page.url, company.domain, verifiedOrigins)) return [];
  const html = page.html ?? '';
  const snapshot = html ? prepareWebsitePage(html, page.url, company.domain) : undefined;
  const digest =
    snapshot?.digest ??
    createHash('sha256')
      .update(html || page.text)
      .digest('hex');

  const names = [...new Set(people.map((p) => normEvalName(p.fullName)).filter(Boolean))];
  const rawPersonNames = [...new Set(people.map((p) => p.fullName.trim()).filter(Boolean))];
  if (snapshot && outputs?.companyEntries?.length) {
    verifyWebsiteCompanyEntries(snapshot, outputs.companyEntries, company, page.url, outputs, rawPersonNames);
  }
  if (!people.length) return [];

  const countryHint = normalizePhoneCountryHint(company.country);
  const sourceUrl = safeNonSocialSourceUrl(page.url);
  const published = snapshot?.publishedAt;
  const news = snapshot?.isNews ?? isNewsPageUrl(page.url);
  const urlPathFold = foldWords(new URL(page.url).pathname);
  const isAnnouncementUrl = ANNOUNCEMENT_URL_RE.test(urlPathFold);
  const isIrSubdomain = /^(?:ir|investors?)\./iu.test(new URL(page.url).hostname);
  const verifiedPageUpdatedAt =
    outputs?.pageUpdatedAt &&
    (!outputs.pageUpdatedQuote || (snapshot && verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote)))
      ? outputs.pageUpdatedAt.trim()
      : snapshot?.updatedAt;

  // Cross-person citation index for model-direct channels (catches shared channels across people[], with E.164 normalization for phone & WhatsApp!)
  const modelChannelCiters = new Map<string, Set<string>>();
  const addCiter = (channelKey: string, nameKey: string): void => {
    const set = modelChannelCiters.get(channelKey) ?? new Set<string>();
    set.add(nameKey);
    modelChannelCiters.set(channelKey, set);
  };
  for (const p of people) {
    const key = normEvalName(p.fullName);
    if (!key || !p.modelSource?.channels?.length) continue;
    for (const ch of p.modelSource.channels) {
      const val = ch.value?.trim().toLowerCase();
      if (!val || !ch.kind) continue;
      if (ch.kind === 'email') {
        const cleaned = cleanEmail(val)?.value?.toLowerCase();
        if (cleaned) addCiter(`email:${cleaned}`, key);
      } else if (ch.kind === 'phone') {
        const parsed = findPhoneNumbersInText(ch.value ?? '', countryHint ?? undefined)[0];
        const e164 = parsed?.number?.number ?? val.replace(/\s+/gu, '');
        const ext = (ch.ext ?? parsed?.number?.ext ?? '').replace(/\D/gu, '');
        addCiter(`phone:${e164}#${ext}`, key);
      } else if (ch.kind === 'whatsapp') {
        const parsedWa = findPhoneNumbersInText(ch.value ?? '', countryHint ?? undefined)[0];
        const e164 = parsedWa?.number?.number ?? val.replace(/[^\d+]+/gu, '');
        addCiter(`whatsapp:${e164 || val}`, key);
      } else if (ch.kind === 'linkedin' || ch.kind === 'xing' || ch.kind === 'other_social') {
        addCiter(`${ch.kind}:${canonicalizeSocialUrlForLookup(ch.value ?? '') || val}`, key);
      } else {
        addCiter(`${ch.kind}:${val}`, key);
      }
    }
  }

  // Lazy same-card matcher + alignment candidates (reuses the cached single-pass snapshot; zero extra DOM parse!)
  const samePageCandidates: WebsitePersonCandidate[] = names.map((name) => ({
    fullName: people.find((p) => normEvalName(p.fullName) === name)!.fullName,
    sourcePage: page.url,
    fromModelVerified: true,
  }));
  const companyWords = buildCompanyWordsForAlignment(company.name, company.domain);
  const matcher = buildSameCardEmailMatcher({
    pages: [page],
    company,
    people: samePageCandidates,
  });
  const byOwner = new Map<string, string[]>();
  for (const email of addresses) {
    const owner = matcher.match(email, page.url);
    if (!owner) continue;
    const name = normEvalName(owner.fullName);
    const group = byOwner.get(name) ?? [];
    group.push(email);
    byOwner.set(name, group);
  }

  // Pre-parse snapshot phoneOccurrences once per bindWebsitePeople call with company countryHint
  const parsedPhoneOccs = (snapshot?.phoneOccurrences ?? []).map((occ) => {
    const parsedNums = [
      ...findPhoneNumbersInText(occ.rawText, countryHint ?? undefined),
      ...(occ.telHref ? findPhoneNumbersInText(occ.telHref, countryHint ?? undefined) : []),
    ];
    const entries: Array<{ e164: string; ext: string }> = [];
    const seenKeys = new Set<string>();
    for (const item of parsedNums) {
      const e164 = item.number?.number;
      if (!e164) continue;
      const ext = (item.number?.ext ?? '').replace(/\D/gu, '');
      const k = `${e164}#${ext}`;
      if (!seenKeys.has(k)) {
        seenKeys.add(k);
        entries.push({ e164, ext });
      }
    }
    return { occ, entries };
  });

  const blocks = snapshot?.blocks ?? [];
  const verifiedHrefLookup = buildVerifiedHrefLookup(snapshot?.pageHrefs);
  const normalizeForQuoteCompare = (text: string): string =>
    stripVerifiedInlinePageHrefs(text, verifiedHrefLookup);
  const visible = snapshot?.normalizedNoEmailNames ?? normEvalName(page.text.replace(/\S+@\S+/gu, ' '));
  const fallbackWords = snapshot?.normalizedWords ?? foldWords(page.text);
  const fallbackQuoteHaystack = snapshot?.normalizedQuoteText ?? foldForQuoteMatch(page.text);
  const normalizedFallbackQuoteHaystack = foldForQuoteMatch(
    normalizeForQuoteCompare(snapshot?.renderedText ?? page.text),
  );
  const renderedSegments = (
    snapshot?.renderedSegments ?? [
      { raw: page.text, quote: fallbackQuoteHaystack, names: visible },
    ]
  ).map((seg) => {
    const rawNorm = normalizeForQuoteCompare(seg.raw);
    return {
      ...seg,
      rawNorm,
      quoteNorm: rawNorm === seg.raw ? seg.quote : foldForQuoteMatch(rawNorm),
    };
  });
  const blockQuoteCache = new Map<string, { rawNorm: string; quoteNorm: string }>();
  const getNormalizedBlockQuote = (b: { readonly id: string; readonly text: string }): { rawNorm: string; quoteNorm: string } => {
    const cached = blockQuoteCache.get(b.id);
    if (cached) return cached;
    const rawNorm = normalizeForQuoteCompare(b.text);
    const computed = { rawNorm, quoteNorm: foldForQuoteMatch(rawNorm) };
    blockQuoteCache.set(b.id, computed);
    return computed;
  };

  // Strict quote chunk matcher: newline splits ONLY (never ellipsis stitching!), bounded inter-chunk gap
  // that cannot jump over another person's name or an unindexed sibling card name (Blocking 1 + Suggestion 2).
  // Both model quote and container text pass through the exact same verified inline `(https://...)` normalization.
  const quoteChunksMatchContainer = (
    quote: string | undefined,
    containerQuote: string,
    containerRaw?: string,
    selfNameKey?: string,
    maxGapChars = 160,
  ): boolean => {
    if (!quote || !containerQuote) return false;
    const normQuote = normalizeForQuoteCompare(quote);
    if (/(?:\.{3}|…)/u.test(normQuote)) {
      // Only allow literal ellipsis if it actually appears verbatim inside the container
      const folded = foldForQuoteMatch(normQuote);
      return folded.length >= 3 && containerQuote.includes(folded);
    }
    const folded = foldForQuoteMatch(normQuote);
    if (folded.length < 3) return false;
    if (containerQuote.includes(folded)) return true;
    const parts = normQuote
      .split(/\r?\n+/u)
      .map((part) => foldForQuoteMatch(part))
      .filter((part) => part.length >= 2);
    if (parts.length < 2 || parts.length > 10) return false;
    let pos = 0;
    const rawLines = containerRaw ? containerRaw.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean) : [];
    const rawFoldedLines = rawLines.map((l) => foldForQuoteMatch(l));
    let lastRawLineIdx = -1;
    for (let pi = 0; pi < parts.length; pi += 1) {
      const part = parts[pi]!;
      const hit = containerQuote.indexOf(part, pos);
      if (hit < 0) return false;
      if (pi > 0) {
        const skipped = containerQuote.slice(pos, hit).trim();
        if (skipped.length > maxGapChars) return false;
        if (
          selfNameKey &&
          names.some((other) => other !== selfNameKey && containsWholePhraseTokens(skipped, other))
        ) {
          return false;
        }
      }
      if (rawFoldedLines.length > 0 && selfNameKey) {
        const lineIdx = rawFoldedLines.findIndex((fl, idx) => idx >= Math.max(0, lastRawLineIdx) && fl.includes(part));
        if (lineIdx >= 0 && lastRawLineIdx >= 0 && lineIdx > lastRawLineIdx + 1) {
          for (let mid = lastRawLineIdx + 1; mid < lineIdx; mid += 1) {
            const midRaw = rawLines[mid]!;
            const midNorm = normEvalName(midRaw.replace(EMAIL_STRIP_RE, ' '));
            if (
              !containsWholePhraseTokens(midNorm, selfNameKey) &&
              textLooksLikeUnindexedPersonName(midRaw)
            ) {
              return false;
            }
          }
        }
        if (lineIdx >= 0) lastRawLineIdx = lineIdx;
      }
      pos = hit + part.length;
    }
    return true;
  };

  const quoteInText = (quote: string | undefined): boolean => {
    if (!quote) return false;
    const folded = foldForQuoteMatch(normalizeForQuoteCompare(quote));
    if (folded.length >= 3 && normalizedFallbackQuoteHaystack.includes(folded)) return true;
    if (renderedSegments.some((seg) => quoteChunksMatchContainer(quote, seg.quoteNorm, seg.rawNorm))) {
      return true;
    }
    return blocks.some((b) => {
      if (b.isFooter) return false;
      const nb = getNormalizedBlockQuote(b);
      return quoteChunksMatchContainer(quote, nb.quoteNorm, nb.rawNorm);
    });
  };

  const bound = people.flatMap((p) => {
    const key = normEvalName(p.fullName);
    const rawPageText = snapshot?.renderedText ?? page.text;
    const matchesSelfName = (normText: string, rawText?: string): boolean =>
      matchesPersonNameNorm(normText, key) || (rawText ? hasCommaInvertedNameInRaw(rawText, key) : false);
    if (
      !key ||
      (!statutory &&
        !matchesSelfName(visible, rawPageText) &&
        !blocks.some((b) => matchesSelfName(b.nameText, b.text)))
    ) {
      return [];
    }

    const ms = p.modelSource;
    const isModelDirect = !statutory && Boolean(ms?.employment_status);

    // ── Path 1: Model-Direct Deterministic Verification (prompt-v3, zero historical word lists) ──
    if (isModelDirect && ms) {
      const empStatus = ms.employment_status ?? 'unknown';
      const empQuote = ms.employment_quote?.trim() || ms.evidence?.trim() || '';
      const hasOtherPerson = (nameText: string): boolean =>
        names.some((other) => other !== key && matchesPersonNameNorm(nameText, other));
      const ownBlocksForSafety = blocks.filter(
        (b) => !b.isFooter && matchesSelfName(b.nameText, b.text) && !hasOtherPerson(b.nameText),
      );
      const empQuoteHasSelfName = Boolean(
        empQuote && matchesSelfName(normEvalName(empQuote.replace(EMAIL_STRIP_RE, ' ')), empQuote),
      );
      const empGrounded =
        empQuoteHasSelfName &&
        (ownBlocksForSafety.some((b) => {
          const nb = getNormalizedBlockQuote(b);
          return quoteChunksMatchContainer(empQuote, nb.quoteNorm, nb.rawNorm, key, 600);
        }) ||
          renderedSegments.some(
            (seg) =>
              matchesSelfName(seg.names, seg.raw) &&
              quoteChunksMatchContainer(empQuote, seg.quoteNorm, seg.rawNorm, key),
          ) ||
          (ownBlocksForSafety.length === 0 && quoteInText(empQuote)));
      const titleFold = foldWords(p.title ?? '');
      const selfContextWords = empGrounded
        ? [foldWords(empQuote), ...ownBlocksForSafety.map((b) => b.normalized)].filter(Boolean).join(' ')
        : '';
      const sectionHeadingWords = empGrounded
        ? (snapshot?.headings?.length
            ? snapshot.headings
                .filter((h) => SECTION_HEADING_TAGS.has(h.tag) && !hasOtherPerson(h.nameText))
                .map((h) => h.normalized)
            : (rawPageText.match(/^#{1,3}\s+(.+)$/gmu) ?? [])
                .map((line) => foldWords(line.replace(/^#{1,3}\s+/u, '')))
          )
            .filter(Boolean)
            .join(' ')
        : '';
      const titleGrounded = isGroundedTitle(titleFold, fallbackWords, selfContextWords, sectionHeadingWords);
      const datedNews = (news || isAnnouncementUrl) && Boolean(published || isAnnouncementUrl);
      const titleLineClosedPast =
        titleHasClosedPastYear(p.title) ||
        ownBlocksForSafety.some((b) =>
          b.lines.some(
            (line) =>
              line.length <= 120 &&
              !/\.\s+[A-Z]/u.test(line) &&
              containsWholePhraseTokens(foldWords(line), titleFold) &&
              titleHasClosedPastYear(line),
          ),
        );
      const appointment = appointmentEvidence(
        [...ownBlocksForSafety.map((b) => b.text), ...(empGrounded ? [empQuote] : [])],
        published,
      );
      const hasCrossGroupOrProxy =
        hasCorporateGroupOrProxySignal(empQuote, company.name) ||
        ownBlocksForSafety.some(
          (b) =>
            hasCorporateGroupOrProxySignal(b.text, company.name) ||
            isThirdPartyCompanyAttribution({ title: p.title, evidence: b.text }, company),
        ) ||
        blocks.some(
          (b) =>
            !b.isFooter &&
            b.text.length <= 800 &&
            containsWholePhraseTokens(b.nameText, key) &&
            CORPORATE_PROXY_ENTITY_RE.test(b.text),
        );

      let affiliationStatus: 'CURRENT' | 'FORMER_SUSPECTED' | 'PENDING_VERIFY' = 'PENDING_VERIFY';
      let reason = 'unconfirmed';
      if (empStatus === 'historical' || datedNews || appointment.historical || titleLineClosedPast) {
        affiliationStatus = 'FORMER_SUSPECTED';
        reason = 'historical';
      } else if (empStatus === 'other_employer' || isIrSubdomain || hasCrossGroupOrProxy) {
        affiliationStatus = 'PENDING_VERIFY';
        reason = 'other_employer';
      } else if (!news && empStatus === 'current' && empGrounded && titleGrounded && Boolean(p.title)) {
        affiliationStatus = 'CURRENT';
        reason = 'model_quote_verified';
      }

      const canVerifyChannels = affiliationStatus === 'CURRENT';
      const rejected: string[] = [];
      const points: Record<string, string> = {};
      const quotes: Record<string, string> = {};
      const channelPurposes: Record<string, string> = {};
      if (empGrounded) quotes.employment = empQuote;

      const verifiedEmails: string[] = [];
      const verifiedPhones: Array<{
        value: string;
        phoneType?: ProviderContactRecord['phoneType'];
        phoneExt?: string;
        alsoCompanyHotline?: boolean;
        pageLocation?: NumberPageLocation;
        rawLabel?: string;
      }> = [];
      let verifiedWhatsapp: string | undefined;
      let verifiedWhatsappHotline = false;
      let verifiedWhatsappPageLocation: NumberPageLocation | undefined;
      let verifiedWhatsappLabel: string | undefined;
      let verifiedLinkedin: string | undefined;
      let verifiedXing: string | undefined;
      const verifiedAdditionalPoints: Array<NonNullable<ProviderContactRecord['additionalPoints']>[number]> = [];
      const pendingEmails: string[] = [];
      const pendingSocial: string[] = [];

      const selfCandidate: WebsitePersonCandidate =
        samePageCandidates.find((cand) => normEvalName(cand.fullName) === key) ?? {
          fullName: p.fullName,
          sourcePage: page.url,
          fromModelVerified: true,
        };
      const otherCandidates = samePageCandidates.filter((cand) => normEvalName(cand.fullName) !== key);

      const candidateAlignsWithEmail = (cleanedEmail: string, candidate: WebsitePersonCandidate): boolean =>
        normEvalName(matcher.match(cleanedEmail, page.url)?.fullName ?? '') === normEvalName(candidate.fullName) ||
        emailAlignsWithSameCardPerson({
          email: cleanedEmail,
          person: candidate,
          samePagePeople: samePageCandidates,
          companyWords,
          companyDomain: company.domain,
          companyName: company.name,
        }) ||
        emailMatchesPersonV3(cleanedEmail, candidate.fullName, company.name, company.domain) ||
        emailMatchesPersonV5(cleanedEmail, candidate.fullName, company.name, company.domain, { scope: 'same_page' });

      const verifySinglePersonQuote = (quote: string): boolean => {
        if (!quote) return false;
        const qNames = normEvalName(quote.replace(EMAIL_STRIP_RE, ' '));
        if (!matchesSelfName(qNames, quote) || hasOtherPerson(qNames)) return false;
        // Must match inside a single non-footer atomic block (e.g. a single <td> inside a two-person <tr> like CE11,
        // or a single-person card with a bio paragraph between name and email like P14)
        // OR inside a single card/section segment without skipping over another person's name.
        if (
          ownBlocksForSafety.some((b) => {
            const nb = getNormalizedBlockQuote(b);
            return quoteChunksMatchContainer(quote, nb.quoteNorm, nb.rawNorm, key, 600);
          })
        ) {
          return true;
        }
        return renderedSegments.some(
          (seg) =>
            matchesSelfName(seg.names, seg.raw) &&
            !hasOtherPerson(seg.names) &&
            quoteChunksMatchContainer(quote, seg.quoteNorm, seg.rawNorm, key),
        );
      };

      const occBelongsExclusivelyToSelf = (occ: {
        readonly isFooter: boolean;
        readonly isLongUnstructured: boolean;
        readonly text: string;
        readonly normNoEmail: string;
        readonly ancestors: readonly {
          readonly tag: string;
          readonly text: string;
          readonly normNoEmail: string;
          readonly crossedCardBoundary: boolean;
        }[];
      }): boolean => {
        if (occ.isFooter) return false;
        if (occ.isLongUnstructured) {
          return matchesSelfName(occ.normNoEmail, occ.text) && !hasOtherPerson(occ.normNoEmail);
        }
        return occ.ancestors.some(
          (a) =>
            (!a.crossedCardBoundary || a.tag === 'td' || a.tag === 'th') &&
            matchesSelfName(a.normNoEmail, a.text) &&
            !hasOtherPerson(a.normNoEmail),
        );
      };

      const verifyWholePageEmailOwnership = (cleanedEmail: string): boolean => {
        if (!snapshot) return true;
        if (snapshot.anchorConflicts.has(cleanedEmail)) return false;
        const matchedOwner = matcher.match(cleanedEmail, page.url);
        if (matchedOwner) {
          return normEvalName(matchedOwner.fullName) === key;
        }
        const occs = snapshot.emailOccurrences.get(cleanedEmail);
        if (!occs || occs.length === 0 || occs.length > 32) return false;
        // Every occurrence of this email across the ENTIRE page (all tags, any length) must belong
        // to this same person (never appearing in a footer, >450-char bio of another exec, or another card).
        for (const occ of occs) {
          if (!occBelongsExclusivelyToSelf(occ)) return false;
        }
        return true;
      };

      const verifyWholePagePhoneOwnership = (
        targetE164: string,
        targetExt: string,
      ): { status: 'owned' | 'shared_company' | 'not_owned'; baseIsShared: boolean; inPersonCard: boolean } => {
        if (!snapshot) return { status: 'owned', baseIsShared: false, inPersonCard: false };
        let exactOwn = 0;
        let exactOther = 0;
        let exactFooter = false;
        let exactInStructuredCard = false;
        let baseOwn = 0;
        let baseOther = 0;
        let baseFooter = false;

        for (const { occ, entries } of parsedPhoneOccs) {
          const matchesExact = entries.some((e) => e.e164 === targetE164 && e.ext === targetExt);
          const matchesBase = entries.some((e) => e.e164 === targetE164);
          if (!matchesExact && !matchesBase) continue;
          const isOwn = occBelongsExclusivelyToSelf(occ);
          if (matchesBase) {
            if (occ.isFooter) baseFooter = true;
            else if (isOwn) baseOwn += 1;
            else baseOther += 1;
          }
          if (matchesExact) {
            if (occ.isFooter) exactFooter = true;
            else if (isOwn) {
              exactOwn += 1;
              if (!occ.isLongUnstructured) exactInStructuredCard = true;
            } else {
              exactOther += 1;
            }
          }
        }

        const baseIsShared = baseFooter || (baseOther > 0 && (baseOwn > 0 || baseOther >= 2));
        if (exactOwn === 0) {
          if (exactFooter || exactOther >= 2) {
            return { status: 'shared_company', baseIsShared: true, inPersonCard: false };
          }
          return { status: 'not_owned', baseIsShared, inPersonCard: false };
        }
        if (exactFooter || exactOther > 0) {
          return { status: 'shared_company', baseIsShared: true, inPersonCard: false };
        }
        return { status: 'owned', baseIsShared, inPersonCard: exactInStructuredCard };
      };

      const verifyWholePageSocialOwnership = (rawUrl: string): boolean => {
        if (!snapshot) return true;
        const canonical = canonicalizeSocialUrlForLookup(rawUrl);
        if (!canonical) return false;
        const occs = snapshot.socialOccurrences.get(canonical);
        if (!occs || occs.length === 0 || occs.length > 16) return false;
        for (const occ of occs) {
          if (!occBelongsExclusivelyToSelf(occ)) return false;
        }
        return true;
      };

      const demoteSharedNumberToCompany = (
        channel: 'phone' | 'whatsapp',
        e164: string,
        purpose?: string,
      ): void => {
        if (!sourceUrl) return;
        addUniquePublishedNumber(outputs?.publishedNumbers, {
          channel,
          value: e164,
          sourceType: outputs?.sourceType ?? 'team_page',
          sourceUrl,
          ...(channel === 'phone' ? { phoneType: 'landline' } : {}),
          attributionScope: 'COMPANY_HOTLINE',
          labelStatus: purpose ? 'explicit_label' : 'no_label_on_page',
          ...(purpose ? { rawLabel: purpose.slice(0, 120) } : {}),
          pageLocation: 'person_card',
          attributionMethod: 'model_verified',
          credibilityTier: 'HIGH',
          confidence: 80,
        });
      };

      const rawChannels = ms.channels ?? [];
      for (const ch of rawChannels) {
        const kind = ch.kind;
        const scope = ch.owner_scope ?? 'personal';
        const rawVal = ch.value?.trim();
        const quote = ch.quote?.trim() || empQuote;
        const purpose = ch.purpose?.trim() || undefined;
        if (!kind || !rawVal) continue;

        if (scope === 'department') {
          if (kind === 'email' && sourceUrl && quoteInText(quote)) {
            const cleaned = cleanEmail(rawVal)?.value?.toLowerCase();
            if (cleaned && companyEmailDomain(cleaned, company.domain) && !snapshot?.anchorConflicts.has(cleaned)) {
              const { emailType } = classifyContactEmail(cleaned);
              addUniqueCompanyChannel(outputs?.companyChannels, {
                channel: 'email',
                value: cleaned,
                emailType: emailType === 'personal' || emailType === 'other' ? 'role' : emailType,
                sourceUrl,
                sourceType: outputs?.channelSourceType ?? 'contact_page',
              });
            }
          }
          rejected.push(kind);
          continue;
        }

        if (scope === 'switchboard' || scope === 'hotline') {
          const parsed = findPhoneNumbersInText(rawVal, countryHint ?? undefined)[0];
          const e164 = parsed?.number?.number;
          const ext = (ch.ext ?? parsed?.number?.ext ?? '').replace(/\D/gu, '');
          if (e164 && sourceUrl && quoteInText(quote)) {
            demoteSharedNumberToCompany(kind === 'whatsapp' ? 'whatsapp' : 'phone', e164, purpose);
          }
          // Company switchboard/hotline can attach to a person ONLY with a verified personal extension!
          if (!ext || kind !== 'phone') {
            rejected.push(kind);
            continue;
          }
        }

        if (!canVerifyChannels) {
          if (kind === 'email') pendingEmails.push(rawVal.toLowerCase());
          if (kind === 'linkedin' || kind === 'xing') pendingSocial.push(kind);
          rejected.push(kind);
          continue;
        }

        const quoteOk = verifySinglePersonQuote(quote);
        const emailSameCardFallback =
          !quoteOk &&
          kind === 'email' &&
          (() => {
            const cleaned = cleanEmail(rawVal)?.value?.toLowerCase();
            return Boolean(
              cleaned &&
                quoteInText(quote) &&
                quote.toLowerCase().includes(cleaned) &&
                normEvalName(matcher.match(cleaned, page.url)?.fullName ?? '') === key,
            );
          })();
        if (!quoteOk && !emailSameCardFallback) {
          if (kind === 'email') pendingEmails.push(rawVal.toLowerCase());
          if (kind === 'linkedin' || kind === 'xing') pendingSocial.push(kind);
          rejected.push(kind);
          continue;
        }

        if (kind === 'email') {
          const cleaned = cleanEmail(rawVal)?.value?.toLowerCase();
          const selfAligned = cleaned ? candidateAlignsWithEmail(cleaned, selfCandidate) : false;
          const isFunctionalRole = Boolean(
            cleaned &&
              (isBusinessRoleMailbox(cleaned) ||
                (isCompanyFunctionalMailbox(cleaned, company.domain, company.name) && !selfAligned)),
          );
          const ownedByAnotherIndexed = Boolean(
            cleaned &&
              !selfAligned &&
              otherCandidates.some((other) => candidateAlignsWithEmail(cleaned, other)),
          );
          const requiresNameAlignment = LATIN_OR_CYRILLIC_RE.test(p.fullName);
          if (
            !cleaned ||
            !companyEmailDomain(cleaned, company.domain) ||
            isFunctionalRole ||
            isRecruitmentMailbox(cleaned) ||
            isPlaceholderPersonalEmail(cleaned) ||
            ownedByAnotherIndexed ||
            (requiresNameAlignment && !selfAligned) ||
            !quote.toLowerCase().includes(cleaned) ||
            (modelChannelCiters.get(`email:${cleaned}`)?.size ?? 0) > 1 ||
            !verifyWholePageEmailOwnership(cleaned)
          ) {
            if (
              cleaned &&
              isFunctionalRole &&
              companyEmailDomain(cleaned, company.domain) &&
              sourceUrl &&
              !snapshot?.anchorConflicts.has(cleaned)
            ) {
              const { emailType } = classifyContactEmail(cleaned);
              addUniqueCompanyChannel(outputs?.companyChannels, {
                channel: 'email',
                value: cleaned,
                emailType: emailType === 'personal' || emailType === 'other' ? 'role' : emailType,
                sourceUrl,
                sourceType: outputs?.channelSourceType ?? 'contact_page',
              });
            } else if (cleaned) {
              pendingEmails.push(cleaned);
            }
            rejected.push('email');
            continue;
          }
          if (!verifiedEmails.includes(cleaned)) {
            const label = verifiedEmails.length === 0 ? 'email' : `email${verifiedEmails.length - 1}`;
            verifiedEmails.push(cleaned);
            points[label] = 'model-quote';
            quotes[label] = quote;
            if (purpose) channelPurposes[label] = purpose;
          }
          continue;
        }

        if (kind === 'phone') {
          const parsedClaim = findPhoneNumbersInText(rawVal, countryHint ?? undefined)[0];
          const targetE164 = parsedClaim?.number?.number;
          const targetExt = (ch.ext ?? parsedClaim?.number?.ext ?? '').replace(/\D/gu, '');
          const numsInQuote = findPhoneNumbersInText(quote, countryHint ?? undefined);
          const matchedInQuote = Boolean(
            targetE164 &&
              numsInQuote.some(({ number }) => number.number === targetE164 && (number.ext ?? '') === targetExt),
          );
          const citersCount = targetE164 ? (modelChannelCiters.get(`phone:${targetE164}#${targetExt}`)?.size ?? 0) : 0;
          const ownership = targetE164
            ? verifyWholePagePhoneOwnership(targetE164, targetExt)
            : { status: 'not_owned' as const, baseIsShared: false, inPersonCard: false };
          if (
            !targetE164 ||
            !matchedInQuote ||
            citersCount > 1 ||
            ownership.status !== 'owned'
          ) {
            if (targetE164 && (ownership.status === 'shared_company' || citersCount > 1) && !targetExt) {
              demoteSharedNumberToCompany('phone', targetE164, purpose);
            }
            rejected.push('phone');
            continue;
          }
          const isHotline = scope === 'switchboard' || scope === 'hotline' || (Boolean(targetExt) && ownership.baseIsShared);
          if (isHotline && ownership.baseIsShared) {
            demoteSharedNumberToCompany('phone', targetE164, purpose);
          }
          if (!verifiedPhones.some((vp) => vp.value === targetE164 && (vp.phoneExt ?? '') === targetExt)) {
            const label = verifiedPhones.length === 0 ? 'phone' : `phone${verifiedPhones.length - 1}`;
            verifiedPhones.push({
              value: targetE164,
              phoneType: 'unknown',
              ...(targetExt ? { phoneExt: targetExt } : {}),
              ...(isHotline ? { alsoCompanyHotline: true } : {}),
              ...(ownership.inPersonCard ? { pageLocation: 'person_card' as const } : {}),
              ...(purpose ? { rawLabel: purpose.slice(0, 120) } : {}),
            });
            points[label] = 'model-quote';
            quotes[label] = quote;
            if (purpose) channelPurposes[label] = purpose;
          }
          continue;
        }

        if (kind === 'whatsapp') {
          const parsedWa = findPhoneNumbersInText(rawVal, countryHint ?? undefined)[0];
          const targetWa = parsedWa?.number?.number ?? rawVal;
          const targetWaKey = parsedWa?.number?.number ?? rawVal.toLowerCase().replace(/[^\d+]+/gu, '');
          const inQuote =
            quote.toLowerCase().includes(rawVal.toLowerCase()) ||
            Boolean(parsedWa && findPhoneNumbersInText(quote, countryHint ?? undefined).some(({ number }) => number.number === targetWa));
          const citersCount = modelChannelCiters.get(`whatsapp:${targetWaKey || rawVal.toLowerCase()}`)?.size ?? 0;
          const ownership = parsedWa?.number?.number
            ? verifyWholePagePhoneOwnership(parsedWa.number.number, '')
            : { status: 'owned' as const, baseIsShared: false, inPersonCard: false };
          if (!inQuote || citersCount > 1 || ownership.status !== 'owned') {
            if (parsedWa?.number?.number && (ownership.status === 'shared_company' || citersCount > 1)) {
              demoteSharedNumberToCompany('whatsapp', parsedWa.number.number, purpose);
            }
            rejected.push('whatsapp');
            continue;
          }
          if (!verifiedWhatsapp) {
            verifiedWhatsapp = targetWa;
            verifiedWhatsappHotline = scope === 'hotline' || scope === 'switchboard';
            verifiedWhatsappPageLocation = ownership.inPersonCard ? 'person_card' : undefined;
            verifiedWhatsappLabel = purpose?.slice(0, 120);
            points.whatsapp = 'model-quote';
            quotes.whatsapp = quote;
            if (purpose) channelPurposes.whatsapp = purpose;
          }
          continue;
        }

        // linkedin, xing, other_social — whole-page ownership & single-card grounding (Blocking 1)
        const lowVal = rawVal.toLowerCase();
        const canonicalSocial = canonicalizeSocialUrlForLookup(rawVal);
        const urlPresent =
          (quote.toLowerCase().includes(lowVal) ||
            (Boolean(canonicalSocial) && quote.toLowerCase().includes(canonicalSocial))) &&
          !snapshot?.footerHrefs.has(rawVal) &&
          (!snapshot || snapshot.pageHrefs.has(rawVal) || snapshot.renderedText.toLowerCase().includes(lowVal));
        const socialCitersCount = modelChannelCiters.get(`${kind}:${canonicalSocial || lowVal}`)?.size ?? 0;
        if (!urlPresent || socialCitersCount > 1 || !verifyWholePageSocialOwnership(rawVal)) {
          if (kind === 'linkedin' || kind === 'xing') pendingSocial.push(kind);
          rejected.push(kind);
          continue;
        }
        if (kind === 'linkedin' && !verifiedLinkedin) {
          verifiedLinkedin = rawVal;
          points.linkedin = 'model-quote';
          quotes.linkedin = quote;
          if (purpose) channelPurposes.linkedin = purpose;
        } else if (kind === 'xing' && !verifiedXing) {
          verifiedXing = rawVal;
          points.xing = 'model-quote';
          quotes.xing = quote;
          if (purpose) channelPurposes.xing = purpose;
        } else if (kind === 'other_social') {
          const classified = classifyPersonalSocialOrImUrl(rawVal);
          if (classified && classified.type !== 'linkedin' && classified.type !== 'xing' && classified.type !== 'whatsapp') {
            const idx = verifiedAdditionalPoints.length;
            const label = `${classified.type}${idx}`;
            verifiedAdditionalPoints.push({
              type: classified.type,
              value: classified.value,
              ...(purpose ? { rawLabel: purpose.slice(0, 120) } : {}),
            });
            points[label] = 'model-quote';
            quotes[label] = quote;
            if (purpose) channelPurposes[label] = purpose;
          }
        }
      }

      // Deterministic same-card email binding when the model verified a CURRENT person on the page
      // without repeating their card's email (e.g. TYPO3/Joomla restored mailto, R3-12) and did not reject it.
      if (canVerifyChannels && verifiedEmails.length === 0 && !rejected.includes('email')) {
        const owned = byOwner.get(key);
        if (owned?.length === 1) {
          const candidateEmail = cleanEmail(owned[0]!)?.value?.toLowerCase();
          if (
            candidateEmail &&
            companyEmailDomain(candidateEmail, company.domain) &&
            !isBusinessRoleMailbox(candidateEmail) &&
            !isRecruitmentMailbox(candidateEmail) &&
            !isPlaceholderPersonalEmail(candidateEmail) &&
            !snapshot?.anchorConflicts.has(candidateEmail) &&
            (modelChannelCiters.get(`email:${candidateEmail}`)?.size ?? 0) <= 1 &&
            verifyWholePageEmailOwnership(candidateEmail)
          ) {
            verifiedEmails.push(candidateEmail);
            points.email = 'same-card';
          }
        }
      }

      // Check ownership first. A claimed or rejected address is not
      // corroboration for an otherwise undated appointment.
      if (canVerifyChannels && appointment.present && !Object.keys(points).length) {
        affiliationStatus = 'PENDING_VERIFY';
        reason = 'unconfirmed';
      }
      const current = affiliationStatus === 'CURRENT';
      const unsupported = empStatus !== 'historical' && !titleGrounded && p.roleStatus === 'CONFIRMED';
      const roleStatus =
        !p.title || unsupported ? 'UNKNOWN_NEEDS_ENRICH' : current ? 'CONFIRMED' : 'CONTEXT_INFERRED';

      // Ground rich person attributes deterministically against page text
      const verifiedMaterialGroups = (ms.material_groups ?? [])
        .map((m) => m.trim())
        .filter((m) => m && containsWholePhraseTokens(fallbackWords, foldWords(m)));
      const verifiedLocation =
        ms.location?.trim() && containsWholePhraseTokens(fallbackWords, foldWords(ms.location))
          ? ms.location.trim()
          : undefined;
      const verifiedLanguages = (ms.languages ?? [])
        .map((l) => l.trim())
        .filter((l) => l && containsWholePhraseTokens(fallbackWords, foldWords(l)));
      const verifiedReportsTo =
        ms.reports_to?.trim() && containsWholePhraseTokens(fallbackWords, foldWords(ms.reports_to))
          ? ms.reports_to.trim()
          : undefined;
      const verifiedBusinessScope = ms.business_scope?.trim() || undefined;
      const tenureQuoteValid = Boolean(ms.tenure_quote && quoteInText(ms.tenure_quote));
      const appointedIso = normalizeIsoDate(ms.appointed_at);
      const departedIso = normalizeIsoDate(ms.departed_at);
      const hasTenure = Boolean(ms.appointed_at || ms.departed_at || (tenureQuoteValid && ms.tenure_quote));

      const details: WebsitePersonEvidenceDetails = {
        ...(verifiedBusinessScope ? { businessScope: verifiedBusinessScope } : {}),
        ...(verifiedMaterialGroups.length ? { materialGroups: verifiedMaterialGroups } : {}),
        ...(verifiedLocation ? { location: verifiedLocation } : {}),
        ...(verifiedLanguages.length ? { languages: verifiedLanguages } : {}),
        ...(verifiedReportsTo ? { reportsTo: verifiedReportsTo } : {}),
        ...(hasTenure
          ? {
              tenure: {
                ...(ms.appointed_at ? { appointedAt: appointedIso ?? ms.appointed_at.trim() } : {}),
                ...(ms.departed_at ? { departedAt: departedIso ?? ms.departed_at.trim() } : {}),
                ...(tenureQuoteValid && ms.tenure_quote ? { quote: ms.tenure_quote.trim() } : {}),
              },
            }
          : {}),
        ...(Object.keys(channelPurposes).length ? { channelPurposes } : {}),
        ...(verifiedPageUpdatedAt ? { pageUpdatedAt: verifiedPageUpdatedAt } : {}),
      };
      const hasDetails = Object.keys(details).length > 0;

      const primaryEmail = verifiedEmails[0];
      const extraEmails = verifiedEmails.slice(1);
      const primaryPhone = verifiedPhones[0];
      const extraPhones = verifiedPhones.slice(1);

      const result: T = {
        ...p,
        modelSource: undefined,
        title: unsupported ? undefined : p.title,
        ...(appointedIso ? { appointedOn: appointedIso } : {}),
        affiliationStatus,
        roleStatus,
        email: primaryEmail,
        emailSourcePage: primaryEmail ? page.url : undefined,
        additionalEmails: extraEmails.length ? extraEmails : undefined,
        phone: primaryPhone?.value,
        phoneType: primaryPhone?.phoneType,
        phoneExt: primaryPhone?.phoneExt,
        phoneAlsoCompanyHotline: primaryPhone?.alsoCompanyHotline,
        phonePageLocation: primaryPhone
          ? (primaryPhone.pageLocation ?? (primaryPhone.value === p.phone ? p.phonePageLocation : undefined))
          : undefined,
        phoneRawLabel: primaryPhone?.rawLabel,
        additionalPhones: extraPhones.length ? extraPhones : undefined,
        whatsapp: verifiedWhatsapp,
        whatsappAlsoCompanyHotline: verifiedWhatsapp ? verifiedWhatsappHotline || undefined : undefined,
        whatsappPageLocation: verifiedWhatsapp
          ? (verifiedWhatsappPageLocation ?? (verifiedWhatsapp === p.whatsapp ? p.whatsappPageLocation : undefined))
          : undefined,
        whatsappRawLabel: verifiedWhatsapp ? verifiedWhatsappLabel : undefined,
        linkedin: verifiedLinkedin,
        xing: verifiedXing,
        additionalPoints: verifiedAdditionalPoints.length ? verifiedAdditionalPoints : undefined,
        ...(!current
          ? { isTargetRole: false, department: undefined, seniority: undefined, buyingRole: undefined }
          : { isTargetRole: isBuyerContact({ ...p, affiliationStatus, roleStatus, isTargetRole: ms.is_target_role }) }),
        ...(snapshot ? { sourcePublishedAt: published } : {}),
        pageBinding: {
          digest,
          claimedTitle: p.title,
          pending:
            pendingEmails.length || pendingSocial.length
              ? {
                  email: pendingEmails[0],
                  additionalEmails: pendingEmails.slice(1),
                  social: [...new Set(pendingSocial)],
                }
              : undefined,
          block: empGrounded ? 'model-quote' : undefined,
          points,
          rejected,
          status: affiliationStatus,
          reason,
          ...(Object.keys(quotes).length ? { quotes } : {}),
          ...(hasDetails ? { details } : {}),
        },
      };
      result.pageBinding!.observationDigest = websiteObservationDigest(result);
      return [result];
    }

    // ── Path 2: Non-Model Fallback / Whitelist / Statutory Verification (reuses single-pass snapshot) ──
    const own = blocks.filter(
      (b) => containsWholePhraseTokens(b.nameText, key) && !names.some((n) => n !== key && containsWholePhraseTokens(b.nameText, n)),
    );
    const title = foldWords(p.title ?? '');
    const role = own
      .filter((b) => containsWholePhraseTokens(b.normalized, title))
      .sort((a, b) => a.text.length - b.text.length);
    const evidence = role[0] ?? own[0];

    // Non-model fallback: NEVER scan bio prose for "Previously" (CE07). Check only title / short standalone role lines,
    // closed past years on title lines, dated news/announcement pages, and explicit past appointment lines.
    const roleLinesHistorical = role.some((b) =>
      b.lines.some(
        (line) =>
          line.length <= 90 &&
          !/\.\s+[A-Z]/u.test(line) &&
          (isPreviousRoleTitleText(line) || (containsWholePhraseTokens(foldWords(line), title) && titleHasClosedPastYear(line))),
      ),
    );
    const appointment = appointmentEvidence(own.map((b) => b.text), published);
    const past =
      isPreviousRoleTitleText(p.title) ||
      titleHasClosedPastYear(p.title) ||
      roleLinesHistorical ||
      isAnnouncementUrl ||
      (news && Boolean(published)) ||
      appointment.historical;
    const foreign =
      !statutory &&
      (isIrSubdomain ||
        own.some(
          (b) =>
            hasCorporateGroupOrProxySignal(b.text, company.name) ||
            isThirdPartyCompanyAttribution({ title: p.title, evidence: b.text }, company),
        ));
    const supported = statutory || (role.length > 0 && !foreign && p.roleStatus === 'CONFIRMED');
    const canVerifyChannels = supported && !past && !news && Boolean(p.title);
    const rejected: string[] = [];
    const points: Record<string, string> = {};

    const accept = (label: string, value?: string, hotline = false, ext?: string) => {
      if (!value) return false;
      const digits = value.replace(/\D/gu, '');
      const block =
        canVerifyChannels &&
        role.find((b) => {
          if (label.startsWith('email')) {
            const lowerVal = value.toLowerCase();
            if (snapshot?.anchorConflicts.has(lowerVal)) return false;
            return (
              (!p.emailSourcePage || p.emailSourcePage === page.url) &&
              companyEmailDomain(value, company.domain) &&
              (normEvalName(matcher.match(value, page.url)?.fullName ?? '') === key ||
                (b.isJsonLd &&
                  !isCompanyFunctionalMailbox(value, company.domain, company.name) &&
                  emailMatchesPersonV3(value, p.fullName, company.name, company.domain) &&
                  blocks.filter((other) => other.isJsonLd && other.text.toLowerCase().includes(lowerVal)).length === 1)) &&
              b.text
                .toLowerCase()
                .split(/[\s<>"':;,?()[\]]+/u)
                .includes(lowerVal)
            );
          }
          if (label.startsWith('phone') || (label === 'whatsapp' && digits.length >= 7)) {
            if (hotline && !ext) return false;
            return findPhoneNumbersInText(b.text, countryHint ?? undefined).some(
              ({ number }) => number.number === value && (number.ext ?? '') === (ext ?? ''),
            );
          }
          return !hotline && b.text.split(/[\s<>"'()[\]]+/u).includes(value);
        });
      if (block) points[label] = block.id;
      else rejected.push(label);
      return Boolean(block);
    };

    const owned = byOwner.get(key);
    const proposed = owned?.length === 1 ? owned[0] : p.email;
    const email = accept('email', proposed) ? proposed : undefined;
    const phone = accept('phone', p.phone, p.phoneAlsoCompanyHotline, p.phoneExt) ? p.phone : undefined;
    const acceptedAdditionalEmails: string[] = [];
    for (const v of p.additionalEmails ?? []) {
      if (accept(`email${acceptedAdditionalEmails.length}`, v)) acceptedAdditionalEmails.push(v);
    }
    const acceptedAdditionalPhones: NonNullable<Person['additionalPhones']>[number][] = [];
    for (const v of p.additionalPhones ?? []) {
      if (accept(`phone${acceptedAdditionalPhones.length}`, v.value, v.alsoCompanyHotline, v.phoneExt)) {
        acceptedAdditionalPhones.push(v);
      }
    }
    const acceptedAdditionalPoints: NonNullable<Person['additionalPoints']>[number][] = [];
    for (const v of p.additionalPoints ?? []) {
      if (accept(`${v.type}${acceptedAdditionalPoints.length}`, v.value, v.alsoCompanyHotline)) {
        acceptedAdditionalPoints.push(v);
      }
    }
    const whatsapp = accept('whatsapp', p.whatsapp, p.whatsappAlsoCompanyHotline) ? p.whatsapp : undefined;
    const linkedin = accept('linkedin', p.linkedin) ? p.linkedin : undefined;
    const xing = accept('xing', p.xing) ? p.xing : undefined;
    const current = canVerifyChannels && (statutory || !appointment.present || Object.keys(points).length > 0);
    const affiliationStatus = past ? 'FORMER_SUSPECTED' : current ? 'CURRENT' : 'PENDING_VERIFY';
    const unsupported = !statutory && !past && !role.length && p.roleStatus === 'CONFIRMED';
    const roleStatus =
      !p.title || unsupported ? 'UNKNOWN_NEEDS_ENRICH' : current ? 'CONFIRMED' : 'CONTEXT_INFERRED';
    const result: T = {
      ...p,
      modelSource: undefined,
      title: unsupported ? undefined : p.title,
      affiliationStatus,
      roleStatus,
      email,
      emailSourcePage: email ? page.url : undefined,
      additionalEmails: p.additionalEmails ? acceptedAdditionalEmails : undefined,
      phone,
      phoneExt: phone ? p.phoneExt : undefined,
      additionalPhones: p.additionalPhones ? acceptedAdditionalPhones : undefined,
      whatsapp,
      linkedin,
      xing,
      additionalPoints: p.additionalPoints ? acceptedAdditionalPoints : undefined,
      ...(!current
        ? { isTargetRole: false, department: undefined, seniority: undefined, buyingRole: undefined }
        : {}),
      ...(snapshot ? { sourcePublishedAt: published } : {}),
      pageBinding: {
        digest,
        claimedTitle: p.title,
        pending: rejected.length
          ? {
              email: rejected.includes('email') ? proposed : undefined,
              additionalEmails: p.additionalEmails?.filter((_, i) => rejected.includes('email' + i)),
              social: ['linkedin', 'xing'].filter((k) => rejected.includes(k)),
            }
          : undefined,
        block: statutory ? 'statutory' : evidence?.id,
        points,
        rejected,
        status: affiliationStatus,
        reason: past ? 'historical' : foreign ? 'other_employer' : current ? 'same_block' : 'unconfirmed',
        ...(verifiedPageUpdatedAt ? { details: { pageUpdatedAt: verifiedPageUpdatedAt } } : {}),
      },
    };
    result.pageBinding!.observationDigest = websiteObservationDigest(result);
    return [result];
  });
  if (process.env.CONTACT_AVATAR_ENABLED === 'true' && !news && !statutory && html) {
    const boundNames = new Set(bound.map(person => normEvalName(person.fullName)));
    const filteredNames = rawPersonNames.filter(name => !boundNames.has(normEvalName(name)));
    attachWebsiteAvatarCandidates(html, page.url, bound, [...filteredNames, ...(outputs?.avatarExcludedNames ?? [])]);
  }
  return bound;
}

/** Keep published numbers even when the verified page output cannot prove a current owner. */
export function retainUnassignedNumbers(
  published: PublishedNumberWriteInput[],
  cards: readonly import('../shared-contact-channel-extractor').StructuredPersonCard[],
  people: readonly Person[],
  url: string,
  sourceType: NumberSourceType,
): void {
  const sourceUrl = safeNonSocialSourceUrl(url);
  if (!sourceUrl) return;
  const retained = new Set(
    people
      .flatMap((p) => [
        ['phone', p.phone, p.phoneExt],
        ['whatsapp', p.whatsapp],
        ...(p.additionalPhones ?? []).map((a) => ['phone', a.value, a.phoneExt]),
      ])
      .map(([kind, value, ext]) => JSON.stringify([kind, value, ext])),
  );
  for (const card of cards) {
    const add = (
      channel: 'phone' | 'whatsapp',
      value?: string,
      phoneExt?: string,
      hotline?: boolean,
      phoneType?: Person['phoneType'],
    ) => {
      if (
        !value ||
        retained.has(JSON.stringify([channel, value, phoneExt])) ||
        published.some((p) => p.channel === channel && p.value === value && p.phoneExt === phoneExt)
      )
        return;
      published.push({
        channel,
        value,
        phoneExt,
        sourceType,
        sourceUrl,
        ...(channel === 'phone' ? { phoneType: phoneType ?? 'unknown' } : {}),
        attributionScope: hotline ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
        unassignedReason: hotline ? undefined : 'model_unclear',
        labelStatus: 'no_label_on_page',
        pageLocation: 'person_card',
        attributionMethod: 'model_unclear_quarantine',
        credibilityTier: 'LOW',
        confidence: 40,
      });
    };
    add('phone', card.phone, card.phoneExt, card.phoneAlsoCompanyHotline, card.phoneType);
    add('whatsapp', card.whatsapp, undefined, card.whatsappAlsoCompanyHotline);
    for (const a of card.additionalPhones ?? [])
      add('phone', a.value, a.phoneExt, a.alsoCompanyHotline, a.phoneType);
  }
}
