import { parseHTML } from 'linkedom';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { COMPANY_CHANNEL_PHONE_SHAPE } from '../company-contact-channel';
import {
  canonicalizeCompanyChannelPhoneE164,
  classifyPhoneFactForRouting,
  classifyPhoneLocalContext,
  evaluateCompanyChannelPhone,
  hasFaxPhoneLabel,
  hasPersonalOrMobilePhoneLabel,
  hasPersonRoleTitle,
  hasStrongCorporateSwitchboardLabel,
  isCorporatePhoneSourceContext,
  isCorporateSectionHeadingText,
  looksLikePersonNameText,
  normalizePhoneBaseForParsing,
  parseNormalizedPhoneNumber,
  resolveCompanyPhoneCountryHint,
  type CompanyChannelPhoneRejectionCounts,
  type CompanyChannelPhoneSourceContext,
} from '../company-channel-phone-guard';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import {
  canonicalizeNumberValueForKey,
  computeCredibilityForScope,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapPhoneSourceContextToPageLocation,
  normalizeNumberSourceType,
  sanitizeRawLabel,
  type NumberChannelKind,
} from '../number-attribution';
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
import {
  classifyCompanyChannelUrl,
  extractStructuredChannelsAndPeopleFromHtml,
  hasExplicitCorporateOrDepartmentPhoneLabel,
  hasExplicitHonorificNamedPersonNearEnd,
  isAddressHouseAndPostalSpan,
  isCompanyAddressElement,
  isDocumentLevelFooterElement,
  isFaxElementSubtree,
  isFooterLineOrBlockInPersonContext,
  isStaffDirectoryTableByHeader,
  isVerifiedCorporateMessagingContext,
  lineHasPersonContext,
  stripNonPhoneNumericNoise,
  type CompanyChannelMessagingSourceContext,
} from '../shared-contact-channel-extractor';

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
  /^https?:\/\/(?:(?:www|m|mobile)\.)?(?:linkedin\.com\/(?:company|showcase|school)\/|xing\.com\/(?:pages|companies)\/|x\.com\/|twitter\.com\/|facebook\.com\/|fb\.com\/|instagram\.com\/|youtube\.com\/(?:@|channel\/|c\/|user\/)|tiktok\.com\/@|vk\.com\/|t\.me\/|telegram\.me\/|line\.me\/|lin\.ee\/|zalo\.me\/|pf\.kakao\.com\/|open\.kakao\.com\/|wa\.me\/message\/)/iu;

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
  /** 每个已放行公司电话的来源上下文（供下游写库与跨租户缓存保留 B1 上下文判断）。 */
  readonly phoneContexts?: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  /** N5 M1：每个电话在页面上捕获到的显式标签原文（仅同租户内部流转，严禁进入跨空间缓存）。 */
  readonly phoneLabels?: Readonly<Record<string, string>>;
  readonly faxes?: readonly string[];
  readonly rejectedPhoneReasons?: CompanyChannelPhoneRejectionCounts;
  readonly socialLinks: readonly string[];
  /** 公司级 WhatsApp（E.164 或官方 wa.me/message 短链）。 */
  readonly whatsappNumbers?: readonly string[];
  /** 每个公司级 WhatsApp 的来源上下文（供跨空间缓存门禁验证，与 phoneContexts 同口径）。 */
  readonly whatsappContexts?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>;
  /** 公司级区域 IM 句柄（WeChat / Telegram / LINE / Zalo / Viber / Kakao）。 */
  readonly imHandles?: ReadonlyArray<{
    readonly channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
    readonly value: string;
  }>;
  /** 每个公司级 IM 句柄（key=`${channel}:${value.toLowerCase()}`）的来源上下文。 */
  readonly imHandleContexts?: Readonly<Record<string, CompanyChannelMessagingSourceContext>>;
  /** N5 PR-A：仅限同租户加密落表 `company_contact_number` 的公布号码候选（严禁写入跨空间缓存或 attributes）。 */
  readonly tenantOnlyPublishedNumbers?: readonly PublishedNumberWriteInput[];
  readonly supplierPortalUrl?: string | null;
  readonly hasInquiryForm: boolean;
  readonly contactPageUrl: string | null;
  readonly impressumUrl: string | null;
  readonly statutoryDisclosureUrl?: string | null;
  readonly careersPageUrl: string | null;
}

const PHONE_EXT_STRIP_RE = /\s*(?:ext\.?|extension|app\.?|dw\.?|durchwahl|x)\s*\d{1,6}\s*$/iu;

export function normalizeSwitchboardPhoneValue(
  raw: string,
  countryHint?: string | null,
): string | null {
  const withoutTel = raw.trim().replace(/^(?:tel|callto):\s*/iu, '');
  const withoutExt = withoutTel.replace(PHONE_EXT_STRIP_RE, '').trim();
  const normalizedBase = normalizePhoneBaseForParsing(withoutExt);
  if (!normalizedBase) return null;
  // 统一复用电话守卫核心解析：兼容 `49 (0) 821 / 46046-36`、`++ 44 (0) 20 ...` 与 US 站点里的 `(65) 6844 2504`，
  // 防止先去括号导致国家码与本地号码错拼。
  const normalizedHint = resolveCompanyPhoneCountryHint({ country: countryHint }) ?? undefined;
  if (
    /^[1-9]\d{0,2}[\s.\-–—/]*\(\s*0\s*\)/u.test(normalizedBase) ||
    ((normalizedHint === 'US' || normalizedHint === 'CA') && /^\([1-9]\d\)\s*[0-9]/u.test(normalizedBase))
  ) {
    const parsed = parseNormalizedPhoneNumber(normalizedBase, normalizedHint);
    if (parsed && parsed.isValid() && COMPANY_CHANNEL_PHONE_SHAPE.test(parsed.number)) {
      return parsed.number;
    }
  }
  const compact = normalizedBase.replace(/[^\d+]/gu, '');
  if (!compact) return null;
  const cleaned = compact.startsWith('+')
    ? `+${compact.slice(1).replace(/\+/gu, '')}`
    : compact.replace(/\+/gu, '');
  const digits = cleaned.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return null;
  if (!COMPANY_CHANNEL_PHONE_SHAPE.test(cleaned)) return null;
  return cleaned;
}

const STAFF_CONTAINER_SELECTOR =
  '[class*="team" i], [id*="team" i], [class*="staff" i], [id*="staff" i], [class*="person" i], [class*="member" i], [class*="employee" i], [class*="ansprechpartner" i], [class*="contact-person" i], [class*="vcard" i], [class*="author" i], [class*="leadership" i]';
const PHONE_SPAN_EXTRACT_RE =
  /(?:\+|00)?(?:\(\d{1,4}\)|\d{1,4})[ \t\u00A0()./\-–—]*(?:\(0\)[ \t\u00A0()./\-–—]*)?(?:\d[ \t\u00A0()./\-–—]*){5,16}(?:[ \t\u00A0]*(?:ext\.?|extension|app\.?|x)[ \t\u00A0]*\d{1,6})?/gu;
const LEGAL_NOTICE_TEXT_RE =
  /(?<![\p{L}\p{N}_])(?:impressum|imprint|legal\s+notice|aviso\s+legal|aviso\s+de\s+privacidad|mentions\s+l[eé]gales|note\s+legali|dati\s+societari)(?![\p{L}\p{N}_])/iu;
const STANDALONE_CORPORATE_PHONE_HEADING_RE =
  /^(?:main(?:\s*(?:line|office|phone|tel(?:ephone)?|number))?|switchboard|headquarters|hq|offices?|customer\s*(?:service|support)|sales(?:\s*(?:office|department|team))?|vertrieb|zentrale|telefonzentrale|hotline|reception|standard|accueil|santral|toll[\s-]*free|sans\s*frais)[:.\s]*$/iu;

interface ExtractedPhoneSpanMatch {
  readonly raw: string;
  readonly normalized: string;
  readonly start: number;
  readonly end: number;
}

