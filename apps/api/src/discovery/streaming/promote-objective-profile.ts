import { domainToASCII } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { Prisma } from '@prisma/client';
import {
  cleanBusinessProseText,
  isSafeBusinessTerm,
  isSafeBusinessText,
  isSafeEmployeeBand,
  isSafeFoundedYear,
  isSafePostalCode,
  isSafeRegistrationNumber,
  isSafeVatId,
  normalizeSingleLineText,
} from '../raw-source-field-contract';
import {
  companyAttributeSourceTier,
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
  sanitizeStoredCompanyFieldEvidence,
} from '../canonical-company-attributes';
import { normalizeCompanySocialUrl } from '../raw-source-provider-normalizer';
import { isValidEuVat } from '../website-profile/eu-vat';
import { isRegisteredAddressText } from '../website-profile/impressum';
import {
  planCompanyNormalization,
  type IndustryInference,
} from '../company-normalization';
import { isStrictRoleEmail } from '../../shared-facts/green-company-fact';
import {
  COMPANY_CHANNEL_EMAIL_SHAPE,
  COMPANY_CHANNEL_PHONE_SHAPE,
  type CompanyChannelInput,
} from '../company-contact-channel';
import {
  canonicalizeCompanyChannelPhoneE164,
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  isCorporatePhoneSourceContext,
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
  mapMessagingSourceContextToPageLocation,
  mapPhoneSourceContextToPageLocation,
  normalizeNumberSourceType,
  sanitizePlaintextCompanyLabel,
  sanitizeRawLabel,
  type NumberAttributionMethod,
} from '../number-attribution';
import { normalizeSwitchboardPhoneValue } from './raw-html-parser';
import {
  classifyCompanyChannelUrl,
  extractWhatsappFromUrl,
  isVerifiedCorporateMessagingContext,
  normalizeWhatsappDigits,
  parsePhoneWithMetadata,
} from '../shared-contact-channel-extractor';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import type { StreamingCompanyExtraction } from './raw-http-extractor';
import type { DeliveryProfile } from '../../temporal/streaming-delivery-facts';

const AUTHORITY_CONFLICT_FIELDS = [
  'vat_id',
  'registration_number',
  'address_line_1',
  'address_line_2',
  'postal_code',
  'city',
  'founded_year',
  'website_url',
  'employee_band',
  'employees',
  'size_tier',
  'industry_normalization',
  'description',
] as const;

const DE_POSTAL_CITY_RE =
  /^(.*?)(?:,\s*|\s+)(\d{5})\s+([A-ZÄÖÜ][\p{L}.\- ]{0,60})(?:,\s*[A-ZÄÖÜ][\p{L}.\- ]{0,40})?$/u;

export interface CompanyFieldEvidenceDraft {
  readonly field: string;
  readonly value: unknown;
}

export interface PromotedStreamingCompanyPatch {
  readonly attributes: Record<string, unknown>;
  readonly industry?: string;
  readonly employeeCount?: number;
  readonly country?: string;
  readonly industryNormalization?: {
    readonly isic_code: string;
    readonly isic_name: string;
    readonly nace_prefixes: readonly string[];
    readonly matched_terms: readonly string[];
    readonly sources: readonly string[];
  };
  readonly conflictEvidence: readonly CompanyFieldEvidenceDraft[];
  readonly companyChannels: readonly CompanyChannelInput[];
  /** N5 PR-A：仅限当前工作空间加密写入 `company_contact_number` 的公布号码（绝不写入 attributes）。 */
  readonly publishedNumbers: readonly PublishedNumberWriteInput[];
  readonly rejectedPhoneReasons?: CompanyChannelPhoneRejectionCounts;
  readonly promotedFields: readonly string[];
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanTermArray(values: readonly unknown[], cap: number): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const cleaned = normalizeSingleLineText(item);
    if (!cleaned || !isSafeBusinessTerm(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out.length > 0 ? out : undefined;
}

function cleanTextArray(
  values: readonly unknown[],
  maxChars: number,
  maxBytes: number,
  cap: number,
): string[] | undefined {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of values) {
    const cleaned = normalizeSingleLineText(item);
    if (!cleaned || !isSafeBusinessText(cleaned, maxChars, maxBytes)) continue;
    const key = cleaned.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(cleaned);
    if (out.length >= cap) break;
  }
  return out.length > 0 ? out : undefined;
}

function safeHttpsUrlOrNull(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return null;
    parsed.username = '';
    parsed.password = '';
    const asciiUrl = parsed.toString();
    if (asciiUrl.length < 8 || asciiUrl.length > 2048 || /\s/u.test(asciiUrl)) return null;
    return asciiUrl;
  } catch {
    return null;
  }
}

function toAsciiDomain(raw: string | null | undefined): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const cleaned = raw.trim().toLowerCase().replace(/^www\./u, '').replace(/\.+$/u, '');
  if (!cleaned) return undefined;
  const ascii = domainToASCII(cleaned);
  return ascii && ascii.length > 0 ? ascii.toLowerCase() : undefined;
}

/**
 * Normalizes a company role email to the exact ASCII/punycode shape accepted by
 * `company-contact-channel.ts` (`COMPANY_CHANNEL_EMAIL_SHAPE`) and DB CHECK.
 * Returns null if the email cannot satisfy the writer contract so channel writes never throw.
 */
