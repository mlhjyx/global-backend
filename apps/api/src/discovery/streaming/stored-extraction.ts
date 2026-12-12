import { storedWebsiteIdentity } from './website-registration';
import { isSafePublicHttpsUrl } from '../../channels/connector/channel-manifest-drivers';
import { normalizeCompanyDomain, OBJECTIVE_TRADE_ROLES } from '../../shared-facts/green-company-fact';
import { isBlockedNonCompanyDomain } from '../../shared-facts/entity-graph-types';
import { isContactFreeText, isSecretFreeText, isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';
import { classifyCompanyChannelUrl } from '../shared-contact-channel-extractor';

const roles: ReadonlySet<string> = new Set(OBJECTIVE_TRADE_ROLES);

/** Official pages can have numeric catalogue IDs. Preserve them only in a validated URL path. */
export function streamingWebsiteUrl(value: unknown, domain?: string | null): string | null {
  if (typeof value !== 'string' || value.length > 2048 || !isSafePublicHttpsUrl(value) ||
      /[?#\\\s\p{Cc}]/u.test(value) || !isSecretFreeText(value)) return null;
  const url = new URL(value);
  const site = normalizeCompanyDomain(url.hostname);
  if (!site || isBlockedNonCompanyDomain(site) || (domain !== undefined && site !== normalizeCompanyDomain(domain))) return null;
  if (url.href !== value && url.origin !== value) return null;
  const checkedPath = url.pathname.replace(/[0-9]{7,}/gu, 'id');
  return isStableSafeHttpsUrl(url.origin + checkedPath) ? value : null;
}

export function deliveryLabels(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.slice(0, 50).filter((item): item is string =>
    typeof item === 'string' && item.trim().length > 0 && item.length <= 100 &&
    isContactFreeText(item) && !/[<>\p{Cc}\p{Cf}]|:\/\//u.test(item));
}

/** Closed company-level schema. Raw page text, personal links and DNS payloads aren't delivery facts. */
export function sanitizeStreamingExtractionNamespace(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = value as Record<string, unknown>;
  const clean: Record<string, unknown> = {};
  const homepage = streamingWebsiteUrl(raw.homepageUrl);
  const domain = homepage ? new URL(homepage).hostname : null;
  if (homepage) {
    clean.homepageUrl = homepage;
    const identity = storedWebsiteIdentity(raw.websiteIdentity);
    if (identity) clean.websiteIdentity = identity;
  }
  for (const key of ['contactPageUrl', 'contactFormUrl', 'statutoryDisclosureUrl', 'careersPageUrl']) {
    const url = streamingWebsiteUrl(raw[key], domain);
    if (raw[key] === null || url) clean[key] = url;
  }
  for (const key of ['profileObservedAt', 'extractedAt', 'contactFormObservedAt']) {
    const timestamp = raw[key];
    if (typeof timestamp === 'string' && timestamp.length === 24 && Number.isFinite(Date.parse(timestamp)) &&
        new Date(timestamp).toISOString() === timestamp) clean[key] = timestamp;
  }
  if (raw.tradeRole === null || (typeof raw.tradeRole === 'string' && roles.has(raw.tradeRole))) clean.tradeRole = raw.tradeRole;
  const confidence = raw.tradeRoleConfidence;
  if (confidence === null || (typeof confidence === 'number' && confidence >= 0 && confidence <= 1)) clean.tradeRoleConfidence = confidence;
  for (const key of ['ownManufacturing', 'hasInquiryForm', 'contactFormNeedsReview', 'usedCrawl4aiFallback', 'usedWwwRetry']) {
    if (raw[key] === null || typeof raw[key] === 'boolean') clean[key] = raw[key];
  }
  for (const key of ['roleEmailCount', 'phoneCount', 'statutoryDirectorCount']) {
    const count = raw[key];
    if (typeof count === 'number' && Number.isSafeInteger(count) && count >= 0) clean[key] = count;
  }
  if (typeof raw.fetchMethod === 'string' && ['raw_http', 'crawl4ai', 'skipped'].includes(raw.fetchMethod)) clean.fetchMethod = raw.fetchMethod;
  for (const key of ['partnerBrands', 'mainProducts']) {
    if (Array.isArray(raw[key])) clean[key] = deliveryLabels(raw[key]);
  }
  if (Array.isArray(raw.socialLinks)) {
    const kept: string[] = [];
    const seen = new Set<string>();
    for (const link of raw.socialLinks) {
      if (typeof link !== 'string') continue;
      const classified = classifyCompanyChannelUrl(link);
      if (!classified || !classified.value.startsWith('https://')) continue;
      if (classified.channel === 'whatsapp' && !classified.value.startsWith('https://wa.me/message/')) {
        continue;
      }
      const key = classified.channel === 'youtube' ? classified.value : classified.value.toLowerCase();
      if (seen.has(key)) continue;
      seen.add(key);
      kept.push(classified.value);
      if (kept.length >= 15) break;
    }
    clean.socialLinks = kept;
  }
  return Object.keys(clean).length ? clean : undefined;
}