function extractPhoneSpanMatches(text: string): ExtractedPhoneSpanMatch[] {
  const out: ExtractedPhoneSpanMatch[] = [];
  PHONE_SPAN_EXTRACT_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = PHONE_SPAN_EXTRACT_RE.exec(text)) !== null) {
    const raw = match[0]!;
    // Reject obvious ISO / European dates (2024-05-12 / 12.05.2024).
    if (/^(?:19|20)\d{2}[-./]\d{1,2}[-./]\d{1,2}$/u.test(raw.trim())) continue;
    if (/^\d{1,2}[-./]\d{1,2}[-./](?:19|20)\d{2}$/u.test(raw.trim())) continue;
    if (isAddressHouseAndPostalSpan(text, match.index, match.index + raw.length, raw)) continue;
    const normalized = normalizeSwitchboardPhoneValue(raw);
    if (!normalized) continue;
    out.push({
      raw,
      normalized,
      start: match.index,
      end: match.index + raw.length,
    });
  }
  return out;
}

function extractTrailingInlineTag(text: string, afterIndex: number, limitIndex: number): string {
  const slice = text.slice(afterIndex, Math.min(limitIndex, afterIndex + 28));
  const parenMatch = /^\s*[([]\s*([^()[\]]{1,24})\s*[)\]]/u.exec(slice);
  return parenMatch ? parenMatch[1]! : '';
}

function recordPhoneContext(
  target: Record<string, CompanyChannelPhoneSourceContext>,
  phone: string,
  nextContext: CompanyChannelPhoneSourceContext,
): void {
  const prev = target[phone];
  if (!prev || (!isCorporatePhoneSourceContext(prev) && isCorporatePhoneSourceContext(nextContext))) {
    target[phone] = nextContext;
  }
}

type DomNodeLike = {
  tagName?: string;
  nodeType?: number;
  textContent?: string | null;
  getAttribute?: (name: string) => string | null;
  querySelector?: (sel: string) => DomNodeLike | null;
  querySelectorAll?: (sel: string) => Iterable<DomNodeLike>;
  parentElement?: DomNodeLike | null;
  childNodes?: Iterable<DomNodeLike>;
};

function isInsideTagOrRole(el: unknown, tags: ReadonlySet<string>, roles: ReadonlySet<string>): boolean {
  let cur = el as DomNodeLike | null;
  while (cur) {
    const tag = cur.tagName?.toLowerCase();
    if (tag && tags.has(tag)) return true;
    const role = cur.getAttribute?.('role')?.toLowerCase();
    if (role && roles.has(role)) return true;
    cur = cur.parentElement ?? null;
  }
  return false;
}

function hasAncestor(el: unknown, target: unknown): boolean {
  let cur = el as DomNodeLike | null;
  while (cur) {
    if (cur === target) return true;
    cur = cur.parentElement ?? null;
  }
  return false;
}

