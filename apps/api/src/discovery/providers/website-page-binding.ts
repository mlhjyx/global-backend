import { createHash } from 'node:crypto';
import { findPhoneNumbersInText } from 'libphonenumber-js/max';
import { cleanEmail } from '../../acquisition/clean';
import { normalizePhoneCountryHint } from '../company-channel-phone-guard';
import type { CompanyChannelInput, CompanyChannelSourceType } from '../company-contact-channel';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import { classifyContactEmail, isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { parseSourcePublishedAt, safeNonSocialSourceUrl } from '../contact-provenance';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import type { NumberSourceType } from '../number-attribution';
import { normEvalName } from '../page-person-contact-verifier';
import type {
  CompanyProcurementEvidenceInput,
  ProviderContactRecord,
  WebsitePersonEvidenceDetails,
} from '../provider-contract';
import { classifyPersonalSocialOrImUrl } from '../shared-contact-channel-extractor';
import { websiteObservationDigest } from '../website-observation';
import type { ExtractedCompanyEntry, ExtractedPerson } from './contact-extraction';
import { isThirdPartyCompanyAttribution } from './contact-quality-filter';
import { isPreviousRoleTitleText } from './team-context-title';
import { companyEmailDomain } from './website-mailbox';
import {
  containsWholePhraseTokens,
  foldForQuoteMatch,
  foldWords,
  prepareWebsitePage,
  type WebsitePageSnapshot,
} from './website-page-snapshot';
import { buildSameCardEmailMatcher } from './website-person-card-evidence';
import {
  emailMatchesPersonV3,
  isCompanyFunctionalMailbox,
  isPlaceholderPersonalEmail,
  type WebsitePageInput,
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
  | 'phoneRawLabel'
  | 'additionalPhones'
  | 'whatsapp'
  | 'whatsappAlsoCompanyHotline'
  | 'whatsappRawLabel'
  | 'linkedin'
  | 'xing'
  | 'additionalPoints'
  | 'isTargetRole'
  | 'department'
  | 'seniority'
  | 'buyingRole'
  | 'sourcePublishedAt'
  | 'pageBinding'
> & {
  /** Model-direct structured extraction payload from `contact.find_decision_makers` (prompt-v2). */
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
const PAST_YEAR_RE = /(?:^|[^\d])(19\d{2}|20\d{2})(?:$|[^\d])/gu;
const EMAIL_STRIP_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;

function titleHasClosedPastYear(raw: string | undefined): boolean {
  if (!raw) return false;
  const cleaned = raw
    .replace(EMAIL_STRIP_RE, ' ')
    .replace(/https?:\/\/\S+/giu, ' ')
    .replace(/\+?\d[\d\s().\-–—/]{6,}\d/gu, ' ');
  if (OPEN_TENURE_PREFIX_RE.test(cleaned) || OPEN_TENURE_SUFFIX_RE.test(cleaned)) return false;
  const currentYear = new Date().getUTCFullYear();
  for (const m of cleaned.matchAll(PAST_YEAR_RE)) {
    const year = Number.parseInt(m[1]!, 10);
    if (year >= 1970 && year < currentYear) return true;
  }
  return false;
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

function verifyQuoteOnPage(snapshot: WebsitePageSnapshot, quote: string | undefined): boolean {
  if (!quote) return false;
  const folded = foldForQuoteMatch(quote);
  return folded.length >= 3 && snapshot.normalizedQuoteText.includes(folded);
}

/**
 * Deterministic verification of company-level procurement entries & page update date
 * extracted by the decision-maker model (`prompt-v2`).
 */
export function verifyWebsiteCompanyEntries(
  snapshot: WebsitePageSnapshot,
  entries: readonly ExtractedCompanyEntry[],
  company: { domain: string; name?: string; country?: string },
  url: string,
  outputs?: BindWebsitePeopleOutputs,
): void {
  const sourceUrl = safeNonSocialSourceUrl(url);
  if (!sourceUrl || !outputs) return;
  const channelSourceType: CompanyChannelSourceType = outputs.channelSourceType ?? 'contact_page';
  const numberSourceType: NumberSourceType = outputs.sourceType ?? 'team_page';
  const countryHint = normalizePhoneCountryHint(company.country);

  const verifiedPageUpdatedAt =
    outputs.pageUpdatedAt && (!outputs.pageUpdatedQuote || verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote))
      ? outputs.pageUpdatedAt.trim()
      : snapshot.updatedAt;

  if (verifiedPageUpdatedAt && outputs.pageUpdatedQuote && verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote)) {
    addUniqueCompanyEvidence(outputs.companyEvidence, {
      kind: 'page_updated',
      value: verifiedPageUpdatedAt,
      quote: outputs.pageUpdatedQuote.trim(),
      sourceUrl,
      pageUpdatedAt: verifiedPageUpdatedAt,
    });
  }

  for (const entry of entries) {
    const kind = entry.kind;
    const rawValue = entry.value?.trim();
    const quote = entry.quote?.trim();
    if (!kind || !rawValue || !verifyQuoteOnPage(snapshot, quote)) continue;

    const valueOnPage =
      quote!.toLowerCase().includes(rawValue.toLowerCase()) ||
      snapshot.pageHrefs.has(rawValue) ||
      snapshot.normalizedQuoteText.includes(foldForQuoteMatch(rawValue));
    if (!valueOnPage) continue;

    const purpose = entry.purpose?.trim() || undefined;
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
      if (purpose) {
        addUniqueCompanyEvidence(outputs.companyEvidence, {
          kind,
          value: cleaned,
          purpose,
          quote,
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
      addUniquePublishedNumber(outputs.publishedNumbers, {
        channel: 'phone',
        value: e164,
        ...(ext ? { phoneExt: ext } : {}),
        sourceType: numberSourceType,
        sourceUrl,
        phoneType: 'landline',
        attributionScope: 'COMPANY_HOTLINE',
        labelStatus: purpose ? 'explicit_label' : 'no_label_on_page',
        ...(purpose ? { rawLabel: purpose.slice(0, 120) } : {}),
        pageLocation: 'branch_or_dept_block',
        attributionMethod: 'model_verified',
        credibilityTier: 'HIGH',
        confidence: 80,
      });
      continue;
    }

    // URL-based procurement entries: supplier_portal, procurement_form, supplier_requirements, tender_notice
    let resolvedUrl: string | undefined;
    try {
      const parsedUrl = new URL(rawValue, url);
      if (parsedUrl.protocol === 'https:') resolvedUrl = parsedUrl.toString();
    } catch {
      resolvedUrl = undefined;
    }

    if (kind === 'supplier_portal' && resolvedUrl && resolvedUrl.length >= 8 && !/[#\s]/u.test(resolvedUrl)) {
      addUniqueCompanyChannel(outputs.companyChannels, {
        channel: 'supplier_portal',
        value: resolvedUrl,
        subjectVerified: true,
        sourceUrl,
        sourceType: channelSourceType,
      });
    } else if (kind === 'procurement_form' && resolvedUrl && resolvedUrl.length >= 8 && !/[?#\s]/u.test(resolvedUrl)) {
      addUniqueCompanyChannel(outputs.companyChannels, {
        channel: 'form_url',
        value: resolvedUrl,
        subjectVerified: true,
        sourceUrl,
        sourceType: channelSourceType,
      });
    }

    addUniqueCompanyEvidence(outputs.companyEvidence, {
      kind,
      value: resolvedUrl ?? rawValue,
      ...(purpose ? { purpose } : {}),
      quote,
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

  if (snapshot && outputs?.companyEntries?.length) {
    verifyWebsiteCompanyEntries(snapshot, outputs.companyEntries, company, page.url, outputs);
  }
  if (!people.length) return [];

  const names = [...new Set(people.map((p) => normEvalName(p.fullName)).filter(Boolean))];
  const countryHint = normalizePhoneCountryHint(company.country);
  const sourceUrl = safeNonSocialSourceUrl(page.url);
  const published = snapshot?.publishedAt;
  const news = snapshot?.isNews ?? false;
  const urlPathFold = foldWords(new URL(page.url).pathname);
  const isAnnouncementUrl = ANNOUNCEMENT_URL_RE.test(urlPathFold);
  const isIrSubdomain = /^(?:ir|investors?)\./iu.test(new URL(page.url).hostname);
  const verifiedPageUpdatedAt =
    outputs?.pageUpdatedAt &&
    (!outputs.pageUpdatedQuote || (snapshot && verifyQuoteOnPage(snapshot, outputs.pageUpdatedQuote)))
      ? outputs.pageUpdatedAt.trim()
      : snapshot?.updatedAt;

  // Cross-person citation index for model-direct channels (catches shared channels across people[])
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
      } else {
        addCiter(`${ch.kind}:${val}`, key);
      }
    }
  }

  // Lazy same-card matcher (reuses the cached single-pass snapshot; zero extra DOM parse!)
  const matcher = buildSameCardEmailMatcher({
    pages: [page],
    company,
    people: names.map((name) => ({
      fullName: people.find((p) => normEvalName(p.fullName) === name)!.fullName,
      sourcePage: page.url,
      fromModelVerified: true,
    })),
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

  const blocks = snapshot?.blocks ?? [];
  const visible = snapshot?.normalizedNoEmailNames ?? normEvalName(page.text.replace(/\S+@\S+/gu, ' '));
  const fallbackWords = snapshot?.normalizedWords ?? foldWords(page.text);
  const fallbackQuoteHaystack = snapshot?.normalizedQuoteText ?? foldForQuoteMatch(page.text);
  const renderedSegments = snapshot?.renderedSegments ?? [
    { quote: fallbackQuoteHaystack, names: visible },
  ];

  const quoteChunksMatchContainer = (quote: string | undefined, containerQuote: string): boolean => {
    if (!quote || !containerQuote) return false;
    const folded = foldForQuoteMatch(quote);
    if (folded.length < 3) return false;
    if (containerQuote.includes(folded)) return true;
    const parts = quote
      .split(/\r?\n+|(?:\s*(?:\.{3}|…)\s*)+/u)
      .map((part) => foldForQuoteMatch(part))
      .filter((part) => part.length >= 2);
    if (parts.length < 2 || parts.length > 10) return false;
    let pos = 0;
    for (const part of parts) {
      const hit = containerQuote.indexOf(part, pos);
      if (hit < 0) return false;
      pos = hit + part.length;
    }
    return true;
  };

  const quoteInText = (quote: string | undefined): boolean => {
    if (!quote) return false;
    const folded = foldForQuoteMatch(quote);
    if (folded.length >= 3 && fallbackQuoteHaystack.includes(folded)) return true;
    return renderedSegments.some((seg) => quoteChunksMatchContainer(quote, seg.quote));
  };

  return people.flatMap((p) => {
    const key = normEvalName(p.fullName);
    if (
      !key ||
      (!statutory &&
        !containsWholePhraseTokens(visible, key) &&
        !blocks.some((b) => containsWholePhraseTokens(b.nameText, key)))
    ) {
      return [];
    }

    const ms = p.modelSource;
    const isModelDirect = !statutory && Boolean(ms?.employment_status);

    // ── Path 1: Model-Direct Deterministic Verification (prompt-v2, zero historical word lists) ──
    if (isModelDirect && ms) {
      const empStatus = ms.employment_status ?? 'unknown';
      const empQuote = ms.employment_quote?.trim() || ms.evidence?.trim() || '';
      const hasOtherPerson = (nameText: string): boolean =>
        names.some((other) => other !== key && containsWholePhraseTokens(nameText, other));
      const ownBlocksForSafety = blocks.filter(
        (b) => !b.isFooter && containsWholePhraseTokens(b.nameText, key) && !hasOtherPerson(b.nameText),
      );
      const empGrounded =
        quoteInText(empQuote) ||
        ownBlocksForSafety.some((b) => quoteChunksMatchContainer(empQuote, foldForQuoteMatch(b.text)));
      const titleFold = foldWords(p.title ?? '');
      const titleGrounded = Boolean(titleFold && containsWholePhraseTokens(fallbackWords, titleFold));
      const datedNews = (news || isAnnouncementUrl) && Boolean(published || isAnnouncementUrl);
      const hasActiveContactClaim = (ms.channels ?? []).some(
        (ch) => (ch.owner_scope ?? 'personal') === 'personal' && Boolean(ch.value?.trim()),
      );
      const hasStaleOldAppointment =
        !hasActiveContactClaim &&
        (ownBlocksForSafety.some(
          (b) => /\b(?:appointed|named as)\b/iu.test(b.text) && titleHasClosedPastYear(b.text),
        ) ||
          (/\b(?:appointed|named as)\b/iu.test(empQuote) && titleHasClosedPastYear(empQuote)));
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
      if (empStatus === 'historical' || datedNews || hasStaleOldAppointment) {
        affiliationStatus = 'FORMER_SUSPECTED';
        reason = 'historical';
      } else if (empStatus === 'other_employer' || isIrSubdomain || hasCrossGroupOrProxy) {
        affiliationStatus = 'PENDING_VERIFY';
        reason = 'other_employer';
      } else if (empStatus === 'current' && empGrounded && titleGrounded && Boolean(p.title)) {
        affiliationStatus = 'CURRENT';
        reason = 'model_quote_verified';
      }

      const current = affiliationStatus === 'CURRENT';
      const unsupported = empStatus !== 'historical' && !titleGrounded && p.roleStatus === 'CONFIRMED';
      const roleStatus =
        !p.title || unsupported ? 'UNKNOWN_NEEDS_ENRICH' : current ? 'CONFIRMED' : 'CONTEXT_INFERRED';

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
        rawLabel?: string;
      }> = [];
      let verifiedWhatsapp: string | undefined;
      let verifiedWhatsappHotline = false;
      let verifiedWhatsappLabel: string | undefined;
      let verifiedLinkedin: string | undefined;
      let verifiedXing: string | undefined;
      const verifiedAdditionalPoints: Array<NonNullable<ProviderContactRecord['additionalPoints']>[number]> = [];
      const pendingEmails: string[] = [];
      const pendingSocial: string[] = [];

      const verifySinglePersonQuote = (quote: string): boolean => {
        if (!quote) return false;
        const qNames = normEvalName(quote.replace(EMAIL_STRIP_RE, ' '));
        if (!containsWholePhraseTokens(qNames, key) || hasOtherPerson(qNames)) return false;
        // Must match inside a SINGLE card/section segment (never spanning across `\n\n` into footer or sibling cards)
        // OR inside a single non-footer atomic block (e.g. a single <td> inside a two-person <tr> like CE11).
        const inSingleSegment = renderedSegments.some(
          (seg) =>
            containsWholePhraseTokens(seg.names, key) &&
            !hasOtherPerson(seg.names) &&
            quoteChunksMatchContainer(quote, seg.quote),
        );
        if (inSingleSegment) return true;
        return ownBlocksForSafety.some((b) => quoteChunksMatchContainer(quote, foldForQuoteMatch(b.text)));
      };

      const verifyWholePageEmailOwnership = (cleanedEmail: string): boolean => {
        if (!snapshot) return true;
        if (snapshot.anchorConflicts.has(cleanedEmail)) return false;
        const occs = snapshot.emailOccurrences.get(cleanedEmail);
        if (!occs || occs.length === 0 || occs.length > 32) return false;
        if (normEvalName(matcher.match(cleanedEmail, page.url)?.fullName ?? '') === key) return true;
        // Every occurrence of this email across the ENTIRE page (all tags, any length) must belong
        // to this same person (never appearing in a footer, >450-char bio of another exec, or another card).
        for (const occ of occs) {
          if (occ.isFooter) return false;
          if (occ.isLongUnstructured) {
            if (!containsWholePhraseTokens(occ.normNoEmail, key) || hasOtherPerson(occ.normNoEmail)) {
              return false;
            }
            continue;
          }
          const hasOwnAncestor = occ.ancestors.some(
            (a) =>
              (!a.crossedCardBoundary || a.tag === 'td' || a.tag === 'th') &&
              containsWholePhraseTokens(a.normNoEmail, key) &&
              !hasOtherPerson(a.normNoEmail),
          );
          if (!hasOwnAncestor) return false;
        }
        return true;
      };

      const rawChannels = ms.channels ?? [];
      for (const ch of rawChannels) {
        const kind = ch.kind;
        const scope = ch.owner_scope ?? 'personal';
        const rawVal = ch.value?.trim();
        const quote = ch.quote?.trim() ?? '';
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
            addUniquePublishedNumber(outputs?.publishedNumbers, {
              channel: kind === 'whatsapp' ? 'whatsapp' : 'phone',
              value: e164,
              sourceType: outputs?.sourceType ?? 'team_page',
              sourceUrl,
              ...(kind !== 'whatsapp' ? { phoneType: 'landline' } : {}),
              attributionScope: 'COMPANY_HOTLINE',
              labelStatus: purpose ? 'explicit_label' : 'no_label_on_page',
              ...(purpose ? { rawLabel: purpose.slice(0, 120) } : {}),
              pageLocation: 'person_card',
              attributionMethod: 'model_verified',
              credibilityTier: 'HIGH',
              confidence: 80,
            });
          }
          // Company switchboard/hotline can attach to a person ONLY with a verified personal extension!
          if (!ext || kind !== 'phone') {
            rejected.push(kind);
            continue;
          }
        }

        if (!current) {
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
          if (
            !cleaned ||
            !companyEmailDomain(cleaned, company.domain) ||
            isBusinessRoleMailbox(cleaned) ||
            isRecruitmentMailbox(cleaned) ||
            isPlaceholderPersonalEmail(cleaned) ||
            !quote.toLowerCase().includes(cleaned) ||
            (modelChannelCiters.get(`email:${cleaned}`)?.size ?? 0) > 1 ||
            !verifyWholePageEmailOwnership(cleaned)
          ) {
            if (cleaned && isBusinessRoleMailbox(cleaned) && sourceUrl && !snapshot?.anchorConflicts.has(cleaned)) {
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
          if (
            !targetE164 ||
            !matchedInQuote ||
            (modelChannelCiters.get(`phone:${targetE164}#${targetExt}`)?.size ?? 0) > 1
          ) {
            rejected.push('phone');
            continue;
          }
          const isHotline = scope === 'switchboard' || scope === 'hotline';
          if (!verifiedPhones.some((vp) => vp.value === targetE164 && (vp.phoneExt ?? '') === targetExt)) {
            const label = verifiedPhones.length === 0 ? 'phone' : `phone${verifiedPhones.length - 1}`;
            verifiedPhones.push({
              value: targetE164,
              phoneType: 'unknown',
              ...(targetExt ? { phoneExt: targetExt } : {}),
              ...(isHotline ? { alsoCompanyHotline: true } : {}),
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
          const inQuote =
            quote.toLowerCase().includes(rawVal.toLowerCase()) ||
            Boolean(parsedWa && findPhoneNumbersInText(quote, countryHint ?? undefined).some(({ number }) => number.number === targetWa));
          if (!inQuote || (modelChannelCiters.get(`whatsapp:${rawVal.toLowerCase()}`)?.size ?? 0) > 1) {
            rejected.push('whatsapp');
            continue;
          }
          if (!verifiedWhatsapp) {
            verifiedWhatsapp = targetWa;
            verifiedWhatsappHotline = scope === 'hotline' || scope === 'switchboard';
            verifiedWhatsappLabel = purpose?.slice(0, 120);
            points.whatsapp = 'model-quote';
            quotes.whatsapp = quote;
            if (purpose) channelPurposes.whatsapp = purpose;
          }
          continue;
        }

        // linkedin, xing, other_social
        const lowVal = rawVal.toLowerCase();
        const urlPresent =
          quote.toLowerCase().includes(lowVal) &&
          !snapshot?.footerHrefs.has(rawVal) &&
          (!snapshot || snapshot.pageHrefs.has(rawVal) || snapshot.renderedText.toLowerCase().includes(lowVal));
        if (!urlPresent || (modelChannelCiters.get(`${kind}:${lowVal}`)?.size ?? 0) > 1) {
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
        phoneRawLabel: primaryPhone?.rawLabel,
        additionalPhones: extraPhones.length ? extraPhones : undefined,
        whatsapp: verifiedWhatsapp,
        whatsappAlsoCompanyHotline: verifiedWhatsapp ? verifiedWhatsappHotline || undefined : undefined,
        whatsappRawLabel: verifiedWhatsapp ? verifiedWhatsappLabel : undefined,
        linkedin: verifiedLinkedin,
        xing: verifiedXing,
        additionalPoints: verifiedAdditionalPoints.length ? verifiedAdditionalPoints : undefined,
        ...(!current
          ? { isTargetRole: false, department: undefined, seniority: undefined, buyingRole: undefined }
          : {}),
        ...(published ? { sourcePublishedAt: published } : {}),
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
    const past =
      isPreviousRoleTitleText(p.title) ||
      titleHasClosedPastYear(p.title) ||
      roleLinesHistorical ||
      isAnnouncementUrl ||
      (news && Boolean(published)) ||
      own.some(
        (b) =>
          /\b(?:appointed|named as)\b/iu.test(b.text) &&
          (Boolean(published) || titleHasClosedPastYear(b.text)),
      );
    const foreign =
      !statutory &&
      (isIrSubdomain ||
        own.some(
          (b) =>
            hasCorporateGroupOrProxySignal(b.text, company.name) ||
            isThirdPartyCompanyAttribution({ title: p.title, evidence: b.text }, company),
        ));
    const supported = statutory || (role.length > 0 && !foreign && p.roleStatus === 'CONFIRMED');
    const current = supported && !past && !news && Boolean(p.title);
    const affiliationStatus = past ? 'FORMER_SUSPECTED' : current ? 'CURRENT' : 'PENDING_VERIFY';
    const unsupported = !statutory && !past && !role.length && p.roleStatus === 'CONFIRMED';
    const roleStatus =
      !p.title || unsupported ? 'UNKNOWN_NEEDS_ENRICH' : current ? 'CONFIRMED' : 'CONTEXT_INFERRED';
    const rejected: string[] = [];
    const points: Record<string, string> = {};

    const accept = (label: string, value?: string, hotline = false, ext?: string) => {
      if (!value) return false;
      const digits = value.replace(/\D/gu, '');
      const block =
        current &&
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
      whatsapp: accept('whatsapp', p.whatsapp, p.whatsappAlsoCompanyHotline) ? p.whatsapp : undefined,
      linkedin: accept('linkedin', p.linkedin) ? p.linkedin : undefined,
      xing: accept('xing', p.xing) ? p.xing : undefined,
      additionalPoints: p.additionalPoints ? acceptedAdditionalPoints : undefined,
      ...(!current
        ? { isTargetRole: false, department: undefined, seniority: undefined, buyingRole: undefined }
        : {}),
      ...(published ? { sourcePublishedAt: published } : {}),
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
