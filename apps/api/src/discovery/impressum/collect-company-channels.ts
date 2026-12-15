import { extractPublicContacts } from '../../adapters/contact-extractor';
import { extractFooterContactsFromHtml } from '../../adapters/footer-contact-capture';
import { classifyContactEmail, isCompanyRoleAlias, isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import type { CompanyChannelInput, CompanyChannelSourceType } from '../company-contact-channel';
import {
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  hasStrongCorporateSwitchboardLabel,
  resolveCompanyPhoneCountryHint,
  type CompanyChannelPhoneSourceContext,
} from '../company-channel-phone-guard';
import type { PublishedNumberWriteInput } from '../company-contact-number';
import {
  canonicalizeNumberValueForKey,
  computeCredibilityForScope,
  equivalentE164PhoneValues,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapMessagingSourceContextToPageLocation,
  mapPhoneSourceContextToPageLocation,
  normalizeNumberSourceType,
  type NumberAttributionMethod,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
} from '../number-attribution';
import {
  extractCompanyChannelPhonesFromHtml,
  extractCompanyChannelPhonesFromText,
} from '../streaming/raw-html-parser';
import {
  contactImageOcrEnabled,
  type AdmittedImageOcrContact,
  type ImageOcrEvidenceMetadata,
} from '../contact-image-ocr/config';
import { extractInlineSvgContactsFromHtml } from '../contact-image-ocr/svg-text';
import {
  decodeHtmlEntities,
  decodeObfuscatedEmails,
  extractCfEmails,
  extractDeobfuscatedEmailsFromHtml,
  extractJsonLdContacts,
  normalizePhone,
  restoreCfEmailsInText,
  stripHtml,
} from './impressum-extract';
import { hasContactForm } from '../website-profile/contact-paths';
import { isCompanyWebsitePageUrl, isStrictContactPageUrl, type LegalPageKind } from './find-legal-pages';
import { extractWebsiteEmailsFromHtml } from '../providers/website-mailbox';
import {
  classifyCompanyChannelUrl,
  extractExplicitWhatsAppFromText,
  extractStructuredChannelsAndPeopleFromHtml,
  extractTextImHandles,
  extractWhatsappFromUrl,
  hasExplicitCorporateMessagingLabel,
  hasPersonContextInLines,
  parsePhoneWithMetadata,
} from '../shared-contact-channel-extractor';
import type { PageContactExtractionOutcome } from '../page-person-contact-model-extractor';
import {
  canonicalChannelDeductionKey,
  enforceWhitelistFallbackContacts,
  isWhitelistedCompanyPhoneContext,
  normDigits,
} from '../page-person-contact-verifier';
import type { CompanyContactChannelKind, ContactPhoneType } from '../contact-channel-types';

/**
 * A1（2026-11-08，2026-12-07 PR-3 更新）：把已抓取的 Impressum/联系页装配成公司级联系方式（A4 写入器的输入）。
 * 纯函数（页面内容由调用方经 ToolBroker 抓取）：
 *  - 收公司域非 personal 邮箱（`role`/`generic_sales`/`procurement`/`management`/`finance`/`support`/`other`，
 *    其中已由 `buildPublicContacts` 归属到 `canonical_contact` 的邮箱经 `excludeEmails` 去重跳过；
 *    严格尊重 `COMPANY_CHANNEL_PERSONAL_EMAIL_REFUSED`，绝不把 `email_type='personal'` 改标后塞入公司渠道层）；
 *  - 非公司域（第三方域）仍严格限制：仅当官网明确公布为本公司业务联系域且为职能邮箱时才收，绝不误挂第三方个人邮箱；
 *  - 电话经 `normalizePhone` 归一（幂等唯一键）；非 DE/AT/CH 国别只收带 `+` 的号码；
 *  - 每条渠道携带来源类型/来源页/robots 留痕；邮箱记 legitimate_interest（ePrivacy 职能邮箱）。
 */

export interface ImpressumPage {
  url: string;
  kind: LegalPageKind;
  /** URL confirmed by the HTTP response, or by the publisher's explicit footer. */
  confirmedOfficialPage?: boolean;
  businessEmailLinks?: string[];
  document?: boolean;
  /** 渲染后的原始 HTML（crawl4ai.render 可得）。缺失时仅用 text。 */
  html?: string;
  /** markdown/纯文本（crawl4ai.fetch）。 */
  text: string;
  /** 仅 `CONTACT_IMAGE_OCR_ENABLED` 开启时传入：该页经 OCR + 防误识准入的邮箱/电话。 */
  ocrContacts?: readonly AdmittedImageOcrContact[];
}

export interface CollectCompanyChannelsArgs {
  /** 公司主域，用于核对来源、公司邮箱及官网另行公布的业务联系域。 */
  domain: string;
  /** ISO 国家码；仅 DE/AT/CH 启用无 `+` 号码的国别补全。 */
  country?: string;
  companyName?: string;
  pages: ImpressumPage[];
  /** 已进入 `canonical_contact` 的公司域个人邮箱集合（小写），避免在公司渠道层重复写入。 */
  excludeEmails?: ReadonlySet<string>;
  /** 渠道总上限（默认 32，与 contact-discovery-core 的单事务防御上界一致）。 */
  cap?: number;
  /** 公司已核实（LIVE）的 `web_origins` 规范 origin 列表，用于子域官网证据归属。 */
  verifiedOrigins?: readonly string[];
  /** N2M：协调入口按页预计算结果（避免重复 DOM 解析，并直接应用方式 A 公司渠道差集或白名单回退）。 */
  precomputedPageExtractions?: ReadonlyMap<string, PageContactExtractionOutcome>;
  /** N2M：已确认归属个人名下的独占 E.164 电话，防止页脚/SVG/文本补抓误塞回公司表。 */
  excludePhoneE164s?: ReadonlySet<string>;
  /** N2M：已确认归属个人名下的渠道键（如 `whatsapp:+...`），防止页脚/文本补抓误塞回公司表。 */
  excludeChannelKeys?: ReadonlySet<string>;
}

const SOURCE_OF_KIND: Record<LegalPageKind, CompanyChannelSourceType> = {
  impressum: 'impressum',
  contact: 'contact_page',
  about: 'homepage',
};

/**
 * 页面 URL 的 DB 安全形态（与 company_contact_channel_source_url_check 同源）：https、无空白、
 * 8–2048；剥掉 userinfo。网页可控值绝不允许把整家公司的落库事务 throw 掉（fail-safe 降级）。
 */
export function safePageUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:') return undefined;
    url.username = '';
    url.password = '';
    const value = url.toString();
    if (value.length < 8 || value.length > 2048 || /\s/u.test(value)) return undefined;
    return value;
  } catch {
    return undefined;
  }
}