function hasPersonNameElementInCard(card: DomNodeLike): boolean {
  for (const child of card.querySelectorAll?.('h2, h3, h4, h5, h6, strong, b, p, span, td, th') ?? []) {
    // 跳过 `<address>` 内部节点，避免把街道或城市名误判为人名。
    if (isInsideTagOrRole(child, new Set(['address']), new Set())) continue;
    // 跳过直接包着 tel:/mailto: 链接的节点自身纯号码文本。
    const raw = (child.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (!raw || raw.length > 64) continue;
    if (looksLikePersonNameText(raw) || lineHasPersonContext(raw)) return true;
  }
  return false;
}

/** 抽取紧邻某条 `<a>` 链接之前的局部前缀文本（只取同一父节点内上一条 tel: 之后到本链接之前的部分）。 */
function extractAnchorLocalContext(anchor: DomNodeLike): { localPrefix: string; trailingTag: string } {
  const parent = anchor.parentElement;
  if (!parent || !parent.childNodes) {
    return { localPrefix: (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim(), trailingTag: '' };
  }
  const beforeParts: string[] = [];
  const afterParts: string[] = [];
  let seenSelf = false;
  for (const node of parent.childNodes) {
    if (node === anchor) {
      seenSelf = true;
      continue;
    }
    const tag = node.tagName?.toLowerCase();
    const isOtherTel =
      tag === 'a' && /^tel:/iu.test((node.getAttribute?.('href') ?? '').trim());
    if (!seenSelf) {
      if (isOtherTel) {
        beforeParts.length = 0;
      } else {
        const txt = (node.textContent ?? '').replace(/\s+/gu, ' ');
        if (txt) beforeParts.push(txt);
      }
    } else {
      if (isOtherTel) break;
      const txt = (node.textContent ?? '').replace(/\s+/gu, ' ');
      if (txt) afterParts.push(txt);
    }
  }
  const rawBefore = beforeParts.join(' ');
  const beforeSegs = rawBefore.split(/[|·•;\n]+/u);
  const localPrefix = `${beforeSegs[beforeSegs.length - 1] ?? ''} ${(anchor.textContent ?? '').replace(/\s+/gu, ' ')}`.trim();
  const rawAfter = afterParts.join(' ').trim();
  const trailingTag = extractTrailingInlineTag(rawAfter, 0, rawAfter.length);
  return { localPrefix, trailingTag };
}

/**
 * Extracts ONLY corporate switchboard/department phones and separates faxes
 * as display-only values. Uses the shared `classifyPhoneLocalContext` +
 * `evaluateCompanyChannelPhone` logic across all DOM regions (header, footer,
 * address/location cards, Impressum, and labeled body text) while excluding
 * staff containers, person cards (including `<strong>`/`<p>`/`<span>` names &
 * role titles), person sections, and multilingual mobile/WhatsApp labels.
 */
function extractSwitchboardPhonesAndFaxes(
  html: string,
  countryHint?: string | null,
  rejectedCounts?: CompanyChannelPhoneRejectionCounts,
  options?: { readonly isImpressumPage?: boolean; readonly sourcePath?: string },
): {
  phones: string[];
  phoneContexts: Record<string, CompanyChannelPhoneSourceContext>;
  phoneLabels: Record<string, string>;
  faxes: string[];
} {
  if (!html) return { phones: [], phoneContexts: {}, phoneLabels: {}, faxes: [] };
  const phones: string[] = [];
  const phoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const phoneLabels: Record<string, string> = {};
  const faxes: string[] = [];
  const seenPhones = new Set<string>();
  const seenFaxes = new Set<string>();
  const isImpressumPage = options?.isImpressumPage === true;
  const sourcePath = options?.sourcePath ?? 'raw_html_switchboard';

  const extractCleanPhoneLabel = (rawPrefix?: string): string | undefined => {
    if (!rawPrefix) return undefined;
    // 取紧邻号码前最后一段标签短语（跳过长句子）
    const tail = rawPrefix.split(/[\n|·•;]+/u).pop() ?? rawPrefix;
    const cleaned = sanitizeRawLabel(tail);
    if (!cleaned || cleaned.length > 64) return undefined;
    if (/^\+?\d[\d\s().\-/]*$/u.test(cleaned)) return undefined;
    if (/https?:\/\//iu.test(cleaned)) return undefined;
    return cleaned;
  };

  const pushFax = (raw: string) => {
    const norm = normalizeSwitchboardPhoneValue(raw);
    if (!norm) return;
    const key = norm.replace(/\D/gu, '');
    if (seenFaxes.has(key) || faxes.length >= 5) return;
    seenFaxes.add(key);
    faxes.push(norm);
  };

  const pushSwitchboardPhone = (
    raw: string,
    sourceContext: CompanyChannelPhoneSourceContext,
    rawLabelPrefix?: string,
  ) => {
    const norm = normalizeSwitchboardPhoneValue(raw, countryHint);
    if (!norm) return;
    const verdict = evaluateCompanyChannelPhone(norm, {
      countryHint,
      sourceContext,
      nearPerson: false,
      rejectedCounts,
      sourcePath,
    });
    if (!verdict.allowed) return;
    const stored = verdict.e164 && COMPANY_CHANNEL_PHONE_SHAPE.test(verdict.e164)
      ? verdict.e164
      : norm;
    const key = stored.replace(/\D/gu, '');
    const rawKey = norm.replace(/\D/gu, '');
    if (seenFaxes.has(key) || seenFaxes.has(rawKey)) {
      return;
    }
    recordPhoneContext(phoneContexts, stored, sourceContext);
    const cleanedLabel = extractCleanPhoneLabel(rawLabelPrefix);
    if (cleanedLabel && !phoneLabels[stored]) {
      phoneLabels[stored] = cleanedLabel;
    }
    if (seenPhones.has(key) || phones.length >= 15) {
      return;
    }
    seenPhones.add(key);
    phones.push(stored);
  };

  try {
    const bounded = html
      .replace(/<!--[\s\S]*?-->/gu, ' ')
      .replace(/<(script|style|noscript|svg|template)\b[^>]*>[\s\S]*?<\/\1>/giu, ' ')
      .replace(/<br\s*\/?>/giu, '\n')
      .slice(0, MAX_GROUP_NARRATIVE_HTML_CHARS);
    const { document } = parseHTML(bounded);
    const root = document.body ?? document.documentElement;
    if (!root) return { phones, phoneContexts, phoneLabels, faxes };

    const HEADER_TAGS = new Set(['header']);
    const HEADER_ROLES = new Set(['banner']);
    const FOOTER_TAGS = new Set(['footer']);
    const FOOTER_ROLES = new Set(['contentinfo']);

    const staffContainers = new Set<object>();
    for (const el of root.querySelectorAll(STAFF_CONTAINER_SELECTOR)) {
      staffContainers.add(el);
    }
    for (const tbl of root.querySelectorAll('table')) {
      if (isStaffDirectoryTableByHeader(tbl)) {
        staffContainers.add(tbl);
      }
    }
    // 识别未标 team/staff 类名的紧凑个人名片与人员表格行（含单名/泰文/越南文/称谓+单名、个人邮箱卡片、或带人员职务/人名且不含强公司总机标签的卡片）。
    for (const el of root.querySelectorAll('div, article, li, section, tr')) {
      if (staffContainers.has(el)) continue;
      const hasDocFooterChild = Array.from(el.querySelectorAll('footer, header')).some((child) =>
        child.localName === 'header' ? true : isDocumentLevelFooterElement(child),
      );
      if (
        isInsideTagOrRole(el, FOOTER_TAGS, FOOTER_ROLES) ||
        isInsideTagOrRole(el, HEADER_TAGS, HEADER_ROLES) ||
        hasDocFooterChild
      ) {
        continue;
      }
      const elText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (elText.length === 0 || elText.length > 500) continue;

      const mailLinks = el.querySelectorAll('a[href^="mailto:" i]');
      let hasPersonalEmail = false;
      let hasRoleEmail = false;
      for (const a of mailLinks) {
        const addr = (a.getAttribute('href') ?? '').replace(/^mailto:/iu, '').split('?', 1)[0]?.trim().toLowerCase() ?? '';
        if (addr.includes('@')) {
          if (isRoleEmail(addr)) hasRoleEmail = true;
          else hasPersonalEmail = true;
        }
      }
      const cardNode = el as unknown as DomNodeLike;
      const hasRoleTitle = hasPersonRoleTitle(elText);
      const hasPersonName = hasPersonNameElementInCard(cardNode) || lineHasPersonContext(elText);

      if (hasPersonalEmail && mailLinks.length <= 2 && (hasPersonName || hasRoleTitle)) {
        staffContainers.add(el);
        continue;
      }

      // 审查项 5：无个人邮箱但带电话的紧凑个人名片（如 `<strong>Jane Doe</strong> Owner <address>100 Main St</address>`
      // 或 `<p>Robert Brown, President</p><address>...</address>`），只要不含法务/Impressum 声明与强公司总机标签即视作人员卡片。
      const hasPhone =
        el.querySelector('a[href^="tel:" i]') !== null || extractPhoneSpanMatches(elText).length > 0;
      if (!hasPhone || hasRoleEmail) continue;
      if (LEGAL_NOTICE_TEXT_RE.test(elText) || hasStrongCorporateSwitchboardLabel(elText)) continue;
      if (hasRoleTitle && !isCorporateSectionHeadingText(elText)) {
        staffContainers.add(el);
        continue;
      }
      const hasAddressChild = el.querySelector('address') !== null;
      if (hasPersonName && (hasAddressChild || (elText.length <= 280 && !/[?!]/u.test(elText)))) {
        staffContainers.add(el);
      }
    }

    const isInsideStaffContainer = (el: unknown): boolean => {
      let cur = el as DomNodeLike | null;
      while (cur) {
        if (staffContainers.has(cur)) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    };

    const isInsideHeader = (el: unknown): boolean =>
      isInsideTagOrRole(el, HEADER_TAGS, HEADER_ROLES);

    const isInsideFooterOrAddress = (el: unknown): boolean => {
      let cur = el as DomNodeLike | null;
      let hops = 0;
      while (cur) {
        const tag = cur.tagName?.toLowerCase();
        if (
          (tag === 'footer' || cur.getAttribute?.('role')?.toLowerCase() === 'contentinfo') &&
          isDocumentLevelFooterElement(cur as unknown as Element)
        ) {
          return true;
        }
        if (tag === 'address' && isCompanyAddressElement(cur as unknown as Element)) {
          return true;
        }
        // 识别带 `<address>` 同块展示的公司门店/厂区地址卡片（排除含人员职务或 h2-h6/strong/b/p/span 人名的个人名片）。
        if (
          hops > 0 &&
          hops <= 2 &&
          tag !== 'body' &&
          tag !== 'html' &&
          tag !== 'main' &&
          !staffContainers.has(cur)
        ) {
          const text = (cur.textContent ?? '').replace(/\s+/gu, ' ').trim();
          if (text.length > 0 && text.length <= 500 && !hasPersonRoleTitle(text)) {
            const addr = cur.querySelector?.('address');
            if (addr && isCompanyAddressElement(addr as unknown as Element) && !hasPersonNameElementInCard(cur)) {
              return true;
            }
          }
        }
        cur = cur.parentElement ?? null;
        hops += 1;
      }
      return false;
    };

    let inPersonSection = false;
    let personSectionContainer: DomNodeLike | null = null;
    let pendingHeadingKind: 'corporate_phone' | 'mobile' | 'fax' | null = null;

    const clearPersonSection = () => {
      inPersonSection = false;
      personSectionContainer = null;
    };

    const elements = root.querySelectorAll(
      'h1, h2, h3, h4, h5, h6, p, li, dt, dd, td, tr, address, footer, header, [role="contentinfo"], [role="banner"], a[href^="tel:" i]',
    );
    const processedTelLinks = new Set<object>();
    const faxSubtreeContainers = new Set<object>();

    const isInsideFaxSubtree = (node: unknown): boolean => {
      let cur = node as DomNodeLike | null;
      while (cur) {
        if (faxSubtreeContainers.has(cur)) return true;
        cur = cur.parentElement ?? null;
      }
      return false;
    };

    const resolvePositiveSwitchboardContext = (args: {
      inFooterOrAddress: boolean;
      localPrefix: string;
      fromCorporateHeading: boolean;
    }): CompanyChannelPhoneSourceContext | null => {
      if (args.inFooterOrAddress) return 'footer_or_address';
      if (isImpressumPage) return 'impressum';
      if (args.fromCorporateHeading || hasExplicitCorporateOrDepartmentPhoneLabel(args.localPrefix)) {
        return 'corporate_switchboard_label';
      }
      return null;
    };

    for (const el of elements) {
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute('role')?.toLowerCase();

      // 若离开此前人名标题所在的紧凑容器，则退出该人员区块。
      if (inPersonSection && personSectionContainer && !hasAncestor(el, personSectionContainer)) {
        clearPersonSection();
      }

      if (
        tag === 'header' ||
        role === 'banner' ||
        ((tag === 'footer' || role === 'contentinfo') && isDocumentLevelFooterElement(el)) ||
        (tag === 'address' && isCompanyAddressElement(el))
      ) {
        clearPersonSection();
        pendingHeadingKind = null;
        continue;
      }
      if (isInsideStaffContainer(el)) {
        for (const a of el.querySelectorAll('a[href^="tel:" i]')) processedTelLinks.add(a);
        continue;
      }
      if (isInsideFaxSubtree(el) || isFaxElementSubtree(el)) {
        faxSubtreeContainers.add(el);
        for (const a of el.querySelectorAll('a[href^="tel:" i]')) {
          processedTelLinks.add(a);
          pushFax(a.getAttribute('href') ?? '');
        }
        if (tag === 'a') {
          processedTelLinks.add(el);
          pushFax(el.getAttribute('href') ?? '');
        } else {
          for (const fm of extractPhoneSpanMatches((el.textContent ?? '').replace(/\s+/gu, ' '))) {
            pushFax(fm.normalized);
          }
        }
        continue;
      }
      if (tag === 'tr') {
        // 表格行交由其子 `<td>` 逐格处理，避免跨格把传真单元格并入同一行文本
        continue;
      }

      if (tag === 'a') {
        if (processedTelLinks.has(el)) continue;
        processedTelLinks.add(el);
        const inHeader = isInsideHeader(el);
        const inFooterOrAddress = isInsideFooterOrAddress(el);
        if (inHeader || inFooterOrAddress) clearPersonSection();
        const headingKind = pendingHeadingKind;
        pendingHeadingKind = null;
        if (headingKind === 'mobile') continue;
        if (headingKind === 'fax') {
          pushFax(el.getAttribute('href') ?? '');
          continue;
        }
        const { localPrefix, trailingTag } = extractAnchorLocalContext(el as unknown as DomNodeLike);
        if (
          hasExplicitHonorificNamedPersonNearEnd(localPrefix) ||
          (inFooterOrAddress &&
            isFooterLineOrBlockInPersonContext(
              (el.parentElement ?? el) as unknown as Element,
              [localPrefix],
              0,
              localPrefix,
            ))
        ) {
          continue;
        }
        const decision = classifyPhoneLocalContext({
          localPrefix,
          trailingTag,
          inHeader,
          inFooterOrAddress,
          isImpressumPage,
          inPersonSection,
          fromCorporateHeading: headingKind === 'corporate_phone',
        });
        if (decision.action === 'fax') {
          pushFax(el.getAttribute('href') ?? '');
        } else if (decision.action === 'allow') {
          if (decision.clearsPersonSection) clearPersonSection();
          const positiveCtx = resolvePositiveSwitchboardContext({
            inFooterOrAddress,
            localPrefix,
            fromCorporateHeading: headingKind === 'corporate_phone',
          });
          if (positiveCtx) {
            pushSwitchboardPhone(el.getAttribute('href') ?? '', positiveCtx);
          }
        }
        continue;
      }

      const rawTextWithLines = (el.textContent ?? '')
        .replace(/\r\n?/gu, '\n')
        .replace(/[ \t\f\v\u00A0]+/gu, ' ')
        .replace(/\n{2,}/gu, '\n')
        .trim();
      const rawText = rawTextWithLines.replace(/\n+/gu, ' ').trim();
      if (!rawText) continue;

      if (tag === 'h1' || tag === 'h2' || tag === 'h3' || tag === 'h4' || tag === 'h5' || tag === 'h6') {
        pendingHeadingKind = null;
        if (hasFaxPhoneLabel(rawText) && rawText.length <= 40) {
          pendingHeadingKind = 'fax';
        } else if (hasPersonalOrMobilePhoneLabel(rawText) && rawText.length <= 40) {
          pendingHeadingKind = 'mobile';
        } else if (STANDALONE_CORPORATE_PHONE_HEADING_RE.test(rawText)) {
          clearPersonSection();
          pendingHeadingKind = 'corporate_phone';
        } else if (isCorporateSectionHeadingText(rawText) || LEGAL_NOTICE_TEXT_RE.test(rawText)) {
          clearPersonSection();
        } else if (looksLikePersonNameText(rawText) || lineHasPersonContext(rawText)) {
          inPersonSection = true;
          const parent = el.parentElement as unknown as DomNodeLike | null;
          const parentTag = parent?.tagName?.toLowerCase();
          personSectionContainer =
            parent && parentTag && !['body', 'html', 'main'].includes(parentTag) ? parent : null;
        }
        continue;
      }

      // 独立的短职务行或人名行（含单名/泰文/越南文/称谓+单名），排除含公司法人后缀与强公司总机标签的行。
      if (
        rawText.length <= 80 &&
        (hasPersonRoleTitle(rawText) || lineHasPersonContext(rawText)) &&
        !isCorporateSectionHeadingText(rawText) &&
        !hasStrongCorporateSwitchboardLabel(rawText) &&
        extractPhoneSpanMatches(rawText).length === 0
      ) {
        inPersonSection = true;
        pendingHeadingKind = null;
        continue;
      }

      // Mark any nested tel: links handled by this block so they aren't double-processed as standalone links.
      const nestedTelLinks = [...el.querySelectorAll('a[href^="tel:" i]')];
      for (const a of nestedTelLinks) processedTelLinks.add(a);

      const inHeader = isInsideHeader(el);
      const inFooter = isInsideFooterOrAddress(el);
      if (inHeader || inFooter) clearPersonSection();

      const headingKind = pendingHeadingKind;
      pendingHeadingKind = null;
      if (headingKind === 'mobile') continue;

      // 补齐 `<dd>` 紧邻前 `<dt>` 与 `<td>` 紧邻前标签单元格的标签前缀，确保跨单元格总机/传真语义不丢失
      let effectiveText = rawTextWithLines;
      if (tag === 'dd' || tag === 'td') {
        const prevSib = el.previousElementSibling;
        if (prevSib && (prevSib.localName === 'dt' || prevSib.localName === 'th' || prevSib.localName === 'td')) {
          const prevTxt = (prevSib.textContent ?? '').replace(/\s+/gu, ' ').trim();
          if (
            prevTxt &&
            prevTxt.length <= 40 &&
            !/\d{6,}/u.test(prevTxt.replace(/\D/gu, '')) &&
            !effectiveText.toLowerCase().startsWith(prevTxt.toLowerCase())
          ) {
            effectiveText = `${prevTxt.replace(/[:：]+$/u, '')}: ${effectiveText}`;
          }
        }
      }

      const segments = effectiveText.split(/[|·•;]+/u).map((s) => s.trim()).filter(Boolean);
      const effectiveLines = effectiveText.split(/\n+/u).map((s) => s.trim()).filter(Boolean);
      const blockHandledDigits = new Set<string>();
      for (const seg of segments) {
        const cleanSeg = stripNonPhoneNumericNoise(seg);
        if (!cleanSeg) continue;
        const matches = extractPhoneSpanMatches(cleanSeg);
        if (matches.length === 0) continue;

        let prevEnd = 0;
        for (let idx = 0; idx < matches.length; idx += 1) {
          const m = matches[idx]!;
          const nextStart = idx + 1 < matches.length ? matches[idx + 1]!.start : cleanSeg.length;
          const localPrefix = cleanSeg.slice(prevEnd, m.start);
          const trailingTag = extractTrailingInlineTag(cleanSeg, m.end, nextStart);
          prevEnd = m.end;
          blockHandledDigits.add(m.normalized.replace(/\D/gu, ''));

          if (headingKind === 'fax') {
            pushFax(m.normalized);
            continue;
          }
          const segLineIdx = Math.max(
            0,
            effectiveLines.findIndex((ln) => ln.includes(m.raw.trim())),
          );
          if (
            hasExplicitHonorificNamedPersonNearEnd(localPrefix) ||
            (inFooter
              ? isFooterLineOrBlockInPersonContext(el as unknown as Element, effectiveLines, segLineIdx, effectiveText)
              : lineHasPersonContext(localPrefix) || lineHasPersonContext(effectiveLines[segLineIdx] ?? seg))
          ) {
            continue;
          }

          const decision = classifyPhoneLocalContext({
            localPrefix,
            trailingTag,
            inHeader,
            inFooterOrAddress: inFooter,
            isImpressumPage,
            inPersonSection,
            fromCorporateHeading: headingKind === 'corporate_phone',
          });
          if (decision.action === 'fax') {
            pushFax(m.normalized);
          } else if (decision.action === 'allow') {
            if (decision.clearsPersonSection) clearPersonSection();
            // 三分法路由：必须具备正面公司证据（页脚/地址、Impressum、明确公司或部门标签），裸 Tel:/Phone: 与泛化正文一律丢弃
            const positiveCtx = resolvePositiveSwitchboardContext({
              inFooterOrAddress: inFooter,
              localPrefix,
              fromCorporateHeading: headingKind === 'corporate_phone',
            });
            if (positiveCtx) {
              pushSwitchboardPhone(m.normalized, positiveCtx, localPrefix);
            }
          }
        }
      }

      // 处理块内 `href="tel:..."` 但可见文本不含数字的链接（如 `<a href="tel:3125550100">Call us</a>`）。
      for (const a of nestedTelLinks) {
        const hrefNorm = normalizeSwitchboardPhoneValue(a.getAttribute('href') ?? '');
        if (!hrefNorm) continue;
        if (blockHandledDigits.has(hrefNorm.replace(/\D/gu, ''))) continue;
        if (headingKind === 'fax') {
          pushFax(hrefNorm);
          continue;
        }
        const { localPrefix, trailingTag } = extractAnchorLocalContext(a as unknown as DomNodeLike);
        if (
          hasExplicitHonorificNamedPersonNearEnd(localPrefix) ||
          (inFooter && isFooterLineOrBlockInPersonContext(el as unknown as Element, segments, 0, effectiveText))
        ) {
          continue;
        }
        const decision = classifyPhoneLocalContext({
          localPrefix,
          trailingTag,
          inHeader,
          inFooterOrAddress: inFooter,
          isImpressumPage,
          inPersonSection,
          fromCorporateHeading: headingKind === 'corporate_phone',
        });
        if (decision.action === 'fax') {
          pushFax(hrefNorm);
        } else if (decision.action === 'allow') {
          if (decision.clearsPersonSection) clearPersonSection();
          const positiveCtx = resolvePositiveSwitchboardContext({
            inFooterOrAddress: inFooter,
            localPrefix,
            fromCorporateHeading: headingKind === 'corporate_phone',
          });
          if (positiveCtx) {
            pushSwitchboardPhone(hrefNorm, positiveCtx, localPrefix);
          }
        }
      }
    }
  } catch {
    return { phones, phoneContexts, phoneLabels, faxes };
  }

  return { phones, phoneContexts, phoneLabels, faxes };
}

export interface ExtractedCompanyChannelPhonesResult {
  readonly phones: readonly string[];
  readonly phoneContexts: Readonly<Record<string, CompanyChannelPhoneSourceContext>>;
  readonly phoneLabels?: Readonly<Record<string, string>>;
  readonly faxes: readonly string[];
  readonly rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts;
}

/**
 * 共享纯文本公司电话抽取（用于无原始 HTML 仅有文本/Markdown 缓存时的 `public_web` / Impressum 链）：
 * 与 HTML 链共用同一套 `classifyPhoneLocalContext` 与 `evaluateCompanyChannelPhone` 口径。
 */
export function extractCompanyChannelPhonesFromText(
  text: string,
  options?: {
    readonly countryHint?: string | null;
    readonly isImpressumPage?: boolean;
    readonly sourcePath?: string;
    readonly rejectedCounts?: CompanyChannelPhoneRejectionCounts;
  },
): ExtractedCompanyChannelPhonesResult {
  const phones: string[] = [];
  const phoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const faxes: string[] = [];
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = options?.rejectedCounts ?? {};
  if (!text) return { phones, phoneContexts, faxes, rejectedPhoneReasons };

  const seenPhones = new Set<string>();
  const seenFaxes = new Set<string>();
  const isImpressumPage = options?.isImpressumPage === true;
  const sourcePath = options?.sourcePath ?? 'company_phone_text';
  let inPersonSection = false;

  const lines = text.split(/\r?\n/u);
  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+/gu, ' ').trim();
    if (!line) continue;
    const cleanLine = stripNonPhoneNumericNoise(line);
    if (!cleanLine) continue;

    const lineMatches = extractPhoneSpanMatches(cleanLine);
    if (lineMatches.length === 0) {
      if (isCorporateSectionHeadingText(cleanLine) || LEGAL_NOTICE_TEXT_RE.test(cleanLine)) {
        inPersonSection = false;
      } else if (
        looksLikePersonNameText(cleanLine) ||
        lineHasPersonContext(cleanLine) ||
        (cleanLine.length <= 80 &&
          hasPersonRoleTitle(cleanLine) &&
          !hasStrongCorporateSwitchboardLabel(cleanLine))
      ) {
        inPersonSection = true;
      }
      continue;
    }

    const segments = cleanLine.split(/[|·•;]+/u).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      const matches = extractPhoneSpanMatches(seg);
      let prevEnd = 0;
      for (let idx = 0; idx < matches.length; idx += 1) {
        const m = matches[idx]!;
        const nextStart = idx + 1 < matches.length ? matches[idx + 1]!.start : seg.length;
        const localPrefix = seg.slice(prevEnd, m.start);
        const trailingTag = extractTrailingInlineTag(seg, m.end, nextStart);
        prevEnd = m.end;

        const decision = classifyPhoneLocalContext({
          localPrefix,
          trailingTag,
          isImpressumPage,
          inPersonSection,
        });
        if (decision.action === 'fax') {
          const fKey = m.normalized.replace(/\D/gu, '');
          if (!seenFaxes.has(fKey) && faxes.length < 5) {
            seenFaxes.add(fKey);
            faxes.push(m.normalized);
          }
          continue;
        }
        if (decision.action !== 'allow') continue;
        if (decision.clearsPersonSection) inPersonSection = false;
        if (lineHasPersonContext(localPrefix)) continue;
        const positiveTextCtx: CompanyChannelPhoneSourceContext | null = isImpressumPage
          ? 'impressum'
          : hasExplicitCorporateOrDepartmentPhoneLabel(localPrefix)
            ? 'corporate_switchboard_label'
            : null;
        if (!positiveTextCtx) {
          continue;
        }
        const verdict = evaluateCompanyChannelPhone(m.normalized, {
          countryHint: options?.countryHint,
          sourceContext: positiveTextCtx,
          nearPerson: false,
          rejectedCounts: rejectedPhoneReasons,
          sourcePath,
        });
        if (!verdict.allowed) continue;
        const stored =
          verdict.e164 && COMPANY_CHANNEL_PHONE_SHAPE.test(verdict.e164)
            ? verdict.e164
            : m.normalized;
        const key = stored.replace(/\D/gu, '');
        if (seenFaxes.has(key)) continue;
        recordPhoneContext(phoneContexts, stored, positiveTextCtx);
        if (seenPhones.has(key) || phones.length >= 15) continue;
        seenPhones.add(key);
        phones.push(stored);
      }
    }
  }

  return { phones, phoneContexts, faxes, rejectedPhoneReasons };
}

/**
 * 共享 HTML 公司电话抽取入口：合并 JSON-LD、DOM 总机/页眉/页脚/地址卡片与内联 SVG，
 * 供官网流式链（`extractHtmlChannelsAndLinks`）与 `public_web`/Impressum 收集链（`collectCompanyChannels`）共同调用，
 * 保证同一页面走两条链的电话识别与上下文判断完全一致。
 */
export function extractCompanyChannelPhonesFromHtml(
  html: string,
  options: {
    readonly pageUrl: string;
    readonly domain?: string | null;
    readonly countryHint?: string | null;
    readonly isImpressumPage?: boolean;
    readonly precomputedJsonLd?: JsonLdFacts;
    readonly precomputedSvgPhones?: readonly string[];
    readonly sourcePath?: string;
    readonly rejectedCounts?: CompanyChannelPhoneRejectionCounts;
  },
): ExtractedCompanyChannelPhonesResult {
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = options.rejectedCounts ?? {};
  const initialCountryHint = resolveCompanyPhoneCountryHint({
    country: options.countryHint,
    domain: options.domain,
    url: options.pageUrl,
  });
  const jsonLd =
    options.precomputedJsonLd ?? extractJsonLdFacts(html, initialCountryHint, rejectedPhoneReasons);
  const effectiveCountryHint = resolveCompanyPhoneCountryHint({
    country: options.countryHint,
    fallbackCountry: jsonLd.addresses?.[0]?.country,
    domain: options.domain,
    url: options.pageUrl,
  });

  let isImpressumPage: boolean;
  if (typeof options.isImpressumPage === 'boolean') {
    isImpressumPage = options.isImpressumPage;
  } else {
    try {
      const pathname = decodeURIComponent(new URL(options.pageUrl).pathname);
      isImpressumPage =
        IMPRESSUM_PATH_RE.test(pathname) || STATUTORY_DISCLOSURE_PATH_RE.test(pathname);
    } catch {
      isImpressumPage = false;
    }
  }

  const switchboard = extractSwitchboardPhonesAndFaxes(
    html,
    effectiveCountryHint,
    rejectedPhoneReasons,
    { isImpressumPage, sourcePath: options.sourcePath },
  );

  const rawSvgPhones =
    options.precomputedSvgPhones ??
    (contactImageOcrEnabled()
      ? extractInlineSvgContactsFromHtml(html, options.pageUrl).phones
      : []);
  const svgPhones: string[] = [];
  // L1 白名单约束：内联 SVG 电话仅在法定披露页（impressum）具备明确白名单上下文时收录，
  // 非法定披露页的普通正文内联 SVG 不再以 generic_page_text 写入公司渠道。
  const svgSourceContext: CompanyChannelPhoneSourceContext = 'impressum';
  if (isImpressumPage) {
    for (const rawPhone of rawSvgPhones) {
      const normalized = normalizeSwitchboardPhoneValue(rawPhone, effectiveCountryHint);
      if (!normalized) continue;
      const verdict = evaluateCompanyChannelPhone(normalized, {
        countryHint: effectiveCountryHint,
        sourceContext: svgSourceContext,
        rejectedCounts: rejectedPhoneReasons,
        sourcePath: options.sourcePath ?? 'raw_html_inline_svg',
      });
      if (!verdict.allowed) continue;
      svgPhones.push(
        verdict.e164 && COMPANY_CHANNEL_PHONE_SHAPE.test(verdict.e164) ? verdict.e164 : normalized,
      );
    }
  }

  const allPhones: string[] = [...jsonLd.phones, ...switchboard.phones, ...svgPhones];
  const mergedPhoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  for (const phone of jsonLd.phones) {
    recordPhoneContext(mergedPhoneContexts, phone, 'json_ld_org');
  }
  for (const [phone, ctx] of Object.entries(switchboard.phoneContexts)) {
    recordPhoneContext(mergedPhoneContexts, phone, ctx);
  }
  for (const phone of svgPhones) {
    recordPhoneContext(mergedPhoneContexts, phone, svgSourceContext);
  }

  const dedupedFaxes = uniqueCapped([...(jsonLd.faxes ?? []), ...switchboard.faxes], 5);
  const faxDigitKeys = new Set<string>();
  for (const fax of dedupedFaxes) {
    faxDigitKeys.add(fax.replace(/\D/gu, ''));
    const faxE164 = canonicalizeCompanyChannelPhoneE164(fax, effectiveCountryHint);
    if (faxE164) faxDigitKeys.add(faxE164.replace(/\D/gu, ''));
  }
  const dedupedPhones = uniqueCapped(
    allPhones.filter((p) => !faxDigitKeys.has(p.replace(/\D/gu, ''))),
    15,
  );
  const dedupedPhoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const dedupedPhoneLabels: Record<string, string> = {};
  for (const phone of dedupedPhones) {
    const ctx = mergedPhoneContexts[phone];
    if (ctx) dedupedPhoneContexts[phone] = ctx;
    const lbl = switchboard.phoneLabels[phone];
    if (lbl) dedupedPhoneLabels[phone] = lbl;
  }

  return {
    phones: dedupedPhones,
    phoneContexts: dedupedPhoneContexts,
    ...(Object.keys(dedupedPhoneLabels).length > 0 ? { phoneLabels: dedupedPhoneLabels } : {}),
    faxes: dedupedFaxes,
    rejectedPhoneReasons,
  };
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
    .replace(/<\/?(?:address|article|aside|blockquote|br|dd|div|dl|dt|footer|h[1-6]|header|hr|li|main|nav|ol|p|pre|section|table|tbody|td|tfoot|th|thead|tr|ul)\b[^>]*>/giu, '\n')
    .replace(/<[^>]+>/gu, ' '))
    .replace(/[^\S\n]+/gu, ' ')
    .replace(/\s*\n\s*/gu, '\n')
    .trim();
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

export function extractJsonLdFacts(
  html: string,
  countryHint?: string | null,
  rejectedCounts?: CompanyChannelPhoneRejectionCounts,
): JsonLdFacts {
  const organizationNames: string[] = [];
  const descriptions: string[] = [];
  const emails: string[] = [];
  const phones: string[] = [];
  const rawPhoneCandidates: Array<{ readonly tel: string; readonly nodeCountry?: string }> = [];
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
        (t) =>
          t.includes('organization') ||
          t.includes('localbusiness') ||
          t.includes('corporation') ||
          t.endsWith('business'),
      );
      const isContactPointNode = types.includes('contactpoint');
      let nodeCountry: string | undefined;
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
          if (!nodeCountry && parsedAddr.country) nodeCountry = parsedAddr.country;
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
          rawPhoneCandidates.push({ tel, ...(nodeCountry ? { nodeCountry } : {}) });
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

  for (const candidate of rawPhoneCandidates) {
    const effectiveCountry = resolveCompanyPhoneCountryHint({
      country: countryHint,
      fallbackCountry: candidate.nodeCountry ?? addresses[0]?.country,
    });
    const normalized = normalizeSwitchboardPhoneValue(candidate.tel, effectiveCountry);
    if (!normalized) continue;
    const verdict = evaluateCompanyChannelPhone(normalized, {
      countryHint: effectiveCountry,
      sourceContext: 'json_ld_org',
      nearPerson: false,
      rejectedCounts,
      sourcePath: 'raw_html_json_ld',
    });
    if (!verdict.allowed) continue;
    const stored = verdict.e164 && COMPANY_CHANNEL_PHONE_SHAPE.test(verdict.e164)
      ? verdict.e164
      : normalized;
    phones.push(stored);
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
  countryHint?: string | null,
): HtmlChannelsAndLinks {
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = {};
  const initialCountryHint = resolveCompanyPhoneCountryHint({
    country: countryHint,
    domain,
    url: pageUrl,
  });
  const jsonLd = extractJsonLdFacts(html, initialCountryHint, rejectedPhoneReasons);
  const effectiveCountryHint = resolveCompanyPhoneCountryHint({
    country: countryHint,
    fallbackCountry: jsonLd.addresses?.[0]?.country,
    domain,
    url: pageUrl,
  });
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
  const phoneExtract = extractCompanyChannelPhonesFromHtml(html, {
    pageUrl,
    domain,
    countryHint: effectiveCountryHint,
    precomputedJsonLd: jsonLd,
    precomputedSvgPhones: svgContacts?.phones ?? [],
    rejectedCounts: rejectedPhoneReasons,
  });
  const pageKind: 'impressum' | 'contact_page' | 'homepage' = IMPRESSUM_PATH_RE.test(pageUrl)
    ? 'impressum'
    : CONTACT_PATH_RE.test(pageUrl)
      ? 'contact_page'
      : 'homepage';
  const pageSourceType = normalizeNumberSourceType(pageKind);
  const structured = extractStructuredChannelsAndPeopleFromHtml({
    html,
    pageUrl,
    companyDomain: domain,
    countryHint: effectiveCountryHint,
    sourceOrigin: 'own_website',
    pageKind,
  });
  const allPhones: string[] = [];
  const mergedPhoneContexts: Record<string, CompanyChannelPhoneSourceContext> = {};
  const mergedPhoneLabels: Record<string, string> = {};
  const seenPhones = new Set<string>();
  const publishedNumbers: PublishedNumberWriteInput[] = [];
  const publishedIndexByKey = new Map<string, number>();

  const pushPublishedNumber = (item: PublishedNumberWriteInput) => {
    const key =
      item.channel === 'phone'
        ? `phone:${canonicalizeNumberValueForKey('phone', item.value)}|${item.phoneExt ?? ''}`
        : `${item.channel}:${canonicalizeNumberValueForKey(item.channel, item.value)}`;
    const existingIdx = publishedIndexByKey.get(key);
    if (existingIdx === undefined) {
      if (publishedNumbers.length >= 64) return;
      publishedIndexByKey.set(key, publishedNumbers.length);
      publishedNumbers.push(item);
      return;
    }
    const prev = publishedNumbers[existingIdx]!;
    if (item.attributionScope === 'COMPANY_HOTLINE' && prev.attributionScope !== 'COMPANY_HOTLINE') {
      publishedNumbers[existingIdx] = item;
    } else if (item.attributionScope === prev.attributionScope) {
      // N5 M1：绝不用 no_label_on_page 压掉显式页面标签；若新条目带显式标签则补齐
      if (
        prev.labelStatus !== 'explicit_label' &&
        item.labelStatus === 'explicit_label' &&
        item.rawLabel
      ) {
        publishedNumbers[existingIdx] = {
          ...prev,
          ...(item.confidence > prev.confidence ? item : {}),
          labelStatus: 'explicit_label',
          rawLabel: item.rawLabel,
        };
      } else if (item.confidence > prev.confidence) {
        publishedNumbers[existingIdx] = {
          ...prev,
          ...item,
          ...(prev.labelStatus === 'explicit_label' && prev.rawLabel && item.labelStatus !== 'explicit_label'
            ? { labelStatus: 'explicit_label' as const, rawLabel: prev.rawLabel }
            : {}),
        };
      }
    }
  };

  for (const rawPhone of phoneExtract.phones) {
    const ctx = phoneExtract.phoneContexts[rawPhone];
    const fact = classifyPhoneFactForRouting(rawPhone, { countryHint: effectiveCountryHint });
    if (!fact.valid) continue;
    const stored = fact.e164;
    const capturedLabel = sanitizeRawLabel(
      phoneExtract.phoneLabels?.[rawPhone] ?? phoneExtract.phoneLabels?.[stored],
    );
    if (fact.phoneType === 'mobile' || fact.phoneType === 'unknown') {
      const isCorpCtx = isCorporatePhoneSourceContext(ctx);
      const scope = isCorpCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const method =
        ctx === 'json_ld_org'
          ? 'json_ld_structured'
          : isCorpCtx
            ? 'dom_explicit_label'
            : 'whitelist_fallback_quarantine';
      const labelStatus = capturedLabel ? ('explicit_label' as const) : ('no_label_on_page' as const);
      const pageLocation = mapPhoneSourceContextToPageLocation(ctx, pageSourceType);
      const cred = computeCredibilityForScope({
        scope,
        attributionMethod: method,
        pageLocation,
        labelStatus,
      });
      pushPublishedNumber({
        channel: 'phone',
        value: stored,
        phoneType: fact.phoneType,
        attributionScope: scope,
        unassignedReason: isCorpCtx ? 'corporate_mobile' : 'unlabelled_body_channel',
        labelStatus,
        ...(capturedLabel ? { rawLabel: capturedLabel } : {}),
        pageLocation,
        sourceType: pageSourceType,
        sourceUrl: pageUrl,
        attributionMethod: method,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      continue;
    }
    if (!seenPhones.has(stored)) {
      seenPhones.add(stored);
      allPhones.push(stored);
    }
    if (ctx) {
      recordPhoneContext(mergedPhoneContexts, stored, ctx);
    }
    if (capturedLabel && !mergedPhoneLabels[stored]) {
      mergedPhoneLabels[stored] = capturedLabel;
    }
  }

  const allSocials: string[] = [...jsonLd.socialLinks, ...structured.companySocialLinks].filter(
    (link) => {
      const classified = classifyCompanyChannelUrl(link, { countryHint: effectiveCountryHint });
      if (
        classified &&
        isNumberChannelKind(classified.channel) &&
        isPhoneNumberBearingChannelValue(classified.channel, classified.value)
      ) {
        return false;
      }
      return true;
    },
  );
  const whatsappNumbers: string[] = [];
  const whatsappContexts: Record<string, CompanyChannelMessagingSourceContext> = {};
  const seenWa = new Set<string>();
  const imHandles: Array<{
    channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
    value: string;
  }> = [];
  const imHandleContexts: Record<string, CompanyChannelMessagingSourceContext> = {};
  const seenIm = new Set<string>();
  const recordMsgCtx = (
    target: Record<string, CompanyChannelMessagingSourceContext>,
    key: string,
    ctx: CompanyChannelMessagingSourceContext | undefined,
  ) => {
    if (!ctx) return;
    const prev = target[key];
    if (!prev || (!isVerifiedCorporateMessagingContext(prev) && isVerifiedCorporateMessagingContext(ctx))) {
      target[key] = ctx;
    }
  };
  for (const ch of structured.companyChannels) {
    if (
      ch.channel === 'phone' &&
      ch.phoneSourceContext === 'floating_widget' &&
      ch.phoneType !== 'mobile' &&
      ch.phoneType !== 'unknown'
    ) {
      if (!seenPhones.has(ch.value)) {
        seenPhones.add(ch.value);
        allPhones.push(ch.value);
      }
      if (!mergedPhoneContexts[ch.value]) {
        mergedPhoneContexts[ch.value] = 'floating_widget';
      }
    } else if (ch.channel === 'whatsapp') {
      if (!isVerifiedCorporateMessagingContext(ch.messagingSourceContext)) continue;
      // 全号码加密档：仅非号码型官方短链（wa.me/message/...）留在明文 whatsappNumbers，号码型走加密 publishedNumbers
      if (isPhoneNumberBearingChannelValue('whatsapp', ch.value)) {
        const cred = computeCredibilityForScope({
          scope: 'COMPANY_HOTLINE',
          attributionMethod: ch.attributionMethod ?? 'dom_explicit_label',
        });
        pushPublishedNumber({
          channel: 'whatsapp',
          value: ch.value,
          attributionScope: 'COMPANY_HOTLINE',
          unassignedReason: 'corporate_messaging_number',
          labelStatus: ch.labelStatus ?? 'icon_only',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
          pageLocation: ch.pageLocation ?? 'document_footer',
          sourceType: pageSourceType,
          sourceUrl: ch.sourceUrl ?? pageUrl,
          attributionMethod: ch.attributionMethod ?? 'dom_explicit_label',
          credibilityTier: ch.credibilityTier ?? cred.credibilityTier,
          confidence: ch.confidence ?? cred.confidence,
        });
        continue;
      }
      recordMsgCtx(whatsappContexts, ch.value, ch.messagingSourceContext);
      if (!seenWa.has(ch.value)) {
        seenWa.add(ch.value);
        whatsappNumbers.push(ch.value);
      }
    } else if (
      ch.channel === 'wechat' ||
      ch.channel === 'telegram' ||
      ch.channel === 'line' ||
      ch.channel === 'zalo' ||
      ch.channel === 'viber' ||
      ch.channel === 'kakao'
    ) {
      if (!isVerifiedCorporateMessagingContext(ch.messagingSourceContext)) continue;
      if (isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
        const cred = computeCredibilityForScope({
          scope: 'COMPANY_HOTLINE',
          attributionMethod: ch.attributionMethod ?? 'dom_explicit_label',
        });
        pushPublishedNumber({
          channel: ch.channel,
          value: ch.value,
          attributionScope: 'COMPANY_HOTLINE',
          unassignedReason: 'corporate_messaging_number',
          labelStatus: ch.labelStatus ?? 'icon_only',
          ...(ch.labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
          pageLocation: ch.pageLocation ?? 'document_footer',
          sourceType: pageSourceType,
          sourceUrl: ch.sourceUrl ?? pageUrl,
          attributionMethod: ch.attributionMethod ?? 'dom_explicit_label',
          credibilityTier: ch.credibilityTier ?? cred.credibilityTier,
          confidence: ch.confidence ?? cred.confidence,
        });
        continue;
      }
      const imKey = `${ch.channel}:${ch.value.toLowerCase()}`;
      recordMsgCtx(imHandleContexts, imKey, ch.messagingSourceContext);
      if (!seenIm.has(imKey)) {
        seenIm.add(imKey);
        imHandles.push({ channel: ch.channel, value: ch.value });
      }
    }
  }

  // 合入统一抽取器产出的加密公布号码栏候选（公司热线手机、按手机号开的 IM、正文未核实号码）
  for (const pn of structured.publishedNumbers ?? []) {
    if (pn.channel === 'phone' && !pn.phoneExt && seenPhones.has(pn.value)) continue;
    pushPublishedNumber({
      channel: pn.channel,
      value: pn.value,
      ...(pn.phoneType ? { phoneType: pn.phoneType } : {}),
      ...(pn.phoneExt ? { phoneExt: pn.phoneExt } : {}),
      attributionScope: pn.attributionScope,
      unassignedReason: pn.unassignedReason,
      labelStatus: pn.labelStatus,
      ...(pn.labelStatus === 'explicit_label' && pn.rawLabel ? { rawLabel: pn.rawLabel } : {}),
      pageLocation: pn.pageLocation,
      sourceType: pageSourceType,
      sourceUrl: pn.sourceUrl ?? pageUrl,
      attributionMethod: pn.attributionMethod,
      credibilityTier: pn.credibilityTier,
      confidence: pn.confidence,
    });
  }

  // L1 流式层不直接创建个人联系人，将结构化人员卡片里抽到的有效电话与号码型 IM 暂存加密表 UNVERIFIED，
  // 待 L2 人员发现跑通后由 promotePublishedNumbersForContact 自动晋升并继承 first_seen_at。
  const l1FallbackCred = computeCredibilityForScope({
    scope: 'UNVERIFIED',
    attributionMethod: 'whitelist_fallback_quarantine',
  });
  for (const person of structured.people) {
    if (person.phone && (!seenPhones.has(person.phone) || person.phoneExt)) {
      pushPublishedNumber({
        channel: 'phone',
        value: person.phone,
        phoneType: person.phoneType ?? 'unknown',
        ...(person.phoneExt ? { phoneExt: person.phoneExt } : {}),
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: person.phoneLabelStatus ?? 'no_label_on_page',
        ...(person.phoneLabelStatus === 'explicit_label' && person.phoneRawLabel
          ? { rawLabel: person.phoneRawLabel }
          : {}),
        pageLocation: person.phonePageLocation ?? 'person_card',
        sourceType: pageSourceType,
        sourceUrl: person.sourcePage || pageUrl,
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: l1FallbackCred.credibilityTier,
        confidence: l1FallbackCred.confidence,
      });
    }
    for (const ap of person.additionalPhones ?? []) {
      if (!seenPhones.has(ap.value) || ap.phoneExt) {
        pushPublishedNumber({
          channel: 'phone',
          value: ap.value,
          phoneType: ap.phoneType ?? 'unknown',
          ...(ap.phoneExt ? { phoneExt: ap.phoneExt } : {}),
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: ap.labelStatus ?? 'no_label_on_page',
          ...(ap.labelStatus === 'explicit_label' && ap.rawLabel ? { rawLabel: ap.rawLabel } : {}),
          pageLocation: ap.pageLocation ?? 'person_card',
          sourceType: pageSourceType,
          sourceUrl: person.sourcePage || pageUrl,
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: l1FallbackCred.credibilityTier,
          confidence: l1FallbackCred.confidence,
        });
      }
    }
    if (person.whatsapp && isPhoneNumberBearingChannelValue('whatsapp', person.whatsapp)) {
      pushPublishedNumber({
        channel: 'whatsapp',
        value: person.whatsapp,
        attributionScope: 'UNVERIFIED',
        unassignedReason: 'whitelist_fallback',
        labelStatus: person.whatsappLabelStatus ?? 'icon_only',
        ...(person.whatsappLabelStatus === 'explicit_label' && person.whatsappRawLabel
          ? { rawLabel: person.whatsappRawLabel }
          : {}),
        pageLocation: person.whatsappPageLocation ?? 'person_card',
        sourceType: pageSourceType,
        sourceUrl: person.sourcePage || pageUrl,
        attributionMethod: 'whitelist_fallback_quarantine',
        credibilityTier: l1FallbackCred.credibilityTier,
        confidence: l1FallbackCred.confidence,
      });
    }
    for (const pt of person.additionalPoints ?? []) {
      if (isNumberChannelKind(pt.type) && isPhoneNumberBearingChannelValue(pt.type, pt.value)) {
        pushPublishedNumber({
          channel: pt.type as NumberChannelKind,
          value: pt.value,
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: pt.labelStatus ?? 'icon_only',
          ...(pt.labelStatus === 'explicit_label' && pt.rawLabel ? { rawLabel: pt.rawLabel } : {}),
          pageLocation: pt.pageLocation ?? 'person_card',
          sourceType: pageSourceType,
          sourceUrl: person.sourcePage || pageUrl,
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: l1FallbackCred.credibilityTier,
          confidence: l1FallbackCred.confidence,
        });
      }
    }
  }
  // 收集已归属/模糊人员区及由个人号码派生的个人社媒/IM URL，防止裸 href 扫回个人号
  const personalSocialUrls = new Set<string>(
    (structured.personalOrAmbiguousImValues ?? []).map((u) => u.toLowerCase()),
  );
  for (const p of structured.people) {
    if (p.linkedin) personalSocialUrls.add(p.linkedin.toLowerCase());
    if (p.xing) personalSocialUrls.add(p.xing.toLowerCase());
    for (const pt of p.additionalPoints ?? []) {
      personalSocialUrls.add(pt.value.toLowerCase());
    }
  }
  const IM_CHANNEL_SET: ReadonlySet<string> = new Set([
    'whatsapp',
    'wechat',
    'telegram',
    'line',
    'zalo',
    'viber',
    'kakao',
  ]);
  for (const contact of publicContacts) {
    if (contact.type === 'email') allEmails.push(contact.value);
    else if (contact.type === 'social') {
      const classified = classifyCompanyChannelUrl(contact.value, { countryHint: effectiveCountryHint });
      // L1 5 类白名单铁律：所有公司级 WhatsApp / 区域 IM 只从 structured 的白名单上下文进入，
      // 严禁再从正文可见文本 publicContacts 以 generic_page_text 旁路补回公司表。
      if (classified && IM_CHANNEL_SET.has(classified.channel)) {
        continue;
      }
      if (classified && classified.value.startsWith('https://')) {
        if (personalSocialUrls.has(classified.value.toLowerCase())) continue;
        allSocials.push(classified.value);
      } else if (OFFICIAL_SOCIAL_RE.test(contact.value)) {
        if (!personalSocialUrls.has(contact.value.toLowerCase())) {
          allSocials.push(contact.value);
        }
      }
    }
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

  // Only navigable links may nominate a contact page. A stylesheet in <head>,
  // data-href on a widget, or an href in a script/comment is not a page link.
  let anchors: Element[] = [];
  try {
    anchors = Array.from(parseHTML(html).document.querySelectorAll('a[href], area[href]'));
  } catch {
    // Malformed HTML cannot prove a contact route was removed.
  }
  for (const anchor of anchors) {
    if (anchor.hasAttribute('download') || anchor.closest('template, svg, noscript')) continue;
    const rawHref = anchor.getAttribute('href')?.trim();
    if (rawHref && rawHref.length > 1000) continue;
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
      const classifiedHref = classifyCompanyChannelUrl(resolved.href.replace(/[).,]+$/u, ''), {
        countryHint: effectiveCountryHint,
      });
      if (
        classifiedHref &&
        !IM_CHANNEL_SET.has(classifiedHref.channel) &&
        classifiedHref.value.startsWith('https://') &&
        !personalSocialUrls.has(classifiedHref.value.toLowerCase())
      ) {
        allSocials.push(classifiedHref.value);
      }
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
    if (/\.(?:css|m?js|cjs|map|json|xml|woff2?|ttf|eot|otf|jpe?g|png|svgz?|ico|avif|gif|webp|mp[34]|webm|mov|zip|rar|gz|pdf|docx?|xlsx?|pptx?)(?:$|\/)/iu.test(pathname)) continue;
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

  return {
    title: extractTitle(html),
    metaDescription: extractMetaDescription(html),
    roleEmails,
    otherEmails,
    phones: allPhones,
    ...(Object.keys(mergedPhoneContexts).length > 0
      ? { phoneContexts: mergedPhoneContexts }
      : {}),
    ...(Object.keys(mergedPhoneLabels).length > 0
      ? { phoneLabels: mergedPhoneLabels }
      : {}),
    ...(phoneExtract.faxes.length > 0 ? { faxes: [...phoneExtract.faxes] } : {}),
    ...(Object.keys(rejectedPhoneReasons).length > 0 ? { rejectedPhoneReasons } : {}),
    socialLinks: uniqueCapped(allSocials, 20),
    ...(whatsappNumbers.length > 0 ? { whatsappNumbers: whatsappNumbers.slice(0, 8) } : {}),
    ...(Object.keys(whatsappContexts).length > 0 ? { whatsappContexts } : {}),
    ...(imHandles.length > 0 ? { imHandles: imHandles.slice(0, 12) } : {}),
    ...(Object.keys(imHandleContexts).length > 0 ? { imHandleContexts } : {}),
    ...(publishedNumbers.length > 0
      ? { tenantOnlyPublishedNumbers: publishedNumbers }
      : {}),
    ...(structured.supplierPortalUrls[0]
      ? { supplierPortalUrl: structured.supplierPortalUrls[0] }
      : {}),
    hasInquiryForm: hasUsableInquiryForm(html),
    contactPageUrl: contactPageUrl ?? impressumUrl,
    impressumUrl,
    statutoryDisclosureUrl: impressumUrl ?? statutoryDisclosureUrl,
    careersPageUrl,
  };
}