export function normalizeCompanyChannelEmail(
  rawEmail: string,
  companyDomain: string | null,
): string | null {
  const trimmed = rawEmail.trim().toLowerCase();
  const atIdx = trimmed.lastIndexOf('@');
  if (atIdx <= 0 || atIdx >= trimmed.length - 1) return null;
  const local = trimmed.slice(0, atIdx);
  const rawHost = trimmed.slice(atIdx + 1).replace(/\.+$/u, '');
  if (!rawHost || rawHost.includes('_')) return null;
  const asciiHost = domainToASCII(rawHost).toLowerCase();
  if (!asciiHost) return null;
  const normalized = `${local}@${asciiHost}`;
  if (normalized.length < 5 || normalized.length > 512) return null;
  if (!COMPANY_CHANNEL_EMAIL_SHAPE.test(normalized)) return null;
  const asciiCompanyDomain = toAsciiDomain(companyDomain);
  if (!isStrictRoleEmail(normalized, asciiCompanyDomain)) return null;
  return normalized;
}

function parseGermanRegisteredAddressParts(raw: string | null | undefined): {
  addressLine1?: string;
  postalCode?: string;
  city?: string;
} {
  if (!raw || !isRegisteredAddressText(raw)) return {};
  const match = DE_POSTAL_CITY_RE.exec(raw.trim());
  if (!match) return {};
  const street = normalizeSingleLineText(match[1]?.replace(/[,\s]+$/u, ''));
  const postal = normalizeSingleLineText(match[2]);
  const city = normalizeSingleLineText(match[3]);
  return {
    ...(street && isSafeBusinessText(street, 200, 600) ? { addressLine1: street } : {}),
    ...(postal && isSafePostalCode(postal) ? { postalCode: postal } : {}),
    ...(city && isSafeBusinessText(city, 120, 360) ? { city } : {}),
  };
}

function comparableScalar(value: unknown): string {
  if (typeof value === 'string') return value.trim().toLowerCase().replace(/\s+/gu, ' ');
  return JSON.stringify(value);
}

/**
 * Compares prior vs incoming attributes across F1 authority-tracked official fields.
 * Whenever both sides carry valid but different values (regardless of which side won the
 * 4-tier merge), emits governed `field_evidence` drafts so the non-winning or superseded
 * observation stays auditable in `field_evidence`.
 */
export function collectAttributeMergeConflicts(
  priorAttributes: unknown,
  incomingAttributes: unknown,
  mergedAttributes: Record<string, unknown>,
  opts: { readonly sourceKey: string },
): CompanyFieldEvidenceDraft[] {
  const safePrior = sanitizeCanonicalCompanyAttributes(priorAttributes);
  const safeIncoming = sanitizeCanonicalCompanyAttributes(incomingAttributes);
  const incomingTier = companyAttributeSourceTier(opts.sourceKey);
  const conflictingIncomingAttrs: Record<string, unknown> = {};

  for (const field of AUTHORITY_CONFLICT_FIELDS) {
    const priorVal = safePrior[field];
    const incomingVal = safeIncoming[field];
    if (priorVal === undefined || incomingVal === undefined) continue;
    if (comparableScalar(priorVal) === comparableScalar(incomingVal)) continue;
    // Preserve the incoming observation in field_evidence when it lost to a higher/equal tier,
    // or when it replaced a lower tier (so the audit trail records the competing observation).
    const mergedVal = mergedAttributes[field];
    if (
      !isDeepStrictEqual(mergedVal, incomingVal) ||
      incomingTier > 1
    ) {
      conflictingIncomingAttrs[field] = incomingVal;
    }
  }

  if (Object.keys(conflictingIncomingAttrs).length === 0) {
    return [];
  }
  const governed = sanitizeStoredCompanyFieldEvidence('attributes', conflictingIncomingAttrs);
  return governed === undefined ? [] : [{ field: 'attributes', value: governed }];
}

function formatIndustryNormalization(inference: IndustryInference) {
  return {
    isic_code: inference.isicCode,
    isic_name: inference.isicName,
    nace_prefixes: [...inference.nacePrefixes],
    matched_terms: [...inference.matchedTerms],
    sources: [...inference.sources],
  };
}