/** 判定为 other 但明确是职能词的短 local（<4 字母）。 */
const SHORT_FUNCTION_LOCALS = new Set(['dpo', 'it', 'pr', 'qs', 'ek', 'gf']);

export function hasBusinessEmailLabel(text: string): boolean {
  return /\b(?:contact (?:us|our (?:sales|service|customer support) team)|(?:our|general|sales) (?:enquiries|inquiries|email)|our sales email)\s*(?:at|via|by email|email)?[\s:=-]*$/iu.test(text);
}

const MAILTO_RE = /mailto:([^"'>\s]+)/giu;

function dialOf(country: string | undefined): 'DE' | 'AT' | 'CH' | undefined {
  const iso = (country ?? '').trim().toUpperCase();
  return iso === 'DE' || iso === 'AT' || iso === 'CH' ? iso : undefined;
}

function decodingPercent(raw: string): string {
  try {
    return decodeURIComponent(raw);
  } catch {
    return raw;
  }
}

/** 域名里的通用企业词（比较「同组织」时忽略）。 */
const GENERIC_DOMAIN_TOKENS = new Set([
  'www', 'group', 'gruppe', 'holding', 'gmbh', 'mbh', 'ag', 'kg', 'ohg', 'ug', 'gbr', 'co',
  'company', 'corp', 'deutschland', 'germany', 'international', 'global', 'shop', 'online',
  'service', 'services', 'mail', 'ecommerce', 'handel', 'trade',
  // 本域常见行业词：不因共享 «pumpen/technik» 把第三方当成同组织。
  'pumpen', 'pumps', 'technik', 'tech', 'industrie', 'industry', 'maschinen', 'anlagen',
  'bau', 'engineering', 'hydraulik', 'armaturen',
]);

function domainTokens(host: string): Set<string> {
  const label = host.split('.')[0] ?? '';
  return new Set(
    label.split(/[^a-z0-9]+/u).filter((token) => token.length >= 4 && !GENERIC_DOMAIN_TOKENS.has(token)),
  );
}

/**
 * 邮箱是否属于该公司：本站域（含子域）直接认可；**同组织域**（sanotact-group.de 的 Impressum
 * 发布 info@sanotact.de）按「非通用词根**完全相等**」认可——Impressum 法定的联系邮箱常落在
 * 品牌/集团旧域。前缀启发式会误收第三方（peters-webdesign.de ↔ peter.de），已移除；冒充形态
 *（peter.de.evil.com）一律拒绝。站外第三方（webagentur.de、gmail 等）仍被丢弃。
 */
function isCompanyDomain(email: string, domain: string): boolean {
  const at = email.lastIndexOf('@');
  if (at < 0) return false;
  const host = email.slice(at + 1).toLowerCase();
  if (host === domain || host.endsWith(`.${domain}`)) return true;
  // 他域把公司域当前缀/中间段（peter.de.evil.com、mueller-pumpen.de.evil.com）是冒充形态，
  // 词根相交也不收（合法的子域形态 mail.peter.de 已在上面放行）。
  if (host.startsWith(`${domain}.`) || host.includes(`.${domain}.`)) return false;
  const companyTokens = domainTokens(domain);
  if (companyTokens.size === 0) return false;
  // 只认**词根完全相等**（sanotact-group.de ↔ sanotact.de；tsurumi.de ↔ tsurumi.eu）。
  // 前缀启发式（algamdach.de ↔ algam.de、peters-webdesign.de ↔ peter.de）会误收第三方，已移除。
  return [...domainTokens(host)].some((token) => companyTokens.has(token));
}

function collectHtmlPageChannels(
  page: ImpressumPage,
  domain: string,
  companyName: string | undefined,
  countryHint: string | undefined,
  precomputed: PageContactExtractionOutcome | undefined,
  excludedPhoneDigits: ReadonlySet<string>,
  excludedChannelKeys: ReadonlySet<string>,
  personOwnedPhoneDigits: ReadonlySet<string>,
  personOwnedChannelKeys: ReadonlySet<string>,
  pushEmail: (page: ImpressumPage, raw: string, footer?: boolean) => void,
  pushPhone: (
    page: ImpressumPage,
    raw: string,
    sourceContext: CompanyChannelPhoneSourceContext,
    publishedTelLink?: boolean,
    ocrEvidence?: ImageOcrEvidenceMetadata,
    phoneType?: ContactPhoneType,
    phoneExt?: string,
    attributionMeta?: {
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
      pageLocation?: NumberPageLocation;
      attributionMethod?: NumberAttributionMethod;
      credibilityTier?: NumberCredibilityTier;
      confidence?: number;
    },
  ) => void,
  pushExtendedChannel: (
    page: ImpressumPage,
    channel: Exclude<CompanyContactChannelKind, 'email' | 'phone'>,
    value: string,
    subjectVerified: boolean,
    attributionMeta?: {
      messagingSourceContext?: string;
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
      pageLocation?: NumberPageLocation;
      attributionMethod?: NumberAttributionMethod;
      credibilityTier?: NumberCredibilityTier;
      confidence?: number;
    },
  ) => void,
  pushPublished: (item: PublishedNumberWriteInput) => void,
): void {
  if (!page.html) return;
  const html = decodeHtmlEntities(page.html);
  for (const match of html.matchAll(MAILTO_RE)) {
    const addr = decodingPercent(match[1] ?? '').split('?')[0] ?? '';
    pushEmail(page, addr);
  }
  for (const email of extractCfEmails(page.html)) {
    pushEmail(page, email);
  }
  for (const email of extractDeobfuscatedEmailsFromHtml(page.html, { cap: 60, domain })) {
    pushEmail(page, email);
  }
  // PR-3：与 website-mailbox 保持同一套 HTML 可见文本/DOM 邮箱提取面，避免超长页正文截断或非 <footer> 区域漏收同域邮箱。
  for (const email of extractWebsiteEmailsFromHtml(page.html, page.url, domain)) {
    pushEmail(page, email);
  }
  for (const block of html.matchAll(/<footer\b[^>]*>([\s\S]*?)<\/footer>/giu)) {
    const rawFooter = block[1]!;
    for (const match of rawFooter.matchAll(/(?:mailto:)?([a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,})/giu)) pushEmail(page, match[1]!, true);
    for (const email of extractCfEmails(rawFooter)) pushEmail(page, email, true);
    for (const email of extractDeobfuscatedEmailsFromHtml(rawFooter, { cap: 30, domain })) pushEmail(page, email, true);
    for (const email of decodeObfuscatedEmails(stripHtml(rawFooter))) pushEmail(page, email, true);
  }
  const jsonld = extractJsonLdContacts(html);
  for (const email of jsonld.emails) pushEmail(page, email);
  const footer = extractFooterContactsFromHtml(html, `https://${domain}/`, page.url);
  for (const email of footer.roleEmails) pushEmail(page, email);

  const pageExcludedE164s = new Set<string>();
  const addE164Aliases = (target: Set<string>, channel: string, rawVal: string): void => {
    const e164 = extractCanonicalE164FromNumberChannel(channel, rawVal, countryHint);
    if (e164) {
      for (const eq of equivalentE164PhoneValues(e164)) target.add(eq);
    } else {
      const d = normDigits(rawVal);
      if (d.length >= 8) target.add(`+${d}`);
    }
  };
  for (const d of excludedPhoneDigits) {
    if (d.length >= 8) pageExcludedE164s.add(d.startsWith('+') ? d : `+${d}`);
  }
  const pageExcludedKeys = new Set<string>(excludedChannelKeys);
  if (precomputed) {
    for (const ph of precomputed.claimedPersonalPhoneE164s) {
      addE164Aliases(pageExcludedE164s, 'phone', ph);
    }
    for (const k of precomputed.claimedPersonalChannelKeys) {
      pageExcludedKeys.add(k.toLowerCase());
    }
  }
  const isExcludedDigits = (rawVal: string, channel = 'phone'): boolean => {
    if (pageExcludedE164s.size === 0) return false;
    const e164 = extractCanonicalE164FromNumberChannel(channel, rawVal, countryHint);
    if (e164 && equivalentE164PhoneValues(e164).some((eq) => pageExcludedE164s.has(eq))) {
      return true;
    }
    const d = normDigits(rawVal);
    return d.length >= 8 && pageExcludedE164s.has(`+${d}`);
  };

  for (const waUrl of footer.whatsappUrls) {
    const wa = extractWhatsappFromUrl(waUrl, countryHint);
    if (
      wa &&
      !pageExcludedKeys.has(`whatsapp:${wa.toLowerCase()}`) &&
      !pageExcludedKeys.has(wa.toLowerCase()) &&
      !isExcludedDigits(wa)
    ) {
      pushExtendedChannel(page, 'whatsapp', wa, true, {
        messagingSourceContext: 'document_footer',
        labelStatus: 'icon_only',
        pageLocation: 'document_footer',
        attributionMethod: 'dom_explicit_label',
      });
    }
  }
  for (const portalUrl of footer.vendorPortalUrls) {
    const sp = classifyCompanyChannelUrl(portalUrl, { hint: 'supplier_portal' });
    if (sp) pushExtendedChannel(page, 'supplier_portal', sp.value, true);
  }
  if (contactImageOcrEnabled()) {
    const svgContacts = extractInlineSvgContactsFromHtml(page.html, page.url);
    for (const email of svgContacts.emails) pushEmail(page, email);
  }

  // 审查项 2/4 + N2M：电话与官网流式抓取链共用白名单上下文集合，且扣除已判归个人的独占号码。
  const extractedPhones = extractCompanyChannelPhonesFromHtml(page.html, {
    pageUrl: page.url,
    domain,
    countryHint,
    isImpressumPage: page.kind === 'impressum',
    sourcePath: 'impressum_collect_channels',
  });
  for (const phone of extractedPhones.phones) {
    const phoneCtx = extractedPhones.phoneContexts[phone] ?? 'unknown';
    if (!isWhitelistedCompanyPhoneContext(phoneCtx)) continue;
    if (isExcludedDigits(phone)) continue;
    pushPhone(page, phone, phoneCtx);
  }

  // N2M + N5：优先复用协调入口产出的公司渠道与公布号码栏（方式 A 差集或白名单回退）；无预计算时直接走白名单回退
  const fallbackResult = precomputed
    ? null
    : enforceWhitelistFallbackContacts({
        ruleResult: extractStructuredChannelsAndPeopleFromHtml({
          html: page.html,
          pageUrl: page.url,
          companyName,
          companyDomain: domain,
          countryHint,
          sourceOrigin: 'own_website',
          pageKind:
            page.kind === 'impressum'
              ? 'impressum'
              : page.kind === 'contact'
                ? 'contact_page'
                : 'homepage',
        }),
      });
  const structuredCompanyChannels = precomputed
    ? precomputed.companyChannels
    : fallbackResult!.companyChannels;
  const structuredPublishedNumbers = precomputed
    ? precomputed.publishedNumbers
    : fallbackResult!.publishedNumbers;

  for (const ch of structuredCompanyChannels) {
    if (ch.channel === 'email') {
      pushEmail(page, ch.value);
    } else if (ch.channel === 'phone') {
      if (isExcludedDigits(ch.value)) continue;
      pushPhone(
        page,
        ch.value,
        ch.phoneSourceContext ?? 'generic_page_text',
        false,
        undefined,
        ch.phoneType,
        ch.phoneExt,
        {
          labelStatus: ch.labelStatus,
          rawLabel: ch.rawLabel,
          pageLocation: ch.pageLocation,
          attributionMethod: ch.attributionMethod,
          credibilityTier: ch.credibilityTier,
          confidence: ch.confidence,
        },
      );
    } else if (ch.channel !== 'form_url') {
      // form_url 仍由下方 isStrictContactPageUrl + hasContactForm 强门控制
      const low = ch.value.toLowerCase();
      const canon = canonicalChannelDeductionKey(ch.channel, ch.value);
      if (
        pageExcludedKeys.has(`${ch.channel}:${low}`) ||
        pageExcludedKeys.has(low) ||
        pageExcludedKeys.has(canon)
      ) {
        continue;
      }
      if (
        (ch.channel === 'whatsapp' ||
          ch.channel === 'zalo' ||
          ch.channel === 'viber' ||
          ((ch.channel === 'wechat' || ch.channel === 'line') &&
            /^(?:wechat|line):\+?[0-9]{8,15}$/iu.test(ch.value)) ||
          (ch.channel === 'telegram' && /^https?:\/\/t\.me\/\+[0-9]{8,15}\/?$/iu.test(ch.value))) &&
        isExcludedDigits(ch.value)
      ) {
        continue;
      }
      pushExtendedChannel(page, ch.channel, ch.value, ch.subjectVerified, {
        messagingSourceContext: ch.messagingSourceContext,
        labelStatus: ch.labelStatus,
        rawLabel: ch.rawLabel,
        pageLocation: ch.pageLocation,
        attributionMethod: ch.attributionMethod,
        credibilityTier: ch.credibilityTier,
        confidence: ch.confidence,
      });
    }
  }

  const isPersonOwnedDigits = (rawVal: string, channel = 'phone'): boolean => {
    if (personOwnedPhoneDigits.size === 0) return false;
    const e164 = extractCanonicalE164FromNumberChannel(channel, rawVal, countryHint);
    if (e164) {
      for (const eq of equivalentE164PhoneValues(e164)) {
        if (personOwnedPhoneDigits.has(eq.replace(/\D/gu, ''))) return true;
      }
    }
    const d = normDigits(rawVal);
    return d.length >= 8 && personOwnedPhoneDigits.has(d);
  };
  const pageSourceType = normalizeNumberSourceType(SOURCE_OF_KIND[page.kind]);
  const safeUrl = safePageUrl(page.url);
  for (const pn of structuredPublishedNumbers) {
    const low = pn.value.toLowerCase();
    const canon = canonicalChannelDeductionKey(pn.channel, pn.value);
    const extKey = pn.phoneExt ?? '';
    if (pn.unassignedReason !== 'shared_mobile_across_staff') {
      if (
        personOwnedChannelKeys.has(`${pn.channel}:${low}`) ||
        personOwnedChannelKeys.has(`phone:${pn.value}|${extKey}`) ||
        personOwnedChannelKeys.has(canon) ||
        (pn.channel === 'phone' && !extKey && isPersonOwnedDigits(pn.value, 'phone')) ||
        (pn.channel !== 'phone' &&
          isPhoneNumberBearingChannelValue(pn.channel, pn.value) &&
          isPersonOwnedDigits(pn.value, pn.channel))
      ) {
        continue;
      }
    }
    const pnUrl = safePageUrl(pn.sourceUrl ?? page.url) ?? safeUrl;
    if (!pnUrl) continue;
    pushPublished({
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
      sourceUrl: pnUrl,
      attributionMethod: pn.attributionMethod,
      credibilityTier: pn.credibilityTier,
      confidence: pn.confidence,
    });
  }
}

export interface CollectCompanyChannelsAndPublishedResult {
  readonly companyChannels: CompanyChannelInput[];
  readonly publishedNumbers: PublishedNumberWriteInput[];
}

export function collectCompanyChannels(args: CollectCompanyChannelsArgs): CompanyChannelInput[] {
  return collectCompanyChannelsAndPublishedNumbers(args).companyChannels;
}

export function collectCompanyChannelsAndPublishedNumbers(
  args: CollectCompanyChannelsArgs,
): CollectCompanyChannelsAndPublishedResult {
  const cap = args.cap ?? 48;
  const domain = args.domain.toLowerCase().replace(/^www\./u, '');
  const dial = dialOf(args.country);
  const phoneCountryHint = resolveCompanyPhoneCountryHint({
    country: args.country,
    domain,
  });
  const out: CompanyChannelInput[] = [];
  const publishedNumbers: PublishedNumberWriteInput[] = [];
  const publishedIndexByKey = new Map<string, number>();
  const seen = new Set<string>(); // type:value
  const excludedEmails = args.excludeEmails;
  const excludedPhoneDigits = new Set<string>();
  for (const e164 of args.excludePhoneE164s ?? []) {
    const d = normDigits(e164);
    if (d.length >= 8) excludedPhoneDigits.add(d);
  }
  const excludedChannelKeys = new Set<string>();
  for (const k of args.excludeChannelKeys ?? []) {
    excludedChannelKeys.add(k.toLowerCase());
  }
  // 加密公布号码表只扣除「已真正确认挂给实名自然人」的号码（跨页取所有 precomputed.people），
  // 绝不拿 personalOrDroppedPhoneE164s / personalOrAmbiguousWhatsapps 误删加密隔离区的 UNVERIFIED / COMPANY_HOTLINE 号码。
  const personOwnedPhoneDigits = new Set<string>();
  const personOwnedChannelKeys = new Set<string>();
  if (args.precomputedPageExtractions && args.precomputedPageExtractions.size > 0) {
    for (const outcome of args.precomputedPageExtractions.values()) {
      for (const person of outcome.people) {
        if (person.phone) {
          personOwnedChannelKeys.add(`phone:${person.phone}|${person.phoneExt ?? ''}`);
          if (!person.phoneExt) {
            const d = normDigits(person.phone);
            if (d.length >= 8) personOwnedPhoneDigits.add(d);
          }
        }
        for (const ap of person.additionalPhones ?? []) {
          personOwnedChannelKeys.add(`phone:${ap.value}|${ap.phoneExt ?? ''}`);
          if (!ap.phoneExt) {
            const d = normDigits(ap.value);
            if (d.length >= 8) personOwnedPhoneDigits.add(d);
          }
        }
        if (person.whatsapp) {
          const low = person.whatsapp.toLowerCase();
          personOwnedChannelKeys.add(`whatsapp:${low}`);
          personOwnedChannelKeys.add(canonicalChannelDeductionKey('whatsapp', person.whatsapp));
          const d = normDigits(person.whatsapp);
          if (d.length >= 8) personOwnedPhoneDigits.add(d);
        }
        for (const pt of person.additionalPoints ?? []) {
          const low = pt.value.toLowerCase();
          personOwnedChannelKeys.add(`${pt.type}:${low}`);
          personOwnedChannelKeys.add(canonicalChannelDeductionKey(pt.type, pt.value));
          if (isPhoneNumberBearingChannelValue(pt.type, pt.value)) {
            const d = normDigits(pt.value);
            if (d.length >= 8) personOwnedPhoneDigits.add(d);
          }
        }
      }
    }
  } else {
    for (const d of excludedPhoneDigits) personOwnedPhoneDigits.add(d);
    for (const k of excludedChannelKeys) personOwnedChannelKeys.add(k);
  }

  const pushPublished = (item: PublishedNumberWriteInput): void => {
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
    } else if (
      item.attributionScope === prev.attributionScope &&
      item.confidence > prev.confidence
    ) {
      publishedNumbers[existingIdx] = { ...prev, ...item };
    }
  };

  const pushEmail = (
    page: ImpressumPage,
    raw: string,
    footer = false,
    ocrEvidence?: ImageOcrEvidenceMetadata,
  ): void => {
    const value = raw.trim().toLowerCase();
    if (!/^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u.test(value) ||
        value.length > 512 || isRecruitmentMailbox(value)) return;
    if (excludedEmails?.has(value)) return;
    const host = value.split('@')[1]!;
    const sameDomain = host === domain || host.endsWith(`.${domain}`);
    const local = value.slice(0, value.lastIndexOf('@')).split('+')[0]!;
    const locationPage = /\/(?:regional-centres|locations|branches)\/?$/iu.test(new URL(page.url).pathname);
    const officeAddress = locationPage && /^[a-z]{4,}$/u.test(local) &&
      page.text.toLowerCase().split(value).slice(0, -1).some(prefix => {
        const nearby = prefix.slice(-230);
        return nearby.split(/[^a-z]+/u).includes(local) && /\b(?:unit|road|street|park|postcode)\b/iu.test(nearby);
      });
    if (!sameDomain) {
      if (!page.confirmedOfficialPage || page.document || !isCompanyWebsitePageUrl(page.url, domain, args.verifiedOrigins) ||
          (!isBusinessRoleMailbox(value) && !officeAddress) || host.startsWith(`${domain}.`) || host.includes(`.${domain}.`)) return;
      const path = new URL(page.url).pathname;
      if (!footer && !/(?:^|[/_-])(?:contact|kontakt|terms|conditions|agb|impressum)(?:[/. _-]|$)/iu.test(path)) return;
      // Match a distinctive company-name word on both hosts. Unrelated web agencies and other footer credits stay out.
      const companyWords = args.companyName?.toLowerCase().match(/[a-z0-9]{3,}/gu) ?? [];
      const explicitBusinessContact = page.businessEmailLinks?.includes(value) ||
        page.text.toLowerCase().split(value).slice(0, -1).some(hasBusinessEmailLabel);
      if (/^(?:gmail|googlemail|outlook|hotmail|yahoo|icloud|aol)\./u.test(host)) return;
      if (!explicitBusinessContact && !isCompanyDomain(value, domain) && !companyWords.some((word) =>
        !GENERIC_DOMAIN_TOKENS.has(word) && domain.split('.')[0]!.startsWith(word) && host.split('.')[0]!.startsWith(word))) return;
    }
    const classified = classifyContactEmail(value).emailType;
    const emailType = classified === 'other' && (isBusinessRoleMailbox(value) || officeAddress) ? 'role' : classified;
    // S1：严格尊重 COMPANY_CHANNEL_PERSONAL_EMAIL_REFUSED，personal 邮箱一律只走联系人层，不改标塞进公司渠道层。
    if (emailType === 'personal') return;
    if (!sameDomain) {
      // 非公司域严格保持只收已证业务职能邮箱，绝不把第三方个人/未分类邮箱挂到公司名下。
      if (emailType === 'other') {
        if (!SHORT_FUNCTION_LOCALS.has(local)) {
          if (!/^[a-z]{4,}$/u.test(local)) return;
          const text = page.text.toLowerCase();
          const occurrences = text.split(value);
          const businessContext = occurrences.slice(0, -1).some(prefix => {
            const nearby = prefix.slice(-180);
            return /(?:contact our team|(?:general|sales|order|email|business) enquir(?:y|ies))[^@]{0,120}$/iu.test(nearby) ||
              (nearby.includes(local) && /(?:office|unit|road|street|park|postcode)/iu.test(nearby));
          });
          if (!businessContext && !isCompanyRoleAlias(local)) return;
        }
      }
    }
    const key = `email:${value}`;
    if (seen.has(key) || out.length >= cap) return;
    seen.add(key);
    const sourceUrl = safePageUrl(page.url);
    out.push({
      channel: 'email',
      value,
      emailType,
      sourceType: SOURCE_OF_KIND[page.kind],
      ...(sourceUrl ? { sourceUrl } : {}),
      robotsStatus: 'allowed',
      tosStatus: 'unknown',
      legalBasis: 'legitimate_interest',
      verificationMethod: 'import',
      ...(ocrEvidence ? { ocrEvidence, status: 'RISKY' as const, acquisitionMethod: 'image_ocr_verified' as const } : {}),
    });
  };

  const pushExtendedChannel = (
    page: ImpressumPage,
    channel: Exclude<CompanyContactChannelKind, 'email' | 'phone'>,
    value: string,
    subjectVerified: boolean,
    attributionMeta?: {
      messagingSourceContext?: string;
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
      pageLocation?: NumberPageLocation;
      attributionMethod?: NumberAttributionMethod;
      credibilityTier?: NumberCredibilityTier;
      confidence?: number;
    },
  ): void => {
    const clean = value.trim();
    if (!clean || clean.length > 512) return;
    const sourceUrl = safePageUrl(page.url);
    const sourceType = normalizeNumberSourceType(SOURCE_OF_KIND[page.kind]);
    const pageLocation =
      attributionMeta?.pageLocation ??
      mapMessagingSourceContextToPageLocation(attributionMeta?.messagingSourceContext, sourceType);
    const method: NumberAttributionMethod =
      attributionMeta?.attributionMethod ?? 'dom_explicit_label';

    // 全号码加密档：凡承载手机号/电话号码的 WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao
    // 严禁落明文 company_contact_channel，一律加密分流进 company_contact_number（COMPANY_HOTLINE）
    if (isNumberChannelKind(channel) && isPhoneNumberBearingChannelValue(channel, clean)) {
      if (!sourceUrl) return;
      const cred = computeCredibilityForScope({
        scope: 'COMPANY_HOTLINE',
        attributionMethod: method,
      });
      pushPublished({
        channel,
        value: clean,
        attributionScope: 'COMPANY_HOTLINE',
        unassignedReason:
          attributionMeta?.messagingSourceContext === 'shared_across_cards'
            ? 'shared_mobile_across_staff'
            : 'corporate_messaging_number',
        labelStatus: attributionMeta?.labelStatus ?? 'icon_only',
        ...(attributionMeta?.labelStatus === 'explicit_label' && attributionMeta.rawLabel
          ? { rawLabel: attributionMeta.rawLabel }
          : {}),
        pageLocation,
        sourceType,
        sourceUrl,
        attributionMethod: method,
        credibilityTier: attributionMeta?.credibilityTier ?? cred.credibilityTier,
        confidence: attributionMeta?.confidence ?? cred.confidence,
      });
      return;
    }

    const key = `${channel}:${channel === 'youtube' ? clean : clean.toLowerCase()}`;
    if (seen.has(key) || out.length >= cap) return;
    if (isNumberChannelKind(channel) && !sourceUrl) return;
    seen.add(key);
    const swCred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: method,
    });
    out.push({
      channel,
      value: clean,
      sourceType: SOURCE_OF_KIND[page.kind],
      subjectVerified,
      acquisitionMethod: 'page_deterministic',
      ...(sourceUrl ? { sourceUrl } : {}),
      robotsStatus: 'allowed',
      tosStatus: 'unknown',
      ...(isNumberChannelKind(channel)
        ? {
            labelStatus: attributionMeta?.labelStatus ?? 'icon_only',
            ...(attributionMeta?.labelStatus === 'explicit_label' && attributionMeta.rawLabel
              ? { rawLabel: attributionMeta.rawLabel }
              : {}),
            pageLocation,
            attributionMethod: method,
            credibilityTier: attributionMeta?.credibilityTier ?? swCred.credibilityTier,
            confidence: attributionMeta?.confidence ?? swCred.confidence,
          }
        : {}),
    });
  };

  const pushPhone = (
    page: ImpressumPage,
    raw: string,
    sourceContext: CompanyChannelPhoneSourceContext,
    publishedTelLink = false,
    ocrEvidence?: ImageOcrEvidenceMetadata,
    explicitPhoneType?: ContactPhoneType,
    explicitPhoneExt?: string,
    attributionMeta?: {
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
      pageLocation?: NumberPageLocation;
      attributionMethod?: NumberAttributionMethod;
      credibilityTier?: NumberCredibilityTier;
      confidence?: number;
    },
  ): void => {
    // A UK official site can publish its switchboard in national format. Require a
    // real tel: link and an explicit UK company, and exclude mobile/short numbers.
    const digits = raw.trim().replace(/[ ().-]/gu, '');
    const ukLandline = publishedTelLink && page.confirmedOfficialPage && /^(?:GB|UK|GBR|United Kingdom)$/iu.test(args.country ?? '') &&
      /^0[1238]\d{9}$/u.test(digits);
    const parsedMeta = parsePhoneWithMetadata(ukLandline ? '+44' + digits.slice(1) : raw, {
      countryHint: phoneCountryHint,
    });
    const value = parsedMeta?.e164 ?? normalizePhone(ukLandline ? '+44' + digits.slice(1) : raw, dial);
    // 与写入器/DB 同源：归一后只应是「+ 数字」且 ≤32 字符。
    if (!value || value.length > 32 || !/^\+?[0-9]+$/u.test(value)) return;
    const fact = classifyPhoneFactForRouting(value, { countryHint: phoneCountryHint });
    if (!fact.valid) return;
    const phoneType: ContactPhoneType =
      explicitPhoneType && explicitPhoneType !== 'unknown'
        ? explicitPhoneType
        : fact.phoneType !== 'unknown'
          ? fact.phoneType
          : (parsedMeta?.phoneType ?? 'unknown');
    const phoneExt = explicitPhoneExt ?? parsedMeta?.phoneExt;
    const sourceUrl = safePageUrl(page.url);
    const sourceType = normalizeNumberSourceType(SOURCE_OF_KIND[page.kind]);
    const pageLocation =
      attributionMeta?.pageLocation ??
      (ocrEvidence
        ? 'image_ocr'
        : mapPhoneSourceContextToPageLocation(sourceContext, sourceType));
    const method: NumberAttributionMethod =
      attributionMeta?.attributionMethod ??
      (ocrEvidence
        ? 'image_ocr_verified'
        : sourceContext === 'json_ld_org'
          ? 'json_ld_structured'
          : 'dom_explicit_label');

    // 若同号码已被更早的无分机路径写入，仅补空 phoneType / phoneExt，不丢分机也不新增重复项
    if (seen.has(`phone:${value}`)) {
      const existing = out.find((item) => item.channel === 'phone' && item.value === value);
      if (existing) {
        if (
          (!existing.phoneType || existing.phoneType === 'unknown') &&
          phoneType !== 'unknown' &&
          phoneType !== 'mobile'
        ) {
          existing.phoneType = phoneType;
        }
        if (!existing.phoneExt && phoneExt) {
          existing.phoneExt = phoneExt;
        }
      }
      return;
    }

    // 全号码加密档：手机或混编未知号段严禁落明文 company_contact_channel，分流进加密表 company_contact_number
    if (phoneType === 'mobile' || phoneType === 'unknown') {
      if (!sourceUrl) return;
      const isWhitelistedCtx = !ocrEvidence && isWhitelistedCompanyPhoneContext(sourceContext);
      const scope = isWhitelistedCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isWhitelistedCtx
        ? method
        : ocrEvidence
          ? 'image_ocr_verified'
          : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({ scope, attributionMethod: pubMethod });
      pushPublished({
        channel: 'phone',
        value: fact.e164,
        phoneType,
        ...(phoneExt ? { phoneExt } : {}),
        attributionScope: scope,
        ...(ocrEvidence ? { ocrEvidence } : {}),
        unassignedReason: isWhitelistedCtx ? 'corporate_mobile' : 'unlabelled_body_channel',
        labelStatus: attributionMeta?.labelStatus ?? 'no_label_on_page',
        ...(attributionMeta?.labelStatus === 'explicit_label' && attributionMeta.rawLabel
          ? { rawLabel: attributionMeta.rawLabel }
          : {}),
        pageLocation,
        sourceType,
        sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: attributionMeta?.credibilityTier ?? cred.credibilityTier,
        confidence: attributionMeta?.confidence ?? cred.confidence,
      });
      return;
    }

    if (out.length >= cap) return;
    const verdict = evaluateCompanyChannelPhone(value, {
      countryHint: phoneCountryHint,
      sourceContext,
      sourcePath: 'impressum_collect_channels',
    });
    if (!verdict.allowed) {
      if (!sourceUrl) return;
      const isWhitelistedCtx = !ocrEvidence && isWhitelistedCompanyPhoneContext(sourceContext);
      const scope = isWhitelistedCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isWhitelistedCtx || ocrEvidence ? method : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({ scope, attributionMethod: pubMethod });
      pushPublished({
        channel: 'phone',
        value: fact.e164,
        phoneType,
        ...(phoneExt ? { phoneExt } : {}),
        attributionScope: scope,
        ...(ocrEvidence ? { ocrEvidence } : {}),
        unassignedReason: isWhitelistedCtx ? 'corporate_mobile' : 'unverified_landline',
        labelStatus: attributionMeta?.labelStatus ?? 'no_label_on_page',
        ...(attributionMeta?.labelStatus === 'explicit_label' && attributionMeta.rawLabel
          ? { rawLabel: attributionMeta.rawLabel }
          : {}),
        pageLocation,
        sourceType,
        sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: attributionMeta?.credibilityTier ?? cred.credibilityTier,
        confidence: attributionMeta?.confidence ?? cred.confidence,
      });
      return;
    }
    const storedValue =
      verdict.e164 && verdict.e164.length <= 32 && /^\+?[0-9]+$/u.test(verdict.e164)
        ? verdict.e164
        : value;
    const key = `phone:${storedValue}`;
    if (seen.has(key)) {
      const existing = out.find((item) => item.channel === 'phone' && item.value === storedValue);
      if (existing) {
        if (!existing.phoneType || existing.phoneType === 'unknown') {
          existing.phoneType = phoneType;
        }
        if (!existing.phoneExt && phoneExt) {
          existing.phoneExt = phoneExt;
        }
      }
      return;
    }
    if (out.length >= cap || !sourceUrl) return;
    seen.add(key);
    const swCred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: method,
    });
    out.push({
      channel: 'phone',
      value: storedValue,
      phoneType,
      ...(phoneExt ? { phoneExt } : {}),
      subjectVerified: true,
      acquisitionMethod: ocrEvidence ? 'image_ocr_verified' : 'page_deterministic',
      sourceType: SOURCE_OF_KIND[page.kind],
      phoneSourceContext: sourceContext,
      sourceUrl,
      labelStatus: attributionMeta?.labelStatus ?? 'no_label_on_page',
      ...(attributionMeta?.labelStatus === 'explicit_label' && attributionMeta.rawLabel
        ? { rawLabel: attributionMeta.rawLabel }
        : {}),
      pageLocation,
      attributionMethod: method,
      credibilityTier: attributionMeta?.credibilityTier ?? swCred.credibilityTier,
      confidence: attributionMeta?.confidence ?? swCred.confidence,
      robotsStatus: 'allowed',
      tosStatus: 'unknown',
      // M10：图片 OCR 电话新建时标 RISKY（与明文 UNVERIFIED 区分，且证据记 review=PENDING/reason=IMAGE_OCR）。
      ...(ocrEvidence?.review === 'PENDING' ? { status: 'RISKY' as const } : {}),
      ...(ocrEvidence ? { ocrEvidence } : {}),
    });
  };

  for (const rawPage of args.pages) {
    if (out.length >= cap) break;
    if (!isCompanyWebsitePageUrl(rawPage.url, domain, args.verifiedOrigins) ||
        /(?:^|[/_-])(?:jobs?|careers?|recruitment|vacancies|karriere)(?:[/._-]|$)/iu.test(new URL(rawPage.url).pathname)) continue;
    const page = /email-protection#/iu.test(rawPage.text)
      ? { ...rawPage, text: restoreCfEmailsInText(rawPage.text) }
      : rawPage;
    // HTML 面：mailto / Cloudflare 混淆 / JSON-LD / Pre-Readability 页脚（markdown 里看不到的形态），电话共用统一 HTML 抽取。
    collectHtmlPageChannels(
      page,
      domain,
      args.companyName,
      phoneCountryHint,
      args.precomputedPageExtractions?.get(page.url),
      excludedPhoneDigits,
      excludedChannelKeys,
      personOwnedPhoneDigits,
      personOwnedChannelKeys,
      pushEmail,
      pushPhone,
      pushExtendedChannel,
      pushPublished,
    );
    // 文本面：确定性正则（邮箱/混淆形态）；无 HTML 仅文本页时，电话/WhatsApp/IM 同样收紧到白名单上下文。
    const textFound = extractPublicContacts([{ url: page.url, text: page.text }]);
    for (const found of textFound) {
      if (found.type === 'email') pushEmail(page, found.value);
    }
    for (const email of extractCfEmails(rawPage.text)) pushEmail(page, email);
    for (const email of decodeObfuscatedEmails(page.text)) pushEmail(page, email);
    if (!page.html && page.text) {
      const textPhones = extractCompanyChannelPhonesFromText(page.text, {
        countryHint: phoneCountryHint,
        isImpressumPage: page.kind === 'impressum',
        sourcePath: 'impressum_collect_channels_text',
      });
      for (const phone of textPhones.phones) {
        const ctx = textPhones.phoneContexts[phone] ?? 'unknown';
        if (!isWhitelistedCompanyPhoneContext(ctx)) continue;
        if (excludedPhoneDigits.has(normDigits(phone))) continue;
        pushPhone(page, phone, ctx);
      }
      const textLines = page.text
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean);
      for (let li = 0; li < textLines.length; li += 1) {
        const trimmedLine = textLines[li]!;
        // B5 + N2M：无 HTML 纯文本兜底同样只收白名单上下文（Impressum 或明确公司/部门标签）且排除人员上下文
        if (hasPersonContextInLines(textLines, li, 2)) continue;
        const hasWhitelistTextCue =
          page.kind === 'impressum' ||
          hasStrongCorporateSwitchboardLabel(trimmedLine) ||
          hasExplicitCorporateMessagingLabel(trimmedLine) ||
          /(?:pf\.kakao\.com|oa\.zalo\.me|line\s*(?:id)?\s*[:：]?\s*@)/iu.test(trimmedLine);
        if (!hasWhitelistTextCue) continue;
        for (const waHit of extractExplicitWhatsAppFromText(trimmedLine, phoneCountryHint)) {
          if (
            excludedChannelKeys.has(`whatsapp:${waHit.value.toLowerCase()}`) ||
            excludedPhoneDigits.has(normDigits(waHit.value))
          ) {
            continue;
          }
          pushExtendedChannel(page, 'whatsapp', waHit.value, true);
        }
        for (const im of extractTextImHandles(trimmedLine, { countryHint: phoneCountryHint })) {
          const canon = canonicalChannelDeductionKey(im.channel, im.value);
          if (
            excludedChannelKeys.has(`${im.channel}:${im.value.toLowerCase()}`) ||
            excludedChannelKeys.has(im.value.toLowerCase()) ||
            excludedChannelKeys.has(canon)
          ) {
            continue;
          }
          pushExtendedChannel(page, im.channel, im.value, true);
        }
      }
    }
    // S10 + N5：图片 OCR 电话遵守白名单上下文与个人扣减；非 Impressum 或手机/混编号码分流进加密表 company_contact_number（UNVERIFIED）
    const ocrPhoneContext: CompanyChannelPhoneSourceContext =
      page.kind === 'impressum' ? 'impressum' : 'generic_page_text';
    if (contactImageOcrEnabled() && page.ocrContacts?.length) {
      for (const item of page.ocrContacts) {
        if (item.kind === 'email') {
          pushEmail(page, item.value, false, item.evidence);
        } else if (item.kind === 'phone') {
          if (excludedPhoneDigits.has(normDigits(item.value))) continue;
          if (!isWhitelistedCompanyPhoneContext(ocrPhoneContext)) {
            const fact = classifyPhoneFactForRouting(item.value, { countryHint: phoneCountryHint });
            const sourceUrl = safePageUrl(page.url);
            if (fact.valid && sourceUrl) {
              const cred = computeCredibilityForScope({
                scope: 'UNVERIFIED',
                attributionMethod: 'image_ocr_verified',
              });
              pushPublished({
                channel: 'phone',
                value: fact.e164,
                phoneType: fact.phoneType,
                attributionScope: 'UNVERIFIED',
                unassignedReason: 'unlabelled_body_channel',
                labelStatus: 'no_label_on_page',
                pageLocation: 'image_ocr',
                ocrEvidence: item.evidence,
                sourceType: normalizeNumberSourceType(SOURCE_OF_KIND[page.kind]),
                sourceUrl,
                attributionMethod: 'image_ocr_verified',
                credibilityTier: cred.credibilityTier,
                confidence: cred.confidence,
              });
            }
            continue;
          }
          pushPhone(page, item.value, ocrPhoneContext, false, item.evidence);
        }
      }
    }
    // 联系表单：严格校验联系页路径 + 真实联系表单语义（hasContactForm 排除搜索/购物车/登录表单），
    // 并与 DB CHECK 同源（https、无查询串/锚点/空白、≤512）。
    if (
      page.kind === 'contact' &&
      isStrictContactPageUrl(page.url) &&
      page.html &&
      hasContactForm(page.html) &&
      out.length < cap
    ) {
      const safe = safePageUrl(page.url);
      const clean = safe ? safe.split('?')[0]!.split('#')[0]! : undefined;
      if (clean && clean.length <= 512 && !seen.has(`form_url:${clean}`)) {
        seen.add(`form_url:${clean}`);
        out.push({
          channel: 'form_url',
          value: clean,
          sourceType: 'contact_page',
          sourceUrl: clean,
          robotsStatus: 'allowed',
          tosStatus: 'unknown',
        });
      }
    }
  }
  const dedupedPublished = publishedNumbers.filter((pn) => {
    if (pn.channel === 'phone' && !pn.phoneExt && seen.has(`phone:${pn.value}`)) return false;
    return true;
  });
  return {
    companyChannels: out,
    publishedNumbers: dedupedPublished,
  };
}