function buildWebsiteCompanyChannelsAndPublishedNumbers(
  extraction: StreamingCompanyExtraction,
  domain: string | null,
  countryHint?: string | null,
  rejectedPhoneReasons?: CompanyChannelPhoneRejectionCounts,
  extra?: {
    objectiveProfile?: ObjectiveCompanyProfile | null;
    deliveryProfile?: DeliveryProfile | null;
    mergedAttributes?: Record<string, unknown>;
  },
): {
  companyChannels: CompanyChannelInput[];
  publishedNumbers: PublishedNumberWriteInput[];
} {
  const channels: CompanyChannelInput[] = [];
  const publishedNumbers: PublishedNumberWriteInput[] = [];
  const publishedIndexByKey = new Map<string, number>();
  const seen = new Set<string>();
  const sourceUrl = safeHttpsUrlOrNull(extraction.homepageUrl) ?? undefined;
  const contactSourceUrl =
    safeHttpsUrlOrNull(extraction.channels.contactPageUrl) ??
    safeHttpsUrlOrNull(extraction.channels.impressumUrl) ??
    sourceUrl;
  const baseSourceType = extraction.channels.impressumUrl ? 'impressum' : 'homepage';

  const pushPublishedNumber = (item: PublishedNumberWriteInput) => {
    const safeUrl = safeHttpsUrlOrNull(item.sourceUrl) ?? contactSourceUrl ?? sourceUrl;
    if (!safeUrl) return;
    const normalizedItem: PublishedNumberWriteInput = {
      ...item,
      sourceType: normalizeNumberSourceType(item.sourceType),
      sourceUrl: safeUrl,
    };
    const key =
      normalizedItem.channel === 'phone'
        ? `phone:${canonicalizeNumberValueForKey('phone', normalizedItem.value)}|${normalizedItem.phoneExt ?? ''}`
        : `${normalizedItem.channel}:${canonicalizeNumberValueForKey(normalizedItem.channel, normalizedItem.value)}`;
    const existingIdx = publishedIndexByKey.get(key);
    if (existingIdx === undefined) {
      if (publishedNumbers.length >= 64) return;
      publishedIndexByKey.set(key, publishedNumbers.length);
      publishedNumbers.push(normalizedItem);
      return;
    }
    const prev = publishedNumbers[existingIdx]!;
    if (
      normalizedItem.attributionScope === 'COMPANY_HOTLINE' &&
      prev.attributionScope !== 'COMPANY_HOTLINE'
    ) {
      publishedNumbers[existingIdx] = normalizedItem;
    } else if (
      normalizedItem.confidence > prev.confidence &&
      normalizedItem.attributionScope === prev.attributionScope
    ) {
      publishedNumbers[existingIdx] = { ...prev, ...normalizedItem };
    }
  };

  for (const rawEmail of extraction.channels.roleEmails) {
    const email = normalizeCompanyChannelEmail(rawEmail, domain);
    if (!email) continue;
    const key = `email:${email}`;
    if (seen.has(key)) continue;
    seen.add(key);
    channels.push({
      channel: 'email',
      value: email,
      emailType: 'role',
      subjectVerified: true,
      acquisitionMethod: 'page_deterministic',
      sourceType: baseSourceType,
      ...(contactSourceUrl ? { sourceUrl: contactSourceUrl } : {}),
    });
  }

  const faxDigitKeys = new Set<string>();
  for (const rawFax of extraction.channels.faxes ?? []) {
    const normalizedFax = normalizeSwitchboardPhoneValue(rawFax);
    if (!normalizedFax) continue;
    faxDigitKeys.add(normalizedFax.replace(/\D/gu, ''));
    const faxE164 = canonicalizeCompanyChannelPhoneE164(normalizedFax, countryHint);
    if (faxE164) faxDigitKeys.add(faxE164.replace(/\D/gu, ''));
  }
  const jsonLdPhoneDigitKeys = new Set<string>();
  for (const rawJsonLdPhone of extraction.jsonLd.phones ?? []) {
    const normalized = normalizeSwitchboardPhoneValue(rawJsonLdPhone);
    if (!normalized) continue;
    jsonLdPhoneDigitKeys.add(normalized.replace(/\D/gu, ''));
    const e164 = canonicalizeCompanyChannelPhoneE164(normalized, countryHint);
    if (e164) jsonLdPhoneDigitKeys.add(e164.replace(/\D/gu, ''));
  }
  const plaintextPhoneDigits = new Set<string>();
  for (const rawPhone of extraction.channels.phones) {
    const phone = normalizeSwitchboardPhoneValue(rawPhone);
    if (!phone || !COMPANY_CHANNEL_PHONE_SHAPE.test(phone)) continue;
    const rawDigitsKey = phone.replace(/\D/gu, '');
    const sourceContext: CompanyChannelPhoneSourceContext =
      extraction.channels.phoneContexts?.[rawPhone] ??
      extraction.channels.phoneContexts?.[phone] ??
      (jsonLdPhoneDigitKeys.has(rawDigitsKey) ? 'json_ld_org' : 'unknown');
    const fact = classifyPhoneFactForRouting(phone, { countryHint });
    if (!fact.valid) continue;
    const parsedMeta = parsePhoneWithMetadata(rawPhone, { countryHint });
    const effectivePhoneType =
      fact.phoneType !== 'unknown' ? fact.phoneType : (parsedMeta?.phoneType ?? 'unknown');
    const storedPhone = COMPANY_CHANNEL_PHONE_SHAPE.test(fact.e164) ? fact.e164 : phone;
    const digitsKey = storedPhone.replace(/\D/gu, '');
    if (faxDigitKeys.has(digitsKey) || faxDigitKeys.has(rawDigitsKey)) continue;
    const pageLocation = mapPhoneSourceContextToPageLocation(sourceContext, baseSourceType);
    const method: NumberAttributionMethod =
      sourceContext === 'json_ld_org' ? 'json_ld_structured' : 'dom_explicit_label';
    const rawCapturedLabel = sanitizeRawLabel(
      extraction.channels.phoneLabels?.[rawPhone] ?? extraction.channels.phoneLabels?.[storedPhone],
    );
    const phoneLabelStatus = rawCapturedLabel
      ? ('explicit_label' as const)
      : ('no_label_on_page' as const);

    // 全号码加密档：手机或混编未知号段严禁进明文公司渠道，分流进加密表 company_contact_number
    if (effectivePhoneType === 'mobile' || effectivePhoneType === 'unknown') {
      const isCorpCtx = isCorporatePhoneSourceContext(sourceContext);
      const scope = isCorpCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isCorpCtx
        ? method
        : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({
        scope,
        attributionMethod: pubMethod,
        pageLocation,
        labelStatus: phoneLabelStatus,
      });
      pushPublishedNumber({
        channel: 'phone',
        value: storedPhone,
        phoneType: effectivePhoneType,
        ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
        attributionScope: scope,
        unassignedReason: isCorpCtx ? 'corporate_mobile' : 'unlabelled_body_channel',
        labelStatus: phoneLabelStatus,
        ...(rawCapturedLabel ? { rawLabel: rawCapturedLabel } : {}),
        pageLocation,
        sourceType: baseSourceType,
        sourceUrl: contactSourceUrl ?? sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      continue;
    }

    const verdict = evaluateCompanyChannelPhone(storedPhone, {
      countryHint,
      sourceContext,
      rejectedCounts: rejectedPhoneReasons,
      sourcePath: 'promote_objective_profile',
    });
    if (!verdict.allowed) {
      const isCorpCtx = isCorporatePhoneSourceContext(sourceContext);
      const scope = isCorpCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isCorpCtx
        ? method
        : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({
        scope,
        attributionMethod: pubMethod,
        pageLocation,
        labelStatus: phoneLabelStatus,
      });
      pushPublishedNumber({
        channel: 'phone',
        value: storedPhone,
        phoneType: effectivePhoneType,
        ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
        attributionScope: scope,
        unassignedReason: isCorpCtx ? 'corporate_mobile' : 'unverified_landline',
        labelStatus: phoneLabelStatus,
        ...(rawCapturedLabel ? { rawLabel: rawCapturedLabel } : {}),
        pageLocation,
        sourceType: baseSourceType,
        sourceUrl: contactSourceUrl ?? sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      continue;
    }

    const finalPhone =
      verdict.e164 && COMPANY_CHANNEL_PHONE_SHAPE.test(verdict.e164) ? verdict.e164 : storedPhone;
    const finalDigits = finalPhone.replace(/\D/gu, '');
    const key = `phone:${finalDigits}`;
    if (seen.has(key) || !contactSourceUrl) continue;
    seen.add(key);
    plaintextPhoneDigits.add(finalDigits);
    const safePlainPhoneLabel = sanitizePlaintextCompanyLabel(rawCapturedLabel);
    const swLabelStatus = safePlainPhoneLabel
      ? ('explicit_label' as const)
      : ('no_label_on_page' as const);
    const swCred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: method,
      pageLocation,
      labelStatus: swLabelStatus,
    });
    channels.push({
      channel: 'phone',
      value: finalPhone,
      phoneType: effectivePhoneType,
      ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
      subjectVerified: true,
      acquisitionMethod: 'page_deterministic',
      sourceType: baseSourceType,
      phoneSourceContext: sourceContext,
      sourceUrl: contactSourceUrl,
      labelStatus: swLabelStatus,
      ...(safePlainPhoneLabel ? { rawLabel: safePlainPhoneLabel } : {}),
      pageLocation,
      attributionMethod: method,
      credibilityTier: swCred.credibilityTier,
      confidence: swCred.confidence,
    });
  }

  // PR-2 + 全号码加密档：非号码官方 WhatsApp 短链（wa.me/message/CODE）留明文，号码型 E.164 一律加密进 publishedNumbers
  const rawWhatsapps: string[] = [
    ...(extraction.channels.whatsappNumbers ?? []),
    ...(extra?.objectiveProfile?.publicWhatsapp ? [extra.objectiveProfile.publicWhatsapp] : []),
  ];
  for (const rawWa of rawWhatsapps) {
    const waValue =
      extractWhatsappFromUrl(rawWa, countryHint) ??
      normalizeWhatsappDigits(rawWa, countryHint);
    if (!waValue) continue;
    const waCtx = extraction.channels.whatsappContexts?.[rawWa] ?? extraction.channels.whatsappContexts?.[waValue];
    const waPageLocation = mapMessagingSourceContextToPageLocation(waCtx, baseSourceType);
    if (isPhoneNumberBearingChannelValue('whatsapp', waValue)) {
      const isVerified = isVerifiedCorporateMessagingContext(waCtx);
      const scope = isVerified ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isVerified
        ? 'dom_explicit_label'
        : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({ scope, attributionMethod: pubMethod });
      pushPublishedNumber({
        channel: 'whatsapp',
        value: waValue,
        attributionScope: scope,
        unassignedReason: isVerified ? 'corporate_messaging_number' : 'unlabelled_body_channel',
        labelStatus: 'icon_only',
        pageLocation: waPageLocation,
        sourceType: baseSourceType,
        sourceUrl: contactSourceUrl ?? sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      continue;
    }
    const key = `whatsapp:${waValue.toLowerCase()}`;
    if (seen.has(key) || !contactSourceUrl) continue;
    seen.add(key);
    const cred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: 'dom_explicit_label',
    });
    channels.push({
      channel: 'whatsapp',
      value: waValue,
      subjectVerified: true,
      acquisitionMethod: 'page_deterministic',
      sourceType: baseSourceType,
      sourceUrl: contactSourceUrl,
      labelStatus: 'icon_only',
      pageLocation: waPageLocation,
      attributionMethod: 'dom_explicit_label',
      credibilityTier: cred.credibilityTier,
      confidence: cred.confidence,
    });
  }

  const formUrl = safeHttpsUrlOrNull(extraction.channels.contactFormUrl);
  if (formUrl && !/[?#\s]/u.test(formUrl)) {
    const key = `form_url:${formUrl}`;
    if (!seen.has(key)) {
      seen.add(key);
      channels.push({
        channel: 'form_url',
        value: formUrl,
        subjectVerified: true,
        acquisitionMethod: 'page_deterministic',
        sourceType: 'contact_page',
        ...(contactSourceUrl ? { sourceUrl: contactSourceUrl } : {}),
      });
    }
  }

  // PR-2：公司级供应商门户（supplier_portal）
  const rawSupplierPortal =
    extra?.objectiveProfile?.supplierPortalUrl ??
    extra?.deliveryProfile?.supplierPortalUrl ??
    extraction.channels.supplierPortalUrl;
  if (rawSupplierPortal) {
    const sp = classifyCompanyChannelUrl(rawSupplierPortal, { hint: 'supplier_portal' });
    if (sp) {
      const key = `supplier_portal:${sp.value.toLowerCase()}`;
      if (!seen.has(key)) {
        seen.add(key);
        channels.push({
          channel: 'supplier_portal',
          value: sp.value,
          subjectVerified: true,
          acquisitionMethod: 'page_deterministic',
          sourceType: baseSourceType,
          ...(sourceUrl ? { sourceUrl } : {}),
        });
      }
    }
  }

  // PR-2（含 M3 返修 + 全号码加密档）：凡承载手机号的 IM URL 绝不落明文 company_contact_channel
  const pushSocialOrImUrl = (rawUrl: string, origin: 'own_website' | 'merged_unknown' | 'unverified') => {
    const classified = classifyCompanyChannelUrl(rawUrl, { countryHint });
    if (!classified) return;
    if (
      isNumberChannelKind(classified.channel) &&
      isPhoneNumberBearingChannelValue(classified.channel, classified.value)
    ) {
      const scope = origin === 'own_website' ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod =
        origin === 'own_website' ? 'dom_explicit_label' : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({ scope, attributionMethod: pubMethod });
      pushPublishedNumber({
        channel: classified.channel,
        value: classified.value,
        attributionScope: scope,
        unassignedReason:
          origin === 'own_website' ? 'corporate_messaging_number' : 'unlabelled_body_channel',
        labelStatus: 'icon_only',
        pageLocation: 'body_text',
        sourceType: baseSourceType,
        sourceUrl: sourceUrl ?? contactSourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      return;
    }
    const key = `${classified.channel}:${classified.channel === 'youtube' ? classified.value : classified.value.toLowerCase()}`;
    if (seen.has(key)) return;
    const effectiveUrl = sourceUrl ?? contactSourceUrl;
    if (isNumberChannelKind(classified.channel) && !effectiveUrl) return;
    seen.add(key);
    const subjectVerified =
      origin === 'own_website'
        ? true
        : origin === 'merged_unknown'
          ? !classified.ambiguousSubject
          : false;
    const imCred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: 'dom_explicit_label',
    });
    channels.push({
      channel: classified.channel,
      value: classified.value,
      subjectVerified,
      acquisitionMethod: 'page_deterministic',
      sourceType: baseSourceType,
      ...(effectiveUrl ? { sourceUrl: effectiveUrl } : {}),
      ...(isNumberChannelKind(classified.channel)
        ? {
            labelStatus: 'icon_only' as const,
            pageLocation: 'body_text' as const,
            attributionMethod: 'dom_explicit_label' as const,
            credibilityTier: imCred.credibilityTier,
            confidence: imCred.confidence,
          }
        : {}),
    });
  };

  for (const link of extraction.channels.socialLinks) {
    pushSocialOrImUrl(link, 'own_website');
  }
  for (const im of extraction.channels.imHandles ?? []) {
    const imCtx = extraction.channels.imHandleContexts?.[`${im.channel}:${im.value.toLowerCase()}`];
    const imPageLocation = mapMessagingSourceContextToPageLocation(imCtx, baseSourceType);
    if (isPhoneNumberBearingChannelValue(im.channel, im.value)) {
      const isVerified = isVerifiedCorporateMessagingContext(imCtx);
      const scope = isVerified ? 'COMPANY_HOTLINE' : 'UNVERIFIED';
      const pubMethod: NumberAttributionMethod = isVerified
        ? 'dom_explicit_label'
        : 'whitelist_fallback_quarantine';
      const cred = computeCredibilityForScope({ scope, attributionMethod: pubMethod });
      pushPublishedNumber({
        channel: im.channel,
        value: im.value,
        attributionScope: scope,
        unassignedReason: isVerified ? 'corporate_messaging_number' : 'unlabelled_body_channel',
        labelStatus: 'icon_only',
        pageLocation: imPageLocation,
        sourceType: baseSourceType,
        sourceUrl: contactSourceUrl ?? sourceUrl,
        attributionMethod: pubMethod,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
      });
      continue;
    }
    const key = `${im.channel}:${im.value.toLowerCase()}`;
    if (seen.has(key) || !contactSourceUrl) continue;
    seen.add(key);
    const cred = computeCredibilityForScope({
      scope: 'COMPANY_SWITCHBOARD',
      attributionMethod: 'dom_explicit_label',
    });
    channels.push({
      channel: im.channel,
      value: im.value,
      subjectVerified: true,
      acquisitionMethod: 'page_deterministic',
      sourceType: baseSourceType,
      sourceUrl: contactSourceUrl,
      labelStatus: 'icon_only',
      pageLocation: imPageLocation,
      attributionMethod: 'dom_explicit_label',
      credibilityTier: cred.credibilityTier,
      confidence: cred.confidence,
    });
  }
  const mergedSocialLinks = Array.isArray(extra?.mergedAttributes?.social_links)
    ? extra.mergedAttributes.social_links.filter((v): v is string => typeof v === 'string')
    : [];
  for (const link of mergedSocialLinks) {
    pushSocialOrImUrl(link, 'merged_unknown');
  }
  const mergedUnverifiedSocialLinks = Array.isArray(extra?.mergedAttributes?.unverified_social_links)
    ? extra.mergedAttributes.unverified_social_links.filter((v): v is string => typeof v === 'string')
    : [];
  for (const link of mergedUnverifiedSocialLinks) {
    pushSocialOrImUrl(link, 'unverified');
  }

  // 合入 L1 抓取阶段提取的仅同租户加密公布号码（扣除已进入明文总机的固话）
  for (const pn of extraction.tenantOnlyPublishedNumbers ?? []) {
    if (pn.channel === 'phone' && !pn.phoneExt) {
      const digits = pn.value.replace(/\D/gu, '');
      if (plaintextPhoneDigits.has(digits)) continue;
    }
    pushPublishedNumber(pn);
  }

  return {
    companyChannels: channels.slice(0, 48),
    publishedNumbers: publishedNumbers.slice(0, 64),
  };
}

/**
 * Promotes `extractCompanyWebsiteStreaming` + `extractObjectiveCompanyProfile` facts
 * out of `attributes.streaming_extraction` into F1 canonical top-level columns
 * (`industry`, `employee_count`, `country`) and main `attributes`, enforcing the
 * 4-tier source authority merge (`public_web` = tier 1) and collecting conflicts
 * for `field_evidence`.
 */
export function buildPromotedStreamingCompanyPatch(args: {
  readonly currentCompany: {
    readonly name: string;
    readonly domain: string | null;
    readonly country: string | null;
    readonly industry: string | null;
    readonly employeeCount: number | null;
    readonly attributes: unknown;
  };
  readonly extraction: StreamingCompanyExtraction;
  readonly objectiveProfile?: ObjectiveCompanyProfile | null;
  readonly deliveryProfile?: DeliveryProfile | null;
}): PromotedStreamingCompanyPatch {
  const { currentCompany, extraction, objectiveProfile, deliveryProfile } = args;
  const priorAttrs = sanitizeCanonicalCompanyAttributes(currentCompany.attributes);

  const rawProducts: unknown[] = [
    ...(objectiveProfile?.productTags ?? []),
    ...(deliveryProfile?.mainProducts ?? []),
    ...(extraction.jsonLd.products ?? []),
  ];
  const products = cleanTermArray(rawProducts, 50);

  const certifications = cleanTermArray(
    objectiveProfile?.certifications ?? deliveryProfile?.certifications ?? [],
    30,
  );
  const representedBrands = cleanTextArray(
    objectiveProfile?.partnerBrands ?? deliveryProfile?.partnerBrands ?? [],
    120,
    480,
    30,
  );
  const servedIndustries = cleanTermArray(
    [
      ...(objectiveProfile?.applicationSegments ?? deliveryProfile?.applicationSegments ?? []),
      ...(objectiveProfile?.endMarkets ?? deliveryProfile?.endMarkets ?? []),
    ],
    30,
  );

  const rawTradeRole = objectiveProfile?.tradeRole ?? deliveryProfile?.tradeRole ?? null;
  const tradeRoles =
    rawTradeRole && rawTradeRole !== 'unknown'
      ? cleanTextArray([rawTradeRole], 64, 256, 20)
      : undefined;

  const summaryCandidate =
    objectiveProfile?.summary ??
    deliveryProfile?.summary ??
    extraction.metaDescription ??
    extraction.jsonLd.descriptions[0] ??
    null;
  const description = cleanBusinessProseText(summaryCandidate, 1_500, 4_096);

  const foundedYear =
    typeof extraction.jsonLd.foundingYear === 'number' &&
    isSafeFoundedYear(extraction.jsonLd.foundingYear)
      ? extraction.jsonLd.foundingYear
      : undefined;

  const jsonLdEmployeeCount =
    typeof extraction.jsonLd.employeeCount === 'number' &&
    Number.isSafeInteger(extraction.jsonLd.employeeCount) &&
    extraction.jsonLd.employeeCount >= 1 &&
    extraction.jsonLd.employeeCount <= 10_000_000
      ? extraction.jsonLd.employeeCount
      : undefined;

  const employeeBandCandidate =
    extraction.jsonLd.employeeBand ??
    objectiveProfile?.employeeBand ??
    deliveryProfile?.employeeBand ??
    null;
  const employeeBand =
    employeeBandCandidate && isSafeEmployeeBand(employeeBandCandidate)
      ? employeeBandCandidate
      : undefined;

  const impressum = extraction.impressum ?? null;
  const vatCandidate = normalizeSingleLineText(impressum?.vatId);
  const vatId = vatCandidate && isSafeVatId(vatCandidate) ? vatCandidate : undefined;

  const regNumberCandidate = normalizeSingleLineText(
    impressum?.registerNumber ??
      extraction.websiteIdentity?.registrationNumbers[0] ??
      extraction.websiteIdentity?.sirens?.[0] ??
      extraction.websiteIdentity?.germanRegisters?.[0],
  );
  const registrationNumber =
    regNumberCandidate && isSafeRegistrationNumber(regNumberCandidate)
      ? regNumberCandidate
      : undefined;

  const impressumAddr = parseGermanRegisteredAddressParts(impressum?.registeredAddress);
  const jsonLdAddr = extraction.jsonLd.addresses?.[0];
  const addressLine1 = impressumAddr.addressLine1 ?? jsonLdAddr?.addressLine1;
  const addressLine2 = jsonLdAddr?.addressLine2;
  const postalCode = impressumAddr.postalCode ?? jsonLdAddr?.postalCode;
  const city = impressumAddr.city ?? jsonLdAddr?.city;

  const rawSocials: string[] = [
    ...extraction.channels.socialLinks,
    ...(objectiveProfile?.linkedinCompanyUrl ? [objectiveProfile.linkedinCompanyUrl] : []),
  ];
  const socialLinks: string[] = [];
  const seenSocial = new Set<string>();
  for (const link of rawSocials) {
    const normalized = normalizeCompanySocialUrl(link, true);
    if (!normalized) continue;
    const key = normalized.toLowerCase();
    if (seenSocial.has(key)) continue;
    seenSocial.add(key);
    socialLinks.push(normalized);
    if (socialLinks.length >= 10) break;
  }

  // Keep existing website_profile intact while backfilling Impressum vat_id/legal_name
  // so downstream EU VIES corroboration can automatically verify discovered VAT IDs.
  const priorWebsiteProfile = isPlainRecord(priorAttrs.website_profile)
    ? { ...priorAttrs.website_profile }
    : {};
  const nextWebsiteProfile: Record<string, unknown> = { ...priorWebsiteProfile };
  if (!nextWebsiteProfile.vat_id && vatId && isValidEuVat(vatId)) {
    nextWebsiteProfile.vat_id = vatId;
  }
  const legalNameCandidate = normalizeSingleLineText(
    impressum?.legalName ?? objectiveProfile?.legalName ?? extraction.jsonLd.organizationNames[0],
  );
  if (
    !nextWebsiteProfile.legal_name &&
    legalNameCandidate &&
    isSafeBusinessText(legalNameCandidate, 200, 600)
  ) {
    nextWebsiteProfile.legal_name = legalNameCandidate;
  }
  if (!nextWebsiteProfile.register_key && impressum?.registerKey) {
    nextWebsiteProfile.register_key = impressum.registerKey;
  }
  if (!nextWebsiteProfile.registered_address && impressum?.registeredAddress) {
    nextWebsiteProfile.registered_address = impressum.registeredAddress;
  }
  const profileSourceUrl = safeHttpsUrlOrNull(impressum?.sourceUrl ?? extraction.homepageUrl);
  if (!nextWebsiteProfile.source_url && profileSourceUrl) {
    nextWebsiteProfile.source_url = profileSourceUrl;
  }
  if (!nextWebsiteProfile.trade_role && rawTradeRole && rawTradeRole !== 'unknown') {
    nextWebsiteProfile.trade_role = rawTradeRole;
  }
  if (
    nextWebsiteProfile.own_manufacturing === undefined &&
    typeof (objectiveProfile?.ownManufacturing ?? deliveryProfile?.ownManufacturing) === 'boolean'
  ) {
    nextWebsiteProfile.own_manufacturing =
      objectiveProfile?.ownManufacturing ?? deliveryProfile?.ownManufacturing;
  }
  if (!nextWebsiteProfile.carried_brands && representedBrands?.length) {
    nextWebsiteProfile.carried_brands = representedBrands;
  }

  const displayFaxNumbers = [
    ...(extraction.channels.faxes ?? []),
    ...(extraction.jsonLd.faxes ?? []),
  ]
    .map((f) => normalizeSwitchboardPhoneValue(f))
    .filter((f): f is string => Boolean(f))
    .slice(0, 5);

  const incomingPublicWebAttrs: Record<string, unknown> = {
    ...(products ? { products } : {}),
    ...(certifications ? { certifications } : {}),
    ...(representedBrands ? { represented_brands: representedBrands } : {}),
    ...(tradeRoles ? { trade_roles: tradeRoles } : {}),
    ...(servedIndustries ? { served_industries: servedIndustries } : {}),
    ...(description ? { description, descriptions_by_source: { public_web: description } } : {}),
    ...(foundedYear !== undefined ? { founded_year: foundedYear } : {}),
    ...(employeeBand ? { employee_band: employeeBand } : {}),
    ...(jsonLdEmployeeCount !== undefined ? { employees: jsonLdEmployeeCount } : {}),
    ...(vatId ? { vat_id: vatId } : {}),
    ...(registrationNumber ? { registration_number: registrationNumber } : {}),
    ...(addressLine1 ? { address_line_1: addressLine1 } : {}),
    ...(addressLine2 ? { address_line_2: addressLine2 } : {}),
    ...(postalCode ? { postal_code: postalCode } : {}),
    ...(city ? { city } : {}),
    ...(socialLinks.length > 0 ? { social_links: socialLinks } : {}),
    ...(displayFaxNumbers.length > 0 ? { display_fax_numbers: displayFaxNumbers } : {}),
    ...(Object.keys(nextWebsiteProfile).length > 0 ? { website_profile: nextWebsiteProfile } : {}),
  };

  let mergedAttrs = mergeCanonicalCompanyAttributes(priorAttrs, incomingPublicWebAttrs, {
    sourceKey: 'public_web',
  });

  const conflictEvidence = collectAttributeMergeConflicts(
    priorAttrs,
    incomingPublicWebAttrs,
    mergedAttrs,
    { sourceKey: 'public_web' },
  );

  // Run deterministic company normalization (ISIC/NACE + deterministic country backfill).
  const normPlan = planCompanyNormalization({
    country: currentCompany.country,
    industry: currentCompany.industry,
    attributes: mergedAttrs,
  });

  const modelIndustryCandidate = normalizeSingleLineText(
    objectiveProfile?.industry ?? deliveryProfile?.industry,
  );
  const safeModelIndustry =
    modelIndustryCandidate && isSafeBusinessText(modelIndustryCandidate, 120, 480)
      ? modelIndustryCandidate
      : undefined;

  let nextIndustry: string | undefined;
  const existingIndustry = currentCompany.industry?.trim() ?? '';
  if (!existingIndustry) {
    nextIndustry = safeModelIndustry ?? normPlan.industry?.to;
  } else if (
    safeModelIndustry &&
    comparableScalar(existingIndustry) !== comparableScalar(safeModelIndustry)
  ) {
    const governedInd = sanitizeStoredCompanyFieldEvidence('industry', safeModelIndustry);
    if (governedInd !== undefined) {
      conflictEvidence.push({ field: 'industry', value: governedInd });
    }
  }

  let industryNormalization: PromotedStreamingCompanyPatch['industryNormalization'];
  if (normPlan.industry?.inference) {
    industryNormalization = formatIndustryNormalization(normPlan.industry.inference);
    mergedAttrs = mergeCanonicalCompanyAttributes(
      mergedAttrs,
      { industry_normalization: industryNormalization },
      { sourceKey: 'public_web' },
    );
  } else if (!mergedAttrs.industry_normalization) {
    // Also compute ISIC/NACE normalization metadata even when industry was already populated.
    const inferenceOnly = planCompanyNormalization({
      country: currentCompany.country,
      industry: null,
      attributes: mergedAttrs,
    });
    if (inferenceOnly.industry?.inference) {
      industryNormalization = formatIndustryNormalization(inferenceOnly.industry.inference);
      mergedAttrs = mergeCanonicalCompanyAttributes(
        mergedAttrs,
        { industry_normalization: industryNormalization },
        { sourceKey: 'public_web' },
      );
    }
  }

  let nextEmployeeCount: number | undefined;
  const websiteEmployeeAdmitted =
    jsonLdEmployeeCount !== undefined && mergedAttrs.employees === jsonLdEmployeeCount;
  if (currentCompany.employeeCount == null && websiteEmployeeAdmitted) {
    nextEmployeeCount = jsonLdEmployeeCount;
  } else if (
    jsonLdEmployeeCount !== undefined &&
    (currentCompany.employeeCount != null
      ? currentCompany.employeeCount !== jsonLdEmployeeCount
      : !websiteEmployeeAdmitted)
  ) {
    const governedEmp = sanitizeStoredCompanyFieldEvidence('employee_count', jsonLdEmployeeCount);
    if (governedEmp !== undefined) {
      conflictEvidence.push({ field: 'employee_count', value: governedEmp });
    }
  }

  const nextCountry = !currentCompany.country?.trim() ? normPlan.country?.to : undefined;

  const promotedFields: string[] = [];
  if (nextIndustry) promotedFields.push('industry');
  if (nextEmployeeCount !== undefined) promotedFields.push('employee_count');
  if (nextCountry) promotedFields.push('country');
  for (const key of [
    'products',
    'certifications',
    'represented_brands',
    'trade_roles',
    'served_industries',
    'description',
    'founded_year',
    'employee_band',
    'vat_id',
    'registration_number',
    'address_line_1',
    'postal_code',
    'city',
    'social_links',
    'industry_normalization',
  ]) {
    if (!isDeepStrictEqual(priorAttrs[key], mergedAttrs[key]) && mergedAttrs[key] !== undefined) {
      promotedFields.push(`attributes.${key}`);
    }
  }

  const phoneCountryHint = resolveCompanyPhoneCountryHint({
    country: currentCompany.country ?? nextCountry,
    fallbackCountry: extraction.jsonLd.addresses?.[0]?.country,
    domain: currentCompany.domain,
    url: extraction.homepageUrl,
  });
  const rejectedPhoneReasons: CompanyChannelPhoneRejectionCounts = {};
  const { companyChannels, publishedNumbers } = buildWebsiteCompanyChannelsAndPublishedNumbers(
    extraction,
    currentCompany.domain,
    phoneCountryHint,
    rejectedPhoneReasons,
    {
      objectiveProfile,
      deliveryProfile,
      mergedAttributes: mergedAttrs,
    },
  );

  return {
    attributes: mergedAttrs,
    ...(nextIndustry ? { industry: nextIndustry } : {}),
    ...(nextEmployeeCount !== undefined ? { employeeCount: nextEmployeeCount } : {}),
    ...(nextCountry ? { country: nextCountry } : {}),
    ...(industryNormalization ? { industryNormalization } : {}),
    conflictEvidence,
    companyChannels,
    publishedNumbers,
    ...(Object.keys(rejectedPhoneReasons).length > 0 ? { rejectedPhoneReasons } : {}),
    promotedFields,
  };
}

/**
 * Idempotently writes conflict/competing observations into `field_evidence`.
 * Guarantees `source_url` satisfies `field_evidence_source_url_check` (`https://`, <= 2048).
 */
export async function persistCompanyFieldEvidenceDrafts(
  tx: Prisma.TransactionClient,
  args: {
    readonly workspaceId: string;
    readonly companyId: string;
    readonly providerKey: string;
    readonly sourceUrl?: string | null;
    readonly fetchedAt: Date;
    readonly license?: string;
    readonly drafts: readonly CompanyFieldEvidenceDraft[];
  },
): Promise<number> {
  if (args.drafts.length === 0) return 0;
  const delegate = (tx as { fieldEvidence?: { create?: unknown; findFirst?: unknown } }).fieldEvidence;
  if (typeof delegate?.create !== 'function') return 0;
  const safeUrl = safeHttpsUrlOrNull(args.sourceUrl);
  let created = 0;

  for (const draft of args.drafts) {
    const governed = sanitizeStoredCompanyFieldEvidence(draft.field, draft.value);
    if (governed === undefined) continue;
    const jsonVal = governed as Prisma.InputJsonValue;
    const existing =
      typeof delegate.findFirst === 'function'
        ? await tx.fieldEvidence.findFirst({
            where: {
              workspaceId: args.workspaceId,
              entityType: 'company',
              entityId: args.companyId,
              field: draft.field,
              providerKey: args.providerKey,
              value: { equals: jsonVal },
            },
            select: { id: true },
          })
        : null;
    if (existing) continue;
    await tx.fieldEvidence.create({
      data: {
        workspaceId: args.workspaceId,
        entityType: 'company',
        entityId: args.companyId,
        field: draft.field,
        value: jsonVal,
        providerKey: args.providerKey,
        license: args.license ?? 'public',
        dataClass: 'green',
        allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
        ...(safeUrl ? { sourceUrl: safeUrl } : {}),
        fetchedAt: args.fetchedAt,
      },
    });
    created += 1;
  }
  return created;
}
