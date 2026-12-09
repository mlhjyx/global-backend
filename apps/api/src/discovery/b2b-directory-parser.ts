/**
 * 结构化优先的 B2B 商业名录解析器（Europages、WLW、CPHI）。
 *
 * 负责人 2026-12-07 批准点名抓取这 3 个商业名录站点。
 * 解析优先级严格遵守：
 *   1. 结构化数据（Nuxt 3 `__NUXT_DATA__` 状态、CPHI 结构化 JSON 接口、Schema.org JSON-LD）；
 *   2. DOM 语义结构回退（仅当结构化数据缺失时启用）。
 *
 * 仅依赖各站点通用模板结构，不依赖某一页的偶然内容；纯函数无网络 I/O。
 */
import { createHash } from 'node:crypto';
import {
  evaluateCompanyChannelPhone,
  resolveCompanyPhoneCountryHint,
} from './company-channel-phone-guard';
import { parseHTML } from 'linkedom';
import {
  b2bDirectorySiteForUrl,
  isRobotsExceptionEnabled,
  registeredDomainForHost,
  type B2bDirectorySite,
} from '../adapters/robots-allowlist';
import { publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { normalizeCountryValue } from './company-normalization';
import { classifyContactEmail, isBusinessRoleMailbox } from './contact-classifier';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import type { DirectoryCardChannel, DirectoryCardContact } from './directory-card-contacts';
import type {
  DirectoryCardEvidence,
  DirectoryListingEvidence,
} from './directory-card-evidence';
import {
  cleanDirectoryCardName,
  cleanDirectoryCompanyName,
  DIRECTORY_WEBSITE_NOISE_DOMAINS,
  normalizeDirectoryCardWebsiteDomain,
} from './directory-record-cleaner';
import { normalizeDomain } from './identity';
import { directProductTerms, readProductIntent } from './product-intent';
import type { CompanyDiscoveryQuery } from './provider-contract';
import { isContactFreeText, isSecretFreeText } from './raw-source-provider-normalizer';
import { validCompanyName } from './raw-source-provider-schema';
import { searchLanguageFor, searchableTerms, targetCountryCodes } from './search-localization';
import {
  classifyCompanyChannelUrl,
  parsePhoneWithMetadata,
  splitPhoneAndExtension,
} from './shared-contact-channel-extractor';

export type B2bParseSource = 'nuxt_data' | 'json_ld' | 'cphi_json' | 'dom';

export type B2bTradeRole =
  | 'manufacturer'
  | 'distributor'
  | 'wholesaler'
  | 'contract_manufacturer'
  | 'service'
  | 'importer'
  | 'exporter'
  | 'other';

export interface B2bDirectoryCompany {
  readonly source: B2bDirectorySite;
  readonly sourceDomain: string;
  readonly sourceUrl: string;
  readonly parseSource: B2bParseSource;
  readonly externalSourceId?: string;
  readonly name: string;
  readonly website?: string;
  readonly country?: string;
  readonly city?: string;
  readonly address?: DirectoryAddress;
  readonly phones: readonly string[];
  readonly roleEmails: readonly string[];
  readonly products: readonly string[];
  readonly tradeRoles: readonly B2bTradeRole[];
  readonly rawTradeRoles: readonly string[];
  readonly employeeBand?: string;
  readonly foundingYear?: number;
  readonly vatOrRegistrationId?: string;
  readonly certificates?: readonly string[];
  readonly description?: string;
  readonly detailUrl?: string;
  readonly contacts?: readonly DirectoryCardContact[];
  readonly socialLinks?: readonly string[];
}

export interface B2bDirectoryParseResult {
  readonly site: B2bDirectorySite;
  readonly pageKind: 'listing' | 'detail' | 'cphi_index' | 'cphi_detail' | 'unknown';
  readonly parseSource: B2bParseSource;
  readonly companies: readonly B2bDirectoryCompany[];
  readonly nextUrl?: string;
  readonly cphiIndexUrl?: string;
  readonly cphiSiteId?: number;
  readonly cphiEventId?: number;
  readonly totalCount?: number;
}

const MAX_NUXT_ARRAY_ELEMENTS = 250_000;
const MAX_NUXT_RESOLVE_DEPTH = 18;
const MAX_NUXT_VISITED_NODES = 250_000;
const MAX_PRODUCTS_PER_COMPANY = 40;
const MAX_CERTIFICATES_PER_COMPANY = 20;
const MAX_PHONES_PER_COMPANY = 10;
const MAX_EMAILS_PER_COMPANY = 10;
const MAX_CONTACTS_PER_COMPANY = 20;

const DIRECTORY_SELF_REG_DOMAINS = new Set([
  'europages.com', 'europages.co.uk', 'europages.de', 'europages.fr', 'europages.it', 'europages.es',
  'wlw.de', 'wlw.at', 'wlw.ch', 'wlw.com', 'visable.com', 'visable.io', 'visable.cloud',
  'cphi.com', 'cphi-online.com', 'informa.com', 'informamarkets.com',
]);

const WEBSITE_NOISE_SET = new Set(DIRECTORY_WEBSITE_NOISE_DOMAINS);
const TRACKING_PARAMS_RE =
  /^(?:utm_[a-z0-9_]+|fbclid|gclid|dclid|msclkid|yclid|mc_cid|mc_eid|ref|ref_src|referrer|source|trk|tracking|_ga|_gl)$/iu;
const EMAIL_RE = /\b([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})\b/gu;
const EXPLICIT_WEB_RE = /\b((?:https?:\/\/|www\.)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+(?::\d{2,5})?(?:\/[^\s<>)"',;]*)?)/giu;
const VAT_OR_REG_RE = /^[A-Z0-9][A-Z0-9 .\-/]{3,31}$/u;
const PHONE_CHARS_RE = /^\+?[0-9()/ -]{5,32}$/u;
const PHONE_EXT_RE = /\s*(?:(?:ext|ex|extension|durchwahl|dw|int|ramal)\.?\s*|x\s*|#\s*)\d{1,6}\s*$/iu;

const EUROPEAN_TARGET_COUNTRIES = new Set([
  'DE', 'AT', 'CH', 'FR', 'GB', 'UK', 'IT', 'ES', 'NL', 'BE', 'LU', 'PL', 'SE', 'DK',
  'FI', 'NO', 'PT', 'IE', 'CZ', 'HU', 'RO', 'GR', 'BG', 'HR', 'SK', 'SI', 'EE', 'LV', 'LT', 'TR', 'EU',
]);
const DACH_COUNTRIES = new Set(['DE', 'AT', 'CH']);

const EUROPAGES_COUNTRY_SLUG: Readonly<Record<string, string>> = Object.freeze({
  DE: 'germany',
  FR: 'france',
  GB: 'united-kingdom',
  UK: 'united-kingdom',
  IT: 'italy',
  ES: 'spain',
  NL: 'netherlands',
  BE: 'belgium',
  AT: 'austria',
  CH: 'switzerland',
  PL: 'poland',
  SE: 'sweden',
  DK: 'denmark',
  PT: 'portugal',
  CZ: 'czech-republic',
  TR: 'turkey',
});

const CPHI_PHARMA_TOPIC_RE =
  /\b(?:pharma(?:ceutical)?|biopharma|biotech|api|cdmo|cmo|cro|excipient|dosage|tablet|capsule|injectable|vial|syringe|blister|drug\s+delivery|pharmapack|cphi|gmp|aseptic|sterile|formulation|nutraceutical|medical\s+packaging)\b|医药|制药|原料药|药包|药品包装|生物制药|制剂/iu;

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 单趟线性 O(n) 剥离 HTML 注释与标签，避免不闭合 `<` 或 `<!--` 导致正则回溯卡住事件循环。
 */
function stripHtmlCommentsAndTagsLinear(raw: string): string {
  const firstLt = raw.indexOf('<');
  if (firstLt === -1) return raw;
  const lastGt = raw.lastIndexOf('>');
  if (lastGt === -1 || lastGt < firstLt) return raw;
  const lastCommentClose = raw.lastIndexOf('-->');
  const parts: string[] = [];
  let cursor = 0;
  const len = raw.length;
  while (cursor < len) {
    const lt = raw.indexOf('<', cursor);
    if (lt === -1 || lt > lastGt) {
      parts.push(raw.slice(cursor));
      break;
    }
    if (lt > cursor) parts.push(raw.slice(cursor, lt));
    if (lt + 4 <= lastCommentClose && raw.startsWith('<!--', lt)) {
      const endComment = raw.indexOf('-->', lt + 4);
      if (endComment !== -1) {
        parts.push(' ');
        cursor = endComment + 3;
        continue;
      }
    }
    const gt = raw.indexOf('>', lt + 1);
    if (gt === -1) {
      parts.push(raw.slice(lt));
      break;
    }
    if (gt === lt + 1) {
      parts.push('<>');
    } else {
      parts.push(' ');
    }
    cursor = gt + 1;
  }
  return parts.join('');
}

const BASIC_HTML_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  nbsp: ' ',
  amp: '&',
  quot: '"',
  '#39': "'",
  apos: "'",
  lt: '<',
  gt: '>',
});

// 单次扫描替换：`&amp;lt;` 只解一层得到 `&lt;`，不会被二次解成 `<`（CodeQL js/double-escaping）。
function decodeBasicHtmlEntitiesOnce(input: string): string {
  return input.replace(
    /&(nbsp|amp|quot|#39|apos|lt|gt);/giu,
    (match, name: string) => BASIC_HTML_ENTITIES[name.toLowerCase()] ?? match,
  );
}

function cleanText(raw: unknown, maxLen = 300): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = stripHtmlCommentsAndTagsLinear(raw);
  const bounded = stripped.length > maxLen * 8 ? stripped.slice(0, maxLen * 8) : stripped;
  const cleaned = decodeBasicHtmlEntitiesOnce(bounded)
    .normalize('NFKC')
    .replace(/\p{Cc}/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!cleaned) return undefined;
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trim() : cleaned;
}

function cleanName(raw: unknown): string | undefined {
  const text = cleanText(raw, 200);
  if (!text) return undefined;
  const cardName = cleanDirectoryCardName(text) ?? cleanDirectoryCompanyName(text);
  if (!cardName || !validCompanyName(cardName)) return undefined;
  return cardName;
}

function cleanWebsiteUrl(raw: unknown, sourceDomain: string): string | undefined {
  if (typeof raw !== 'string') return undefined;
  let value = raw.trim().replace(/[),.;]+$/u, '');
  if (!value || value.length > 2048) return undefined;
  if (/^(?:mailto|tel|javascript|data):/iu.test(value)) return undefined;
  if (!/^https?:\/\//iu.test(value)) {
    if (/^www\./iu.test(value) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d+)?(?:\/|$)/iu.test(value)) {
      value = `https://${value}`;
    } else {
      return undefined;
    }
  }
  const parsed = URL.parse(value);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    return undefined;
  }
  const host = parsed.hostname.toLowerCase().replace(/^www\./u, '');
  const reg = registeredDomainForHost(host);
  if (!host || !reg || DIRECTORY_SELF_REG_DOMAINS.has(reg) || WEBSITE_NOISE_SET.has(reg) || WEBSITE_NOISE_SET.has(host)) {
    return undefined;
  }
  if (host === sourceDomain || host.endsWith(`.${sourceDomain}`)) return undefined;
  for (const key of [...parsed.searchParams.keys()]) {
    if (TRACKING_PARAMS_RE.test(key)) parsed.searchParams.delete(key);
  }
  parsed.hash = '';
  if (parsed.protocol === 'http:') parsed.protocol = 'https:';
  return parsed.href.replace(/\/$/u, (match) => (parsed.pathname === '/' && !parsed.search ? '' : match));
}

function cleanPhone(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const stripped = raw
    .normalize('NFKC')
    .replace(/^tel:/iu, '')
    .replace(PHONE_EXT_RE, '')
    .replace(/\./gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!stripped || !PHONE_CHARS_RE.test(stripped)) return undefined;
  const digits = stripped.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return undefined;
  return stripped;
}

function pushUniquePhone(list: string[], seenDigits: Set<string>, raw: unknown): void {
  if (list.length >= MAX_PHONES_PER_COMPANY) return;
  const phone = cleanPhone(raw);
  if (!phone) return;
  const digits = phone.replace(/\D/gu, '');
  if (seenDigits.has(digits)) return;
  seenDigits.add(digits);
  list.push(phone);
}

function cleanEmail(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const email = raw.replace(/^mailto:/iu, '').split('?')[0]!.trim().toLowerCase();
  if (!email || email.length > 254) return undefined;
  if (!/^[a-z0-9._%+-]+@[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}$/u.test(email)) return undefined;
  const domain = email.split('@')[1]!;
  const reg = registeredDomainForHost(domain);
  if (!reg || DIRECTORY_SELF_REG_DOMAINS.has(reg)) return undefined;
  return email;
}

function pushRoleEmail(list: string[], seen: Set<string>, raw: unknown): void {
  if (list.length >= MAX_EMAILS_PER_COMPANY) return;
  const email = cleanEmail(raw);
  if (!email || seen.has(email)) return;
  if (!isBusinessRoleMailbox(email) && classifyContactEmail(email).emailType !== 'role') return;
  seen.add(email);
  list.push(email);
}

function pushProductTerm(list: string[], seen: Set<string>, raw: unknown): void {
  if (list.length >= MAX_PRODUCTS_PER_COMPANY) return;
  const text = cleanText(raw, 120);
  if (!text || text.length < 2) return;
  if (!isContactFreeText(text) || !isSecretFreeText(text)) return;
  const key = text.toLowerCase();
  if (seen.has(key)) return;
  seen.add(key);
  list.push(text);
}

function mapTradeRole(raw: string): B2bTradeRole {
  const lower = raw.trim().toLowerCase();
  if (!lower) return 'other';
  if (
    lower === 'customer_specific_manufacturing' ||
    /\b(?:cmo|cdmo|contract\s+manufactur|custom\s+manufactur|custom\s+synthesis|oem|lohnfertig)/iu.test(lower)
  ) {
    return 'contract_manufacturer';
  }
  if (
    lower === 'wholesaler' ||
    /\b(?:wholesal|gro[ßs]h[äa]ndl|grossiste|mayorista|grossista)/iu.test(lower)
  ) {
    return 'wholesaler';
  }
  if (
    lower === 'distribution' ||
    /\b(?:distribut|dealer|stockist|reseller|h[äa]ndler|vertrieb|trading|supply\s+chain)/iu.test(lower)
  ) {
    return 'distributor';
  }
  if (
    lower === 'production' ||
    /\b(?:manufactur|producer|hersteller|fabricant|produttore|fabricante|biopharmaceutical\s+company|api\s+producer|packaging\s+supplier)/iu.test(lower)
  ) {
    return 'manufacturer';
  }
  if (/\b(?:importer|importeur)\b/iu.test(lower)) return 'importer';
  if (/\b(?:exporter|exporteur)\b/iu.test(lower)) return 'exporter';
  if (
    lower === 'service' ||
    /\b(?:service|cro|contract\s+research|analytical|laboratory|consultan|dienstleist|engineering|logistics)/iu.test(lower)
  ) {
    return 'service';
  }
  return 'other';
}

function normalizeTradeRoles(rawValues: readonly string[]): {
  tradeRoles: B2bTradeRole[];
  rawTradeRoles: string[];
} {
  const rawTradeRoles: string[] = [];
  const rawSeen = new Set<string>();
  const tradeRoles: B2bTradeRole[] = [];
  const roleSeen = new Set<B2bTradeRole>();
  for (const item of rawValues) {
    const cleaned = cleanText(item, 80);
    if (!cleaned) continue;
    const key = cleaned.toLowerCase();
    if (!rawSeen.has(key)) {
      rawSeen.add(key);
      rawTradeRoles.push(cleaned);
    }
    const mapped = mapTradeRole(cleaned);
    if (!roleSeen.has(mapped)) {
      roleSeen.add(mapped);
      tradeRoles.push(mapped);
    }
  }
  return { tradeRoles, rawTradeRoles };
}

function cleanEmployeeBand(raw: unknown): string | undefined {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw > 0 && raw <= 10_000_000) {
    return String(raw);
  }
  const text = cleanText(raw, 40);
  if (!text) return undefined;
  const normalized = text.replace(/\s*[-–—]\s*/gu, '-').replace(/\s+/gu, ' ').trim();
  if (!/\d/u.test(normalized)) return undefined;
  return normalized;
}

function cleanFoundingYear(raw: unknown): number | undefined {
  const currentMax = new Date().getUTCFullYear() + 1;
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 1700 && raw <= currentMax) {
    return raw;
  }
  if (typeof raw === 'string') {
    const m = /\b(1[7-9]\d{2}|20[0-3]\d)\b/u.exec(raw.trim());
    if (m) {
      const year = Number.parseInt(m[1]!, 10);
      if (year >= 1700 && year <= currentMax) return year;
    }
  }
  return undefined;
}

function cleanVatOrRegId(raw: unknown): string | undefined {
  const text = cleanText(raw, 40);
  if (!text) return undefined;
  const compact = text.toUpperCase().replace(/\s+/gu, '');
  if (compact.length < 4 || compact.length > 32) return undefined;
  if (!/\d/u.test(compact) || !VAT_OR_REG_RE.test(compact)) return undefined;
  return compact;
}

/** 补齐 CPHI/名录常见英文国家与地区名到 ISO-2 的映射（含欧盟成员、韩台港澳与中东欧）。 */
const EXTENDED_COUNTRY_NAME_ISO2: Readonly<Record<string, string>> = Object.freeze({
  'albania': 'AL',
  'algeria': 'DZ',
  'andorra': 'AD',
  'armenia': 'AM',
  'azerbaijan': 'AZ',
  'bahrain': 'BH',
  'bangladesh': 'BD',
  'belarus': 'BY',
  'bosnia and herzegovina': 'BA',
  'bosnia hercegovina': 'BA',
  'bosnia herzegovina': 'BA',
  'bulgaria': 'BG',
  'cambodia': 'KH',
  'chile': 'CL',
  'costa rica': 'CR',
  'croatia': 'HR',
  'cyprus': 'CY',
  'czechia': 'CZ',
  'czech republic': 'CZ',
  'dominican republic': 'DO',
  'ecuador': 'EC',
  'egypt': 'EG',
  'estonia': 'EE',
  'ethiopia': 'ET',
  'georgia': 'GE',
  'ghana': 'GH',
  'hong kong': 'HK',
  'hong kong sar': 'HK',
  'iceland': 'IS',
  'iran': 'IR',
  'iran islamic republic of': 'IR',
  'iraq': 'IQ',
  'israel': 'IL',
  'jordan': 'JO',
  'kazakhstan': 'KZ',
  'kenya': 'KE',
  'korea republic of': 'KR',
  'republic of korea': 'KR',
  'south korea': 'KR',
  'kosovo': 'XK',
  'kuwait': 'KW',
  'latvia': 'LV',
  'lebanon': 'LB',
  'liechtenstein': 'LI',
  'lithuania': 'LT',
  'luxembourg': 'LU',
  'macao': 'MO',
  'macau': 'MO',
  'malta': 'MT',
  'moldova': 'MD',
  'moldova republic of': 'MD',
  'monaco': 'MC',
  'montenegro': 'ME',
  'morocco': 'MA',
  'myanmar': 'MM',
  'nepal': 'NP',
  'new zealand': 'NZ',
  'nigeria': 'NG',
  'north macedonia': 'MK',
  'macedonia': 'MK',
  'oman': 'OM',
  'pakistan': 'PK',
  'panama': 'PA',
  'peru': 'PE',
  'qatar': 'QA',
  'russia': 'RU',
  'russian federation': 'RU',
  'san marino': 'SM',
  'serbia': 'RS',
  'slovakia': 'SK',
  'slovak republic': 'SK',
  'slovenia': 'SI',
  'south africa': 'ZA',
  'sri lanka': 'LK',
  'taiwan': 'TW',
  'taiwan province of china': 'TW',
  'tanzania': 'TZ',
  'tanzania united republic of': 'TZ',
  'tunisia': 'TN',
  'turkey': 'TR',
  'turkiye': 'TR',
  'ukraine': 'UA',
  'uruguay': 'UY',
  'uzbekistan': 'UZ',
  'venezuela': 'VE',
  'viet nam': 'VN',
});

function normalizeIso2Country(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const mapped = normalizeCountryValue(trimmed);
  if (mapped) return mapped;
  const upper = trimmed.toUpperCase();
  if (upper === 'UK') return 'GB';
  if (/^[A-Z]{2}$/u.test(upper) && upper !== 'XX' && upper !== 'ZZ') return upper;
  const asciiKey = trimmed
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z]+/gu, ' ')
    .trim();
  if (asciiKey && EXTENDED_COUNTRY_NAME_ISO2[asciiKey]) {
    return EXTENDED_COUNTRY_NAME_ISO2[asciiKey];
  }
  return undefined;
}

function buildValidatedAddress(parts: {
  street?: string;
  postalCode?: string;
  city?: string;
  region?: string;
  country?: string;
  rawFallback?: string;
}): DirectoryAddress | undefined {
  const street = cleanText(parts.street, 280);
  const rawPostal = cleanText(parts.postalCode, 16);
  const postalCode = rawPostal && /^[A-Za-z0-9][A-Za-z0-9 -]{0,15}$/u.test(rawPostal) ? rawPostal : undefined;
  const city = cleanText(parts.city, 140);
  const region = cleanText(parts.region, 140);
  const fallback = cleanText(parts.rawFallback, 900);
  if (!street && !postalCode && !city && !region && !fallback) return undefined;
  const country = normalizeIso2Country(parts.country);
  const line2 = [postalCode, city].filter(Boolean).join(' ');
  const rawParts = [street, line2, region, country].filter(Boolean);
  const raw = rawParts.length > 0 ? rawParts.join(', ') : fallback;
  if (!raw) return undefined;
  const candidate: DirectoryAddress = {
    raw,
    ...(street ? { street } : {}),
    ...(postalCode ? { postalCode } : {}),
    ...(city ? { city } : {}),
    ...(region ? { region } : {}),
    ...(country ? { country } : {}),
  };
  return readDirectoryAddress(candidate);
}

/**
 * 解码 Nuxt 3 `__NUXT_DATA__` 扁平引用数组（纯 JSON，无 eval，带深度与节点数上限）。
 */
export function decodeNuxt3DataPayload(rawJson: string): unknown {
  let arr: unknown;
  try {
    arr = JSON.parse(rawJson);
  } catch {
    return null;
  }
  if (!Array.isArray(arr) || arr.length === 0 || arr.length > MAX_NUXT_ARRAY_ELEMENTS) {
    return null;
  }
  const memo = new Map<number, unknown>();
  const active = new Set<number>();
  let visited = 0;

  const resolveIndex = (index: number, depth: number): unknown => {
    if (depth > MAX_NUXT_RESOLVE_DEPTH || visited >= MAX_NUXT_VISITED_NODES) return undefined;
    if (!Number.isSafeInteger(index) || index < 0 || index >= arr.length) return undefined;
    if (memo.has(index)) return memo.get(index);
    if (active.has(index)) return undefined;
    visited += 1;
    const raw = arr[index];
    if (raw === null || typeof raw === 'string' || typeof raw === 'number' || typeof raw === 'boolean') {
      memo.set(index, raw);
      return raw;
    }
    active.add(index);
    try {
      if (Array.isArray(raw)) {
        if (
          raw.length === 2 &&
          typeof raw[0] === 'string' &&
          (raw[0] === 'Reactive' || raw[0] === 'ShallowReactive' || raw[0] === 'Ref' || raw[0] === 'ShallowRef') &&
          typeof raw[1] === 'number'
        ) {
          const unwrapped = resolveIndex(raw[1], depth + 1);
          memo.set(index, unwrapped);
          return unwrapped;
        }
        if (raw.length >= 1 && raw[0] === 'Set') {
          const items = raw.slice(1).map((item) => (typeof item === 'number' ? resolveIndex(item, depth + 1) : item));
          memo.set(index, items);
          return items;
        }
        if (raw.length === 2 && raw[0] === 'Date' && typeof raw[1] === 'string') {
          memo.set(index, raw[1]);
          return raw[1];
        }
        if (raw.length >= 1 && (raw[0] === 'EmptyRef' || raw[0] === 'EmptyShallowRef')) {
          memo.set(index, undefined);
          return undefined;
        }
        const out = raw.map((item) => (typeof item === 'number' ? resolveIndex(item, depth + 1) : item));
        memo.set(index, out);
        return out;
      }
      if (isRecord(raw)) {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(raw)) {
          if (typeof v === 'number') {
            out[k] = v < 0 ? undefined : resolveIndex(v, depth + 1);
          } else {
            out[k] = v;
          }
        }
        memo.set(index, out);
        return out;
      }
      return raw;
    } finally {
      active.delete(index);
    }
  };

  return resolveIndex(0, 0);
}

function collectJsonLdNodes(document: Document): Record<string, unknown>[] {
  const nodes: Record<string, unknown>[] = [];
  const push = (value: unknown, depth = 0): void => {
    if (depth > 8 || nodes.length >= 500) return;
    if (Array.isArray(value)) {
      for (const item of value) push(item, depth + 1);
      return;
    }
    if (!isRecord(value)) return;
    if (Array.isArray(value['@graph'])) {
      for (const item of value['@graph']) push(item, depth + 1);
    }
    nodes.push(value);
  };
  for (const script of document.querySelectorAll('script[type="application/ld+json"]')) {
    const raw = script.textContent?.trim();
    if (!raw || raw.length > 2_000_000) continue;
    try {
      push(JSON.parse(raw));
    } catch {
      // Ignore malformed JSON-LD blocks
    }
  }
  return nodes;
}

function jsonLdTypes(node: Record<string, unknown>): string[] {
  const raw = node['@type'];
  if (typeof raw === 'string') return [raw];
  if (Array.isArray(raw)) return raw.filter((x): x is string => typeof x === 'string');
  return [];
}

function extractJsonLdProductNames(nodes: readonly Record<string, unknown>[]): string[] {
  const products: string[] = [];
  const seen = new Set<string>();
  for (const node of nodes) {
    if (jsonLdTypes(node).some((t) => t === 'Product' || t === 'Service')) {
      pushProductTerm(products, seen, node.name);
    }
  }
  return products;
}

function extractJsonLdDetailUrlByName(nodes: readonly Record<string, unknown>[], origin: string): Map<string, string> {
  const byName = new Map<string, string>();
  for (const node of nodes) {
    if (!jsonLdTypes(node).includes('ItemList')) continue;
    const elements = node.itemListElement;
    if (!Array.isArray(elements)) continue;
    for (const el of elements) {
      if (!isRecord(el)) continue;
      const item = isRecord(el.item) ? el.item : el;
      const name = cleanName(item.name);
      const rawUrl = typeof item.url === 'string' ? item.url : undefined;
      if (!name || !rawUrl) continue;
      const parsed = URL.parse(rawUrl, origin);
      if (parsed && parsed.origin === origin) {
        parsed.hash = '';
        byName.set(name.toLowerCase(), parsed.href);
      }
    }
  }
  return byName;
}

function localeFromVisablePath(pageUrl: string, site: 'europages' | 'wlw'): string {
  const parsed = URL.parse(pageUrl);
  const seg = parsed?.pathname.split('/').filter(Boolean)[0]?.toLowerCase();
  if (seg && /^[a-z]{2}$/u.test(seg)) return seg;
  return site === 'wlw' ? 'de' : 'en';
}

function buildVisableDetailUrl(
  site: 'europages' | 'wlw',
  pageUrl: string,
  item: Record<string, unknown>,
  jsonLdUrl?: string,
): string | undefined {
  const origin = URL.parse(pageUrl)?.origin;
  if (!origin) return undefined;
  if (jsonLdUrl) {
    const parsed = URL.parse(jsonLdUrl, origin);
    if (parsed && parsed.origin === origin && !parsed.search) return parsed.href;
  }
  const slug = cleanText(item.slug, 200);
  const epSlug = cleanText(item.epSlug, 200);
  const epId = cleanText(item.epId, 100);
  const locale = localeFromVisablePath(pageUrl, site);
  if (site === 'europages') {
    if (epSlug && epId && !/[/\\?#\s]/u.test(epSlug) && !/[/\\?#\s]/u.test(epId)) {
      return `${origin}/${epSlug}/${epId}.html`;
    }
    if (slug && !/[/\\?#\s]/u.test(slug)) {
      return `${origin}/${locale}/company/${slug}`;
    }
  } else {
    if (slug && !/[/\\?#\s]/u.test(slug)) {
      return `${origin}/${locale}/firma/${slug}`;
    }
  }
  return undefined;
}

function findVisableListingState(root: unknown): Record<string, unknown> | null {
  if (!isRecord(root)) return null;
  const containers = [root.state, root.data].filter(isRecord);
  for (const container of containers) {
    for (const value of Object.values(container)) {
      if (!isRecord(value) || !Array.isArray(value.companies) || value.companies.length === 0) continue;
      const first = value.companies[0];
      if (
        isRecord(first) &&
        typeof first.name === 'string' &&
        ('supplierTypes' in first || 'countryCode' in first || 'homepage' in first || 'slug' in first || 'companyId' in first)
      ) {
        return value;
      }
    }
  }
  return null;
}

function findVisableDetailCompany(root: unknown): Record<string, unknown> | null {
  if (!isRecord(root)) return null;
  const containers = [root.data, root.state].filter(isRecord);
  for (const container of containers) {
    for (const value of Object.values(container)) {
      if (!isRecord(value)) continue;
      const candidate = isRecord(value.company) ? value.company : value;
      if (
        typeof candidate.name === 'string' &&
        ('vatId' in candidate || 'supplierTypes' in candidate || 'foundingYear' in candidate || 'address' in candidate) &&
        ('companyId' in candidate || 'slug' in candidate || 'homepage' in candidate)
      ) {
        return candidate;
      }
    }
  }
  return null;
}

function extractVisableProducts(
  item: Record<string, unknown>,
  extraProducts: readonly string[] = [],
): string[] {
  const products: string[] = [];
  const seen = new Set<string>();
  const pushArray = (arr: unknown): void => {
    if (!Array.isArray(arr)) return;
    for (const entry of arr) {
      if (typeof entry === 'string') {
        pushProductTerm(products, seen, entry);
      } else if (isRecord(entry)) {
        pushProductTerm(products, seen, entry.name ?? entry.title ?? entry.label);
        if (Array.isArray(entry.keywords)) pushArray(entry.keywords);
      }
    }
  };
  pushArray(item.portfolioProducts);
  pushArray(item.keywords);
  pushArray(item.seoKeywords);
  if (isRecord(item.mainBusinessArea)) {
    pushProductTerm(products, seen, item.mainBusinessArea.title ?? item.mainBusinessArea.name);
  }
  if (typeof item.matchingTopRankingKeyword === 'string') {
    pushProductTerm(products, seen, item.matchingTopRankingKeyword);
  }
  for (const p of extraProducts) pushProductTerm(products, seen, p);
  return products;
}

function extractVisableContacts(
  rawContacts: unknown,
  roleEmails: string[],
  seenEmails: Set<string>,
): DirectoryCardContact[] {
  if (!Array.isArray(rawContacts)) return [];
  const contacts: DirectoryCardContact[] = [];
  const seen = new Set<string>();
  for (const entry of rawContacts) {
    if (contacts.length >= MAX_CONTACTS_PER_COMPANY) break;
    if (!isRecord(entry)) continue;
    const first = cleanText(entry.firstName, 80);
    const last = cleanText(entry.lastName, 80);
    const fullName = cleanText([first, last].filter(Boolean).join(' '), 120);
    const email = cleanEmail(entry.email);
    if (email && isBusinessRoleMailbox(email)) {
      pushRoleEmail(roleEmails, seenEmails, email);
    }
    if (!fullName || fullName.length < 2) continue;
    const title = cleanText(entry.executiveTypeText ?? entry.title ?? entry.executiveType, 120);
    const rawContactPhone =
      typeof entry.phoneNumber === 'string'
        ? entry.phoneNumber
        : typeof entry.phone === 'string'
          ? entry.phone
          : undefined;
    const parsedContactPhone = rawContactPhone
      ? parsePhoneWithMetadata(rawContactPhone, { stripSwitchboardExt: true })
      : null;
    const phone = parsedContactPhone?.e164 ?? cleanPhone(rawContactPhone);
    const personalEmail = email && !isBusinessRoleMailbox(email) ? email : undefined;
    const key = `${fullName.toLowerCase()}|${(title ?? '').toLowerCase()}`;
    if (seen.has(key)) continue;
    seen.add(key);
    contacts.push({
      fullName,
      ...(title ? { title } : {}),
      ...(personalEmail ? { email: personalEmail } : {}),
      ...(phone ? { phone } : {}),
      ...(phone && parsedContactPhone ? { phoneType: parsedContactPhone.phoneType } : {}),
      ...(phone && parsedContactPhone?.phoneExt ? { phoneExt: parsedContactPhone.phoneExt } : {}),
    });
  }
  return contacts;
}

function collectB2bSocialLinks(
  candidates: readonly unknown[],
  countryHint?: string,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (raw: unknown) => {
    if (out.length >= 12 || raw == null) return;
    if (typeof raw === 'string') {
      const classified = classifyCompanyChannelUrl(raw, { countryHint });
      if (!classified || !classified.value.startsWith('https://')) return;
      const key =
        classified.channel === 'youtube'
          ? `${classified.channel}:${classified.value}`
          : `${classified.channel}:${classified.value.toLowerCase()}`;
      if (seen.has(key)) return;
      seen.add(key);
      out.push(classified.value);
      return;
    }
    if (Array.isArray(raw)) {
      for (const item of raw) push(item);
      return;
    }
    if (isRecord(raw)) {
      for (const value of Object.values(raw)) {
        if (typeof value === 'string') push(value);
        else if (isRecord(value) && typeof value.url === 'string') push(value.url);
      }
    }
  };
  for (const c of candidates) push(c);
  return out;
}

function parseVisableCompanyRecord(
  item: Record<string, unknown>,
  ctx: {
    site: 'europages' | 'wlw';
    sourceDomain: string;
    pageUrl: string;
    isDetailPage: boolean;
    jsonLdUrlByName?: ReadonlyMap<string, string>;
    extraProducts?: readonly string[];
  },
): B2bDirectoryCompany | null {
  const name = cleanName(item.name);
  if (!name) return null;

  const website = cleanWebsiteUrl(item.homepage ?? item.website, ctx.sourceDomain);
  const addrObj = isRecord(item.address) ? item.address : null;
  const streetFromLines =
    addrObj && Array.isArray(addrObj.addressLines)
      ? addrObj.addressLines.map((line) => cleanText(line, 180)).filter(Boolean).join(', ')
      : undefined;
  const street = streetFromLines ?? cleanText(item.street ?? addrObj?.streetAddress, 240);
  const postalCode = cleanText(addrObj?.postalCode ?? item.zipcode ?? item.postalCode, 20);
  const city = cleanText(addrObj?.city ?? item.city, 120);
  const countryRaw = cleanText(addrObj?.countryCode ?? item.countryCode ?? item.country, 40);
  const country = normalizeIso2Country(countryRaw);
  const address = buildValidatedAddress({ street, postalCode, city, country });

  const phones: string[] = [];
  const seenPhoneDigits = new Set<string>();
  pushUniquePhone(phones, seenPhoneDigits, item.phoneNumber ?? item.phone);
  if (Array.isArray(item.phoneNumbers)) {
    for (const p of item.phoneNumbers) pushUniquePhone(phones, seenPhoneDigits, p);
  }

  const roleEmails: string[] = [];
  const seenEmails = new Set<string>();
  pushRoleEmail(roleEmails, seenEmails, item.email);
  if (Array.isArray(item.emails)) {
    for (const e of item.emails) pushRoleEmail(roleEmails, seenEmails, e);
  }

  const description = cleanText(item.description, 1200);
  if (description && roleEmails.length === 0) {
    for (const match of description.matchAll(EMAIL_RE)) {
      pushRoleEmail(roleEmails, seenEmails, match[1]);
    }
  }

  const contacts = extractVisableContacts(item.contacts, roleEmails, seenEmails);
  const products = extractVisableProducts(item, ctx.extraProducts);
  const rawSupplierTypes = Array.isArray(item.supplierTypes)
    ? item.supplierTypes.filter((x): x is string => typeof x === 'string')
    : [];
  const { tradeRoles, rawTradeRoles } = normalizeTradeRoles(rawSupplierTypes);
  const employeeBand = cleanEmployeeBand(item.employeeCount);
  const foundingYear = cleanFoundingYear(item.foundingYear);
  const vatOrRegistrationId = cleanVatOrRegId(
    item.vatId ?? item.taxId ?? item.registrationNumber ?? item.commercialRegisterNumber,
  );
  const certificates = Array.isArray(item.certificates)
    ? [...new Set(item.certificates.map((c) => cleanText(c, 80)).filter((x): x is string => Boolean(x)))].slice(
        0,
        MAX_CERTIFICATES_PER_COMPANY,
      )
    : undefined;

  const externalSourceId =
    typeof item.companyId === 'number' || typeof item.companyId === 'string'
      ? String(item.companyId)
      : typeof item.id === 'number' || typeof item.id === 'string'
        ? String(item.id)
        : cleanText(item.epId, 80);

  const detailUrl = ctx.isDetailPage
    ? URL.parse(ctx.pageUrl)?.href
    : buildVisableDetailUrl(ctx.site, ctx.pageUrl, item, ctx.jsonLdUrlByName?.get(name.toLowerCase()));
  const socialLinks = collectB2bSocialLinks(
    [item.socialMedia, item.socialLinks, item.socialProfiles, item.links, item.linkedinUrl, item.facebookUrl, item.instagramUrl, item.youtubeUrl, item.xingUrl],
    country,
  );

  return {
    source: ctx.site,
    sourceDomain: ctx.sourceDomain,
    sourceUrl: ctx.pageUrl,
    parseSource: 'nuxt_data',
    ...(externalSourceId ? { externalSourceId } : {}),
    name,
    ...(website ? { website } : {}),
    ...(country ? { country } : {}),
    ...(city ? { city } : {}),
    ...(address ? { address } : {}),
    phones,
    roleEmails,
    products,
    tradeRoles,
    rawTradeRoles,
    ...(employeeBand ? { employeeBand } : {}),
    ...(foundingYear ? { foundingYear } : {}),
    ...(vatOrRegistrationId ? { vatOrRegistrationId } : {}),
    ...(certificates && certificates.length > 0 ? { certificates } : {}),
    ...(description ? { description } : {}),
    ...(detailUrl ? { detailUrl } : {}),
    ...(contacts.length > 0 ? { contacts } : {}),
    ...(socialLinks.length > 0 ? { socialLinks } : {}),
  };
}

function resolveVisableNextUrl(
  document: Document,
  pageUrl: string,
  site: 'europages' | 'wlw',
  listingState: Record<string, unknown>,
): string | undefined {
  const paging = isRecord(listingState.paging) ? listingState.paging : null;
  const currentPage = typeof paging?.currentPage === 'number' ? paging.currentPage : 1;
  const totalPages = typeof paging?.totalPages === 'number' ? paging.totalPages : 1;
  if (currentPage >= totalPages) return undefined;
  const nextPage = currentPage + 1;
  const origin = URL.parse(pageUrl)?.origin;
  if (!origin) return undefined;

  // Prefer explicit link from DOM first
  const relNext = document.querySelector('link[rel="next"][href], a[rel="next"][href]')?.getAttribute('href');
  if (relNext) {
    const resolved = URL.parse(relNext, pageUrl);
    if (resolved && resolved.origin === origin) {
      resolved.hash = '';
      return resolved.href;
    }
  }
  const needle = site === 'europages' ? `/pg-${nextPage}/` : `/page/${nextPage}`;
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.getAttribute('href');
    if (!href || !href.includes(needle)) continue;
    const resolved = URL.parse(href, pageUrl);
    if (resolved && resolved.origin === origin) {
      resolved.hash = '';
      return resolved.href;
    }
  }

  // Deterministic canonical fallback
  const canonicalUrl =
    (isRecord(listingState.canonical) && typeof listingState.canonical.url === 'string'
      ? listingState.canonical.url
      : undefined) ?? pageUrl;
  const parsed = URL.parse(canonicalUrl, pageUrl);
  if (!parsed || parsed.origin !== origin) return undefined;
  parsed.hash = '';
  if (site === 'europages') {
    if (/\/pg-\d+\//u.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/pg-\d+\//u, `/pg-${nextPage}/`);
      return parsed.href;
    }
    const lastSlash = parsed.pathname.lastIndexOf('/');
    if (lastSlash >= 0) {
      parsed.pathname = `${parsed.pathname.slice(0, lastSlash)}/pg-${nextPage}${parsed.pathname.slice(lastSlash)}`;
      return parsed.href;
    }
  } else {
    if (/\/page\/\d+\/?$/u.test(parsed.pathname)) {
      parsed.pathname = parsed.pathname.replace(/\/page\/\d+\/?$/u, `/page/${nextPage}`);
      return parsed.href;
    }
    parsed.pathname = `${parsed.pathname.replace(/\/$/u, '')}/page/${nextPage}`;
    return parsed.href;
  }
  return undefined;
}

function parseJsonLdOrganization(
  org: Record<string, unknown>,
  ctx: {
    site: B2bDirectorySite;
    sourceDomain: string;
    pageUrl: string;
    extraProducts?: readonly string[];
  },
): B2bDirectoryCompany | null {
  const name = cleanName(org.name ?? org.legalName);
  if (!name) return null;
  const origin = URL.parse(ctx.pageUrl)?.origin;

  let website: string | undefined;
  let detailUrl: string | undefined;
  const candidateUrls: string[] = [];
  if (typeof org.url === 'string') candidateUrls.push(org.url);
  if (typeof org.sameAs === 'string') candidateUrls.push(org.sameAs);
  else if (Array.isArray(org.sameAs)) {
    for (const u of org.sameAs) if (typeof u === 'string') candidateUrls.push(u);
  }
  for (const candidate of candidateUrls) {
    const parsed = URL.parse(candidate, ctx.pageUrl);
    if (!parsed) continue;
    if (origin && parsed.origin === origin && !detailUrl) {
      parsed.hash = '';
      detailUrl = parsed.href;
    } else if (!website) {
      website = cleanWebsiteUrl(candidate, ctx.sourceDomain);
    }
  }

  const addrObj = isRecord(org.address) ? org.address : null;
  const street = cleanText(addrObj?.streetAddress, 240);
  const postalCode = cleanText(addrObj?.postalCode, 20);
  const city = cleanText(addrObj?.addressLocality, 120);
  const region = cleanText(addrObj?.addressRegion, 120);
  const countryRaw = cleanText(
    isRecord(addrObj?.addressCountry) ? addrObj.addressCountry.name : addrObj?.addressCountry,
    40,
  );
  const country = normalizeIso2Country(countryRaw);
  const address = buildValidatedAddress({
    street,
    postalCode,
    city,
    region,
    country,
    rawFallback: typeof org.address === 'string' ? org.address : undefined,
  });

  const phones: string[] = [];
  const seenPhoneDigits = new Set<string>();
  if (typeof org.telephone === 'string') pushUniquePhone(phones, seenPhoneDigits, org.telephone);
  else if (Array.isArray(org.telephone)) {
    for (const t of org.telephone) pushUniquePhone(phones, seenPhoneDigits, t);
  }

  const roleEmails: string[] = [];
  const seenEmails = new Set<string>();
  if (typeof org.email === 'string') pushRoleEmail(roleEmails, seenEmails, org.email);
  else if (Array.isArray(org.email)) {
    for (const e of org.email) pushRoleEmail(roleEmails, seenEmails, e);
  }

  const products: string[] = [];
  const seenProducts = new Set<string>();
  if (typeof org.keywords === 'string') {
    for (const kw of org.keywords.split(/[,;|]/u)) pushProductTerm(products, seenProducts, kw);
  } else if (Array.isArray(org.keywords)) {
    for (const kw of org.keywords) pushProductTerm(products, seenProducts, kw);
  }
  for (const p of ctx.extraProducts ?? []) pushProductTerm(products, seenProducts, p);

  const empObj = isRecord(org.numberOfEmployees) ? org.numberOfEmployees : null;
  const employeeBand = cleanEmployeeBand(
    empObj
      ? empObj.value ??
          (empObj.minValue !== undefined && empObj.maxValue !== undefined
            ? `${String(empObj.minValue)}-${String(empObj.maxValue)}`
            : empObj.minValue)
      : org.numberOfEmployees,
  );
  const foundingYear = cleanFoundingYear(org.foundingDate);
  const vatOrRegistrationId = cleanVatOrRegId(org.vatID ?? org.taxID ?? org.duns);
  const description = cleanText(org.description, 1200);
  const socialLinks = collectB2bSocialLinks([org.sameAs], country);

  return {
    source: ctx.site,
    sourceDomain: ctx.sourceDomain,
    sourceUrl: ctx.pageUrl,
    parseSource: 'json_ld',
    name,
    ...(website ? { website } : {}),
    ...(country ? { country } : {}),
    ...(city ? { city } : {}),
    ...(address ? { address } : {}),
    phones,
    roleEmails,
    products,
    tradeRoles: [],
    rawTradeRoles: [],
    ...(employeeBand ? { employeeBand } : {}),
    ...(foundingYear ? { foundingYear } : {}),
    ...(vatOrRegistrationId ? { vatOrRegistrationId } : {}),
    ...(description ? { description } : {}),
    ...(detailUrl ? { detailUrl } : {}),
    ...(socialLinks.length > 0 ? { socialLinks } : {}),
  };
}

function parseJsonLdFallback(
  nodes: readonly Record<string, unknown>[],
  site: B2bDirectorySite,
  sourceDomain: string,
  pageUrl: string,
): B2bDirectoryParseResult | null {
  const productNames = extractJsonLdProductNames(nodes);
  // 1) ItemList (listing page)
  for (const node of nodes) {
    if (!jsonLdTypes(node).includes('ItemList') || !Array.isArray(node.itemListElement)) continue;
    const companies: B2bDirectoryCompany[] = [];
    for (const entry of node.itemListElement) {
      if (!isRecord(entry)) continue;
      const item = isRecord(entry.item) ? entry.item : entry;
      const parsed = parseJsonLdOrganization(item, { site, sourceDomain, pageUrl });
      if (parsed) companies.push(parsed);
    }
    if (companies.length > 0) {
      return {
        site,
        pageKind: 'listing',
        parseSource: 'json_ld',
        companies,
        totalCount: typeof node.numberOfItems === 'number' ? node.numberOfItems : companies.length,
      };
    }
  }
  // 2) Single Organization / LocalBusiness (detail page)
  for (const node of nodes) {
    if (!jsonLdTypes(node).some((t) => t === 'Organization' || t === 'LocalBusiness' || t === 'Corporation')) continue;
    const parsed = parseJsonLdOrganization(node, {
      site,
      sourceDomain,
      pageUrl,
      extraProducts: productNames,
    });
    if (parsed) {
      return {
        site,
        pageKind: 'detail',
        parseSource: 'json_ld',
        companies: [parsed],
        totalCount: 1,
      };
    }
  }
  return null;
}

function parseVisableDomFallback(
  document: Document,
  site: 'europages' | 'wlw',
  sourceDomain: string,
  pageUrl: string,
): B2bDirectoryParseResult {
  const origin = URL.parse(pageUrl)?.origin ?? '';
  const companies: B2bDirectoryCompany[] = [];
  const seenNames = new Set<string>();
  const linkSelector = site === 'wlw' ? 'a[href*="/firma/"]' : 'a[href*="/company/"], a[href$=".html"]';

  const containers = [...document.querySelectorAll('article, [data-test*="company"], [data-testid*="company"]')];
  for (const node of containers) {
    const titleEl = node.querySelector('h1, h2, h3, [itemprop="name"]') ?? node.querySelector(linkSelector);
    const name = cleanName(titleEl?.textContent);
    if (!name || seenNames.has(name.toLowerCase())) continue;
    seenNames.add(name.toLowerCase());

    let website: string | undefined;
    let detailUrl: string | undefined;
    const phones: string[] = [];
    const seenPhoneDigits = new Set<string>();
    const roleEmails: string[] = [];
    const seenEmails = new Set<string>();

    for (const a of node.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href')?.trim() ?? '';
      if (!href) continue;
      if (href.startsWith('tel:')) {
        pushUniquePhone(phones, seenPhoneDigits, href);
      } else if (href.startsWith('mailto:')) {
        pushRoleEmail(roleEmails, seenEmails, href);
      } else {
        const resolved = URL.parse(href, pageUrl);
        if (!resolved) continue;
        if (resolved.origin === origin && !detailUrl && /\/(?:company|firma)\//iu.test(resolved.pathname)) {
          resolved.hash = '';
          detailUrl = resolved.href;
        } else if (resolved.origin !== origin && !website) {
          website = cleanWebsiteUrl(resolved.href, sourceDomain);
        }
      }
    }

    const addrText = cleanText(node.querySelector('address, [itemprop="address"]')?.textContent, 300);
    const address = addrText ? buildValidatedAddress({ rawFallback: addrText }) : undefined;
    companies.push({
      source: site,
      sourceDomain,
      sourceUrl: pageUrl,
      parseSource: 'dom',
      name,
      ...(website ? { website } : {}),
      ...(address ? { address } : {}),
      phones,
      roleEmails,
      products: [],
      tradeRoles: [],
      rawTradeRoles: [],
      ...(detailUrl ? { detailUrl } : {}),
    });
  }

  return {
    site,
    pageKind: companies.length > 1 ? 'listing' : companies.length === 1 ? 'detail' : 'unknown',
    parseSource: 'dom',
    companies,
    totalCount: companies.length,
  };
}

/**
 * 按 exhibitors.cphi.com 官方 js-search-2022.js 分片规则生成单家公司结构化 JSON URL。
 */
export function buildCphiCompanyDetailJsonUrl(
  origin: string,
  siteId: number,
  companyId: number | string,
  eventId?: number,
): string | undefined {
  const idStr = String(companyId).replace(/\D/gu, '');
  if (!idStr || !Number.isSafeInteger(siteId) || siteId <= 0) return undefined;
  let padded = idStr.padStart(6, '0');
  const segments: string[] = [];
  while (padded.length > 0) {
    if (padded.length > 6) {
      segments.push(padded.slice(0, padded.length - 4));
      padded = padded.slice(padded.length - 4);
    } else {
      segments.push(padded.slice(0, 2));
      padded = padded.slice(2);
    }
  }
  const suffixSite = siteId === 47 ? 46 : siteId;
  const eventPart = eventId && eventId > 0 ? `-${eventId}` : '';
  const base = origin.replace(/\/$/u, '');
  return `${base}/${siteId}/company/${segments.join('/')}/search${idStr}${eventPart}_${suffixSite}.json`;
}

/** 解析 CPHI 展商索引 JSON（`search_exhibition46json.jsp?...`）。 */
export function parseCphiIndexJson(
  rawJson: string,
  indexUrl: string,
  siteId = 46,
): B2bDirectoryParseResult {
  const sourceDomain = normalizeDomain(indexUrl) ?? 'exhibitors.cphi.com';
  const origin = URL.parse(indexUrl)?.origin ?? 'https://exhibitors.cphi.com';
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return { site: 'cphi', pageKind: 'cphi_index', parseSource: 'cphi_json', companies: [] };
  }
  if (!isRecord(parsed) || !Array.isArray(parsed.results)) {
    return { site: 'cphi', pageKind: 'cphi_index', parseSource: 'cphi_json', companies: [] };
  }

  const bitMap = new Map<number, { facet: string; label: string }>();
  if (Array.isArray(parsed.facets)) {
    for (const facet of parsed.facets) {
      if (!isRecord(facet) || typeof facet.title !== 'string' || !Array.isArray(facet.filters)) continue;
      const facetTitle = facet.title.trim().toLowerCase();
      for (const fl of facet.filters) {
        if (!isRecord(fl) || typeof fl.value !== 'number' || typeof fl.name !== 'string') continue;
        bitMap.set(fl.value, { facet: facetTitle, label: fl.name.trim() });
      }
    }
  }

  const companies: B2bDirectoryCompany[] = [];
  const seenIds = new Set<string>();
  let detectedEventId: number | undefined;

  for (const row of parsed.results) {
    if (!isRecord(row)) continue;
    if (typeof row.type === 'string' && row.type.toLowerCase() !== 'company') continue;
    const name = cleanName(row.name);
    if (!name) continue;
    const rawId = typeof row.id === 'number' || typeof row.id === 'string' ? String(row.id) : '';
    const dedupeKey = rawId || name.toLowerCase();
    if (seenIds.has(dedupeKey)) continue;
    seenIds.add(dedupeKey);

    const eventId = typeof row.eventid === 'number' && row.eventid > 0 ? row.eventid : undefined;
    if (!detectedEventId && eventId) detectedEventId = eventId;

    let country: string | undefined;
    const rawRoleValues: string[] = [];
    const products: string[] = [];
    const seenProducts = new Set<string>();
    const certificates: string[] = [];
    const seenCerts = new Set<string>();

    const bits = typeof row.filterVal === 'string' ? row.filterVal : '';
    for (let i = 0; i < bits.length; i += 1) {
      if (bits.charCodeAt(i) !== 49) continue; // '1'
      const entry = bitMap.get(i);
      if (!entry) continue;
      if (entry.facet.includes('country')) {
        if (!country) country = normalizeIso2Country(entry.label);
      } else if (entry.facet.includes('organization type') || entry.facet.includes('business activity')) {
        rawRoleValues.push(entry.label);
      } else if (entry.facet.includes('category') || entry.facet.includes('zone')) {
        pushProductTerm(products, seenProducts, entry.label);
      } else if (entry.facet.includes('certification')) {
        if (certificates.length < MAX_CERTIFICATES_PER_COMPANY && !seenCerts.has(entry.label.toLowerCase())) {
          seenCerts.add(entry.label.toLowerCase());
          certificates.push(entry.label);
        }
      }
    }

    const { tradeRoles, rawTradeRoles } = normalizeTradeRoles(rawRoleValues);
    const detailUrl = rawId ? buildCphiCompanyDetailJsonUrl(origin, siteId, rawId, eventId) : undefined;

    companies.push({
      source: 'cphi',
      sourceDomain,
      sourceUrl: indexUrl,
      parseSource: 'cphi_json',
      ...(rawId ? { externalSourceId: rawId } : {}),
      name,
      ...(country ? { country } : {}),
      phones: [],
      roleEmails: [],
      products,
      tradeRoles,
      rawTradeRoles,
      ...(certificates.length > 0 ? { certificates } : {}),
      ...(detailUrl ? { detailUrl } : {}),
    });
  }

  return {
    site: 'cphi',
    pageKind: 'cphi_index',
    parseSource: 'cphi_json',
    companies,
    cphiSiteId: siteId,
    ...(detectedEventId ? { cphiEventId: detectedEventId } : {}),
    totalCount: companies.length,
  };
}

/** 解析 CPHI 单家公司详情 JSON（`/46/company/.../search<id>-<eventid>_46.json`）。 */
export function parseCphiCompanyDetailJson(
  rawJson: string,
  detailUrl: string,
): B2bDirectoryParseResult {
  const sourceDomain = normalizeDomain(detailUrl) ?? 'exhibitors.cphi.com';
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson.trim());
  } catch {
    return { site: 'cphi', pageKind: 'cphi_detail', parseSource: 'cphi_json', companies: [] };
  }
  const r = isRecord(parsed) && isRecord(parsed.result) ? parsed.result : isRecord(parsed) ? parsed : null;
  if (!r) {
    return { site: 'cphi', pageKind: 'cphi_detail', parseSource: 'cphi_json', companies: [] };
  }

  const title2 = cleanName(r.title2);
  const companyname = cleanName(r.companyname ?? r.title);
  // Prefer the fuller legal name when both exist (e.g. "Vetter Pharma-Fertigung GmbH & Co. KG" over "Vetter").
  const name = title2 && (!companyname || title2.length >= companyname.length) ? title2 : companyname;
  if (!name) {
    return { site: 'cphi', pageKind: 'cphi_detail', parseSource: 'cphi_json', companies: [] };
  }

  const country =
    normalizeIso2Country(r.isocode) ??
    normalizeIso2Country(r.country);

  const locationText = cleanText(r.location, 240);
  const city = cleanText(r.city, 120) ?? (locationText && !/\d{4}/u.test(locationText) ? locationText.split(',')[0]?.trim() : undefined);
  const address = buildValidatedAddress({
    street: cleanText(r.address, 240),
    postalCode: cleanText(r.postalCode ?? r.postcode ?? r.zip, 20),
    city,
    country,
    rawFallback: locationText,
  });

  const phones: string[] = [];
  const seenPhoneDigits = new Set<string>();
  pushUniquePhone(phones, seenPhoneDigits, r.phone ?? r.telephone);

  const description = cleanText(r.fulldesc ?? r.desc, 1500);
  const roleEmails: string[] = [];
  const seenEmails = new Set<string>();
  pushRoleEmail(roleEmails, seenEmails, r.email);
  if (description) {
    for (const match of description.matchAll(EMAIL_RE)) {
      pushRoleEmail(roleEmails, seenEmails, match[1]);
    }
  }

  let website = cleanWebsiteUrl(r.website ?? r.homepage, sourceDomain);
  if (!website && description) {
    for (const match of description.matchAll(EXPLICIT_WEB_RE)) {
      const candidate = cleanWebsiteUrl(match[1], sourceDomain);
      if (candidate) {
        website = candidate;
        break;
      }
    }
  }

  const products: string[] = [];
  const seenProducts = new Set<string>();
  if (typeof r.categories === 'string') {
    for (const cat of r.categories.split('|')) pushProductTerm(products, seenProducts, cat);
  }
  pushProductTerm(products, seenProducts, r.zone);

  const rawRoles = typeof r.companyTypes === 'string' ? r.companyTypes.split('|') : [];
  const { tradeRoles, rawTradeRoles } = normalizeTradeRoles(rawRoles);
  const employeeBand = cleanEmployeeBand(r.noOfEmployees);
  const foundingYear = cleanFoundingYear(r.founded);
  const vatOrRegistrationId = cleanVatOrRegId(r.vatId ?? r.vat ?? r.registrationNumber);
  const externalSourceId =
    typeof r.companyid === 'number' || typeof r.companyid === 'string'
      ? String(r.companyid)
      : typeof r.id === 'number' || typeof r.id === 'string'
        ? String(r.id)
        : undefined;

  const socialLinks = collectB2bSocialLinks(
    [r.socialMedia, r.socialLinks, r.linkedin, r.twitter, r.facebook, r.instagram, r.youtube, r.xing],
    country,
  );
  const company: B2bDirectoryCompany = {
    source: 'cphi',
    sourceDomain,
    sourceUrl: detailUrl,
    parseSource: 'cphi_json',
    ...(externalSourceId ? { externalSourceId } : {}),
    name,
    ...(website ? { website } : {}),
    ...(country ? { country } : {}),
    ...(city ? { city } : {}),
    ...(address ? { address } : {}),
    phones,
    roleEmails,
    products,
    tradeRoles,
    rawTradeRoles,
    ...(employeeBand ? { employeeBand } : {}),
    ...(foundingYear ? { foundingYear } : {}),
    ...(vatOrRegistrationId ? { vatOrRegistrationId } : {}),
    ...(description ? { description } : {}),
    ...(socialLinks.length > 0 ? { socialLinks } : {}),
    detailUrl,
  };

  return {
    site: 'cphi',
    pageKind: 'cphi_detail',
    parseSource: 'cphi_json',
    companies: [company],
    totalCount: 1,
  };
}

function parseCphiHtmlPage(document: Document, pageUrl: string): B2bDirectoryParseResult {
  const sourceDomain = normalizeDomain(pageUrl) ?? 'exhibitors.cphi.com';
  const origin = URL.parse(pageUrl)?.origin ?? 'https://exhibitors.cphi.com';

  // 1) Discover structured same-origin JSON search index from container data-* attributes
  const container = document.querySelector('[data-json-url]');
  const rawJsonUrl = container?.getAttribute('data-json-url')?.trim();
  const siteIdRaw = container?.getAttribute('data-site-id')?.trim();
  const eventIdRaw =
    container?.getAttribute('data-exhibition-id')?.trim() ??
    document.querySelector('#event_id')?.getAttribute('value')?.trim();
  const facetsRaw = container?.getAttribute('data-facets')?.trim() || 'all';
  const siteId = siteIdRaw && /^\d+$/u.test(siteIdRaw) ? Number.parseInt(siteIdRaw, 10) : 46;
  const eventId = eventIdRaw && /^\d+$/u.test(eventIdRaw) ? Number.parseInt(eventIdRaw, 10) : undefined;

  let cphiIndexUrl: string | undefined;
  if (rawJsonUrl) {
    const resolved = URL.parse(rawJsonUrl, pageUrl);
    if (resolved && resolved.origin === origin) {
      if (eventId && !resolved.searchParams.has('eventid')) {
        resolved.searchParams.set('eventid', String(eventId));
      }
      if (!resolved.searchParams.has('facets')) {
        resolved.searchParams.set('facets', facetsRaw);
      }
      cphiIndexUrl = resolved.href;
    }
  }

  // 2) Try JSON-LD first if present
  const jsonLdNodes = collectJsonLdNodes(document);
  const jsonLdResult = parseJsonLdFallback(jsonLdNodes, 'cphi', sourceDomain, pageUrl);
  if (jsonLdResult && jsonLdResult.companies.length > 0) {
    return {
      ...jsonLdResult,
      ...(cphiIndexUrl ? { cphiIndexUrl } : {}),
      cphiSiteId: siteId,
      ...(eventId ? { cphiEventId: eventId } : {}),
    };
  }

  // 3) Fallback: parse embedded <div class="docu-recommended" data-companyid="..."> items
  const companies: B2bDirectoryCompany[] = [];
  const seenIds = new Set<string>();
  for (const el of document.querySelectorAll('[data-companyid][data-companyname]')) {
    const cid = el.getAttribute('data-companyid')?.trim() ?? '';
    if (!cid || cid === '-1' || !/^\d+$/u.test(cid) || seenIds.has(cid)) continue;
    const name = cleanName(el.getAttribute('data-companyname'));
    if (!name) continue;
    seenIds.add(cid);
    const detailUrl = buildCphiCompanyDetailJsonUrl(origin, siteId, cid, eventId);
    companies.push({
      source: 'cphi',
      sourceDomain,
      sourceUrl: pageUrl,
      parseSource: 'dom',
      externalSourceId: cid,
      name,
      phones: [],
      roleEmails: [],
      products: [],
      tradeRoles: [],
      rawTradeRoles: [],
      ...(detailUrl ? { detailUrl } : {}),
    });
  }

  return {
    site: 'cphi',
    pageKind: companies.length > 0 || cphiIndexUrl ? 'listing' : 'unknown',
    parseSource: 'dom',
    companies,
    ...(cphiIndexUrl ? { cphiIndexUrl } : {}),
    cphiSiteId: siteId,
    ...(eventId ? { cphiEventId: eventId } : {}),
    totalCount: companies.length,
  };
}

/**
 * 解析已构建好的 DOM 文档（供 `inspectDirectoryListing` 直接调用，零二次解析开销）。
 */
export function parseB2bDirectoryDocument(
  document: Document,
  pageUrl: string,
): B2bDirectoryParseResult | null {
  const site = b2bDirectorySiteForUrl(pageUrl);
  if (!site) return null;
  if (site === 'cphi') {
    return parseCphiHtmlPage(document, pageUrl);
  }

  const sourceDomain = normalizeDomain(pageUrl) ?? (site === 'wlw' ? 'wlw.de' : 'europages.co.uk');
  const origin = URL.parse(pageUrl)?.origin ?? `https://www.${sourceDomain}`;
  const jsonLdNodes = collectJsonLdNodes(document);
  const jsonLdProducts = extractJsonLdProductNames(jsonLdNodes);
  const jsonLdUrlByName = extractJsonLdDetailUrlByName(jsonLdNodes, origin);

  // Priority 1: __NUXT_DATA__ embedded JSON state
  const nuxtScript = document.querySelector('script#__NUXT_DATA__');
  const nuxtRaw = nuxtScript?.textContent?.trim();
  if (nuxtRaw) {
    const decoded = decodeNuxt3DataPayload(nuxtRaw);
    const listingState = findVisableListingState(decoded);
    if (listingState && Array.isArray(listingState.companies)) {
      const companies = listingState.companies
        .filter(isRecord)
        .map((item) =>
          parseVisableCompanyRecord(item, {
            site,
            sourceDomain,
            pageUrl,
            isDetailPage: false,
            jsonLdUrlByName,
          }),
        )
        .filter((c): c is B2bDirectoryCompany => c !== null);
      if (companies.length > 0) {
        const nextUrl = resolveVisableNextUrl(document, pageUrl, site, listingState);
        const paging = isRecord(listingState.paging) ? listingState.paging : null;
        return {
          site,
          pageKind: 'listing',
          parseSource: 'nuxt_data',
          companies,
          ...(nextUrl ? { nextUrl } : {}),
          totalCount: typeof paging?.total === 'number' ? paging.total : companies.length,
        };
      }
    }

    const detailCompany = findVisableDetailCompany(decoded);
    if (detailCompany) {
      const parsed = parseVisableCompanyRecord(detailCompany, {
        site,
        sourceDomain,
        pageUrl,
        isDetailPage: true,
        extraProducts: jsonLdProducts,
      });
      if (parsed) {
        return {
          site,
          pageKind: 'detail',
          parseSource: 'nuxt_data',
          companies: [parsed],
          totalCount: 1,
        };
      }
    }
  }

  // Priority 2: Schema.org JSON-LD
  const jsonLdResult = parseJsonLdFallback(jsonLdNodes, site, sourceDomain, pageUrl);
  if (jsonLdResult && jsonLdResult.companies.length > 0) {
    return jsonLdResult;
  }

  // Priority 3: DOM fallback
  return parseVisableDomFallback(document, site, sourceDomain, pageUrl);
}

/** 从原始 HTML 字符串解析点名 B2B 名录页面（自动识别 Europages / WLW / CPHI）。 */
export function parseB2bDirectoryHtml(html: string, pageUrl: string): B2bDirectoryParseResult | null {
  if (!b2bDirectorySiteForUrl(pageUrl)) return null;
  const { document } = parseHTML(html);
  return parseB2bDirectoryDocument(document as unknown as Document, pageUrl);
}

/** 合并列表页与详情页解析结果（优先保留详情页的 VAT、成立年、员工数、联系人、完整产品词等）。 */
export function mergeB2bDirectoryCompany(
  base: B2bDirectoryCompany,
  detail: B2bDirectoryCompany,
): B2bDirectoryCompany {
  const phones: string[] = [];
  const seenPhoneDigits = new Set<string>();
  for (const p of [...detail.phones, ...base.phones]) pushUniquePhone(phones, seenPhoneDigits, p);

  const roleEmails: string[] = [];
  const seenEmails = new Set<string>();
  for (const e of [...detail.roleEmails, ...base.roleEmails]) pushRoleEmail(roleEmails, seenEmails, e);

  const products: string[] = [];
  const seenProducts = new Set<string>();
  for (const p of [...detail.products, ...base.products]) pushProductTerm(products, seenProducts, p);

  const { tradeRoles, rawTradeRoles } = normalizeTradeRoles([
    ...detail.rawTradeRoles,
    ...base.rawTradeRoles,
  ]);
  const mergedTradeRoles =
    tradeRoles.length > 0
      ? tradeRoles
      : [...new Set([...detail.tradeRoles, ...base.tradeRoles])];

  const certs = [...new Set([...(detail.certificates ?? []), ...(base.certificates ?? [])])].slice(
    0,
    MAX_CERTIFICATES_PER_COMPANY,
  );
  const contacts = detail.contacts?.length ? detail.contacts : base.contacts;
  const socialLinks = collectB2bSocialLinks(
    [...(detail.socialLinks ?? []), ...(base.socialLinks ?? [])],
    detail.country ?? base.country,
  );

  // Prefer fuller legal name from detail when detail name is at least as long
  const name = detail.name.length >= base.name.length ? detail.name : base.name;

  return {
    ...base,
    name,
    website: detail.website ?? base.website,
    country: detail.country ?? base.country,
    city: detail.city ?? base.city,
    address: detail.address ?? base.address,
    phones,
    roleEmails,
    products,
    tradeRoles: mergedTradeRoles,
    rawTradeRoles,
    employeeBand: detail.employeeBand ?? base.employeeBand,
    foundingYear: detail.foundingYear ?? base.foundingYear,
    vatOrRegistrationId: detail.vatOrRegistrationId ?? base.vatOrRegistrationId,
    ...(certs.length > 0 ? { certificates: certs } : {}),
    description: detail.description && detail.description.length > (base.description?.length ?? 0)
      ? detail.description
      : base.description,
    detailUrl: detail.detailUrl ?? base.detailUrl,
    ...(contacts && contacts.length > 0 ? { contacts } : {}),
    ...(socialLinks.length > 0 ? { socialLinks } : {}),
  };
}

function mapRolesToCardCategory(roles: readonly B2bTradeRole[]): DirectoryCardEvidence['category'] {
  if (roles.includes('distributor') || roles.includes('wholesaler') || roles.includes('importer')) {
    return 'distributor';
  }
  if (roles.includes('manufacturer') || roles.includes('contract_manufacturer')) {
    return 'manufacturer';
  }
  if (roles.includes('service')) {
    return 'service';
  }
  return undefined;
}

function buildCardBusinessText(company: B2bDirectoryCompany): string | undefined {
  const parts: string[] = [];
  if (company.rawTradeRoles.length > 0) parts.push(company.rawTradeRoles.slice(0, 4).join(', '));
  if (company.products.length > 0) parts.push(company.products.slice(0, 12).join(', '));
  if (parts.length === 0 && company.description) parts.push(company.description.slice(0, 260));
  const combined = parts.join(' | ').replace(/\s+/gu, ' ').trim().slice(0, 400);
  if (!combined || !isContactFreeText(combined)) return undefined;
  return combined;
}

export function b2bCompanyToDirectoryCard(
  company: B2bDirectoryCompany,
  pageUrl: string,
): DirectoryCardEvidence {
  const sourceDomain = normalizeDomain(pageUrl) ?? company.sourceDomain;
  const key = createHash('sha256')
    .update(`${company.source}:${company.externalSourceId ?? company.name.toLowerCase()}`)
    .digest('hex');
  const websiteDomain = company.website
    ? normalizeDirectoryCardWebsiteDomain(company.website, sourceDomain)
    : null;
  const websiteUrl = websiteDomain && company.website ? publicEvidenceSourceUrl(company.website) ?? `https://${websiteDomain}` : undefined;

  const channels: DirectoryCardChannel[] = [];
  const phoneCountryHint = resolveCompanyPhoneCountryHint({
    country: company.country,
    domain: websiteDomain,
    url: pageUrl,
  });
  for (const phone of company.phones) {
    const splitExt = splitPhoneAndExtension(phone);
    const parsedMeta = parsePhoneWithMetadata(phone, { countryHint: phoneCountryHint });
    const verdict = evaluateCompanyChannelPhone(parsedMeta?.e164 ?? splitExt.base, {
      countryHint: phoneCountryHint,
      sourceContext: 'directory',
      sourcePath: 'b2b_directory_card',
    });
    if (verdict.allowed || verdict.reason === 'missing_country_hint') {
      channels.push({
        channel: 'phone',
        value: parsedMeta?.e164 ?? splitExt.base,
        ...(parsedMeta ? { phoneType: parsedMeta.phoneType } : {}),
        ...(parsedMeta?.phoneExt ?? splitExt.phoneExt
          ? { phoneExt: parsedMeta?.phoneExt ?? splitExt.phoneExt }
          : {}),
      });
    }
  }
  for (const email of company.roleEmails) channels.push({ channel: 'email', value: email });
  for (const rawSocial of company.socialLinks ?? []) {
    const classified = classifyCompanyChannelUrl(rawSocial, { countryHint: phoneCountryHint });
    if (!classified) continue;
    channels.push({
      channel: classified.channel,
      value: classified.value,
      subjectVerified: !classified.ambiguousSubject,
    });
  }

  const category = mapRolesToCardCategory(company.tradeRoles);
  const businessText = buildCardBusinessText(company);
  const safeDetailUrl =
    company.detailUrl && company.detailUrl.startsWith('https://') && !company.detailUrl.includes('?')
      ? company.detailUrl
      : undefined;

  return {
    key,
    name: company.name,
    ...(company.country ? { country: company.country } : {}),
    ...(category ? { category } : {}),
    ...(company.country ? { countryBasis: `structured:${company.parseSource}` } : {}),
    ...(businessText ? { businessText } : {}),
    ...(websiteUrl ? { websiteUrl, websiteHref: company.website } : {}),
    websiteBinding: websiteUrl ? 'label' : 'none',
    ...(safeDetailUrl ? { detailUrl: safeDetailUrl } : {}),
    ...(company.address ? { address: company.address } : {}),
    ...(company.contacts && company.contacts.length > 0 ? { contacts: [...company.contacts] } : {}),
    ...(channels.length > 0 ? { channels } : {}),
    structuredProfile: company,
  };
}

/** 将结构化解析结果转为确定性 `DirectoryListingEvidence`，直通现有名录卡片链路。 */
export function b2bDirectoryCompaniesToListingEvidence(
  parsed: B2bDirectoryParseResult,
  pageUrl: string,
  pageDigest: string,
): DirectoryListingEvidence {
  const sourceDomain = normalizeDomain(pageUrl) ?? '';
  const cards = parsed.companies.map((company) => b2bCompanyToDirectoryCard(company, pageUrl));
  const externalDomains = new Set<string>();
  for (const card of cards) {
    if (!card.websiteUrl) continue;
    const dom = normalizeDirectoryCardWebsiteDomain(card.websiteUrl, sourceDomain);
    if (dom) externalDomains.add(dom);
  }
  const boundCards = cards.filter((c) => Boolean(c.websiteUrl)).length;
  const cardsWithDetail = cards.filter((c) => Boolean(c.address || c.contacts?.length || c.channels?.length)).length;
  const uniqueNamedCards = new Set(cards.map((c) => c.name.toLowerCase())).size;

  return {
    version: 'directory-listing/v1',
    pageDigest,
    cards,
    complete: true,
    structuredB2bSource: parsed.site,
    ...(parsed.nextUrl ? { nextUrl: parsed.nextUrl } : {}),
    ...(parsed.cphiIndexUrl ? { cphiIndexUrl: parsed.cphiIndexUrl } : {}),
    ...(parsed.cphiSiteId ? { cphiSiteId: parsed.cphiSiteId } : {}),
    ...(parsed.cphiEventId ? { cphiEventId: parsed.cphiEventId } : {}),
    coverage: {
      externalDomains: externalDomains.size,
      coveredDomains: externalDomains.size,
      boundCards,
      cardsWithDetail,
      uniqueNamedCards,
    },
  };
}

/** 构造不含个人数据的公开名录 Markdown（供传统抽取路径兼容使用）。 */
export function formatB2bDirectoryMarkdown(parsed: B2bDirectoryParseResult): string {
  const blocks = parsed.companies.map((company) => {
    const lines = [`## ${company.name}`];
    const loc = [company.city, company.country].filter(Boolean).join(', ');
    if (loc) lines.push(`Location: ${loc}`);
    if (company.rawTradeRoles.length > 0) lines.push(`Roles: ${company.rawTradeRoles.join(', ')}`);
    if (company.products.length > 0) lines.push(`Products: ${company.products.slice(0, 12).join(', ')}`);
    if (company.employeeBand) lines.push(`Employees: ${company.employeeBand}`);
    if (company.foundingYear) lines.push(`Founded: ${company.foundingYear}`);
    if (company.website) lines.push(`[Website](${company.website})`);
    if (company.detailUrl) lines.push(`[Profile](${company.detailUrl})`);
    return lines.join('\n');
  });
  if (parsed.nextUrl) blocks.push(`[Next page](${parsed.nextUrl})`);
  return blocks.join('\n\n');
}

function slugifyDirectoryTerm(term: string): string | null {
  const ascii = term
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, '-')
    .replace(/^-+|-+$/gu, '');
  return ascii.length >= 3 && ascii.length <= 60 ? ascii : null;
}

/** CPHI 展商门户常青入口（不写死任何届次代码，运行时动态发现当前有效届次）。 */
export const CPHI_PORTAL_ENTRY_URLS: readonly string[] = Object.freeze([
  'https://www.cphi.com/europe/en/home.html',
  'https://www.cphi.com/en/global-events/global-events/events.html',
]);

const CPHI_EDITION_RESERVED_SLUGS = new Set(['live', 'assets', 'images', 'css', 'js', 'cdn-cgi', 'static', 'api']);
const CPHI_FLAGSHIP_PREFIXES = new Set(['cpww', 'cpeu', 'cphi']);

export interface CphiEditionInfo {
  readonly slug: string;
  readonly prefix: string;
  readonly year: number;
  readonly canonicalUrl: string;
}

export interface CphiEditionDiscoveryResult {
  readonly portalUrl: string;
  readonly currentUrls: string[];
  readonly expiredUrls: string[];
}

/** 解析 `https://exhibitors.cphi.com/<slug>/` 届次代码与年份（如 `cpww27` -> 2027）。 */
export function parseCphiEditionFromUrl(url: string): CphiEditionInfo | null {
  const parsed = URL.parse(url);
  if (!parsed || !['http:', 'https:'].includes(parsed.protocol)) return null;
  if (parsed.hostname.toLowerCase() !== 'exhibitors.cphi.com') return null;
  const segments = parsed.pathname.split('/').filter(Boolean);
  if (segments.length !== 1) return null;
  const slug = segments[0]!.toLowerCase();
  if (CPHI_EDITION_RESERVED_SLUGS.has(slug)) return null;
  const match = /^([a-z]{2,8})(\d{2})$/u.exec(slug);
  if (!match) return null;
  const prefix = match[1]!;
  const year = 2000 + Number.parseInt(match[2]!, 10);
  return {
    slug,
    prefix,
    year,
    canonicalUrl: `https://exhibitors.cphi.com/${slug}/`,
  };
}

/** 判断 CPHI 展商届次 URL 是否已过年份（如 2027 年遇到 2026 届）。 */
export function isCphiEditionUrlExpired(url: string, now: Date = new Date()): boolean {
  const info = parseCphiEditionFromUrl(url);
  if (!info) return false;
  return info.year < now.getUTCFullYear();
}

/** 结合 URL 届次与展商外壳页标题/日期判断当前届次是否已过期。 */
export function isCphiShellExpired(html: string, editionUrl: string, now: Date = new Date()): boolean {
  if (isCphiEditionUrlExpired(editionUrl, now)) return true;
  const currentYear = now.getUTCFullYear();
  const titleMatch = /<title[^>]*>([\s\S]*?)<\/title>/iu.exec(html.slice(0, 16_000));
  const titleText = titleMatch?.[1] ?? '';
  const years = [...titleText.matchAll(/\b(20\d{2})\b/gu)].map((m) => Number.parseInt(m[1]!, 10));
  if (years.length > 0 && Math.max(...years) < currentYear) return true;
  return false;
}

/**
 * 从 CPHI 门户页面 HTML 动态提取当前有效展商届次 URL，自动跳过往年过期届次。
 */
export function extractCphiCurrentEditionUrls(
  html: string,
  portalUrl: string,
  now: Date = new Date(),
): CphiEditionDiscoveryResult {
  const currentYear = now.getUTCFullYear();
  const maxYear = currentYear + 2;
  const candidates = new Map<string, CphiEditionInfo>();
  const expired = new Set<string>();

  const consider = (rawUrl: string) => {
    const resolved = URL.parse(rawUrl, portalUrl)?.href;
    if (!resolved) return;
    const info = parseCphiEditionFromUrl(resolved);
    if (!info) return;
    if (info.year < currentYear) {
      expired.add(info.canonicalUrl);
      return;
    }
    if (info.year <= maxYear) {
      candidates.set(info.canonicalUrl, info);
    }
  };

  const limitedHtml = html.length > 1_500_000 ? html.slice(0, 1_500_000) : html;
  for (const match of limitedHtml.matchAll(/https?:\/\/exhibitors\.cphi\.com\/[a-z0-9_-]{3,20}\/?/giu)) {
    consider(match[0]);
  }
  for (const match of limitedHtml.matchAll(/href\s*=\s*["']([^"']*exhibitors\.cphi\.com[^"']*)["']/giu)) {
    consider(match[1]!);
  }
  if (URL.parse(portalUrl)?.hostname.toLowerCase() === 'exhibitors.cphi.com') {
    for (const match of limitedHtml.matchAll(/href\s*=\s*["'](\/[a-z]{2,8}\d{2}\/?)["']/giu)) {
      consider(match[1]!);
    }
  }

  const sortedCurrent = [...candidates.values()]
    .sort((a, b) => {
      const aFlagship = CPHI_FLAGSHIP_PREFIXES.has(a.prefix) ? 0 : 1;
      const bFlagship = CPHI_FLAGSHIP_PREFIXES.has(b.prefix) ? 0 : 1;
      if (aFlagship !== bFlagship) return aFlagship - bFlagship;
      if (a.year !== b.year) return a.year - b.year;
      return a.slug.localeCompare(b.slug);
    })
    .map((item) => item.canonicalUrl);

  return {
    portalUrl,
    currentUrls: sortedCurrent,
    expiredUrls: [...expired].sort(),
  };
}

/** 判断查询是否与医药/原料药/药包相关，需要从 CPHI 展商门户动态发现当前届次。 */
export function shouldDiscoverCphiEditions(
  query: CompanyDiscoveryQuery,
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  if (!isRobotsExceptionEnabled(env)) return false;
  if (searchLanguageFor(query) === 'zh') return false;
  const filters = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const rawTerms = [
    ...directProductTerms(readProductIntent(filters)),
    ...(query.keywords ?? []),
    ...arr(filters.industry),
    ...arr(filters.sub_industry),
  ];
  return CPHI_PHARMA_TOPIC_RE.test(rawTerms.join(' '));
}

/**
 * 为 Europages / WLW 按目标市场与行业词构造直接列表入口（受 robots 例外总开关控制，最多 2 个）。
 * 注意：CPHI 不再写死任何届次，由运行时的 `discoverCphiCurrentEditionUrls` 从门户动态发现。
 */
export function selectB2bDirectorySeedUrls(
  query: CompanyDiscoveryQuery,
  limit = 2,
  env: NodeJS.ProcessEnv = process.env,
): string[] {
  if (!isRobotsExceptionEnabled(env) || limit <= 0) return [];
  if (searchLanguageFor(query) === 'zh') return [];

  const filters = query.filters ?? {};
  const arr = (v: unknown): string[] => (Array.isArray(v) ? v.map(String) : v == null ? [] : [String(v)]);
  const countries = targetCountryCodes(query).map((c) => c.toUpperCase());
  const rawTerms = [
    ...directProductTerms(readProductIntent(filters)),
    ...(query.keywords ?? []),
    ...arr(filters.industry),
    ...arr(filters.sub_industry),
  ];
  const seeds: string[] = [];

  // Pick a clean searchable product/industry slug for WLW / Europages
  const latinTerms = searchableTerms(rawTerms);
  const slug = latinTerms.map(slugifyDirectoryTerm).find((s): s is string => s !== null);
  const targetsEurope = countries.length === 0 || countries.some((c) => EUROPEAN_TARGET_COUNTRIES.has(c));
  const targetsDach = countries.some((c) => DACH_COUNTRIES.has(c));

  if (slug && targetsDach && seeds.length < limit) {
    seeds.push(`https://www.wlw.de/de/suche/${slug}`);
  }
  if (slug && targetsEurope && seeds.length < limit) {
    const singleCountrySlug =
      countries.length === 1 ? EUROPAGES_COUNTRY_SLUG[countries[0]!] : undefined;
    seeds.push(
      singleCountrySlug
        ? `https://www.europages.co.uk/companies/${singleCountrySlug}/${slug}.html`
        : `https://www.europages.co.uk/companies/${slug}.html`,
    );
  }
  return seeds.slice(0, limit);
}

/** 识别三大点名 B2B 名录的 SSR 列表页/有效展商页 URL 形态（总开关关闭时返回 false）。 */
export function isB2bDirectoryListingUrl(
  url: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): boolean {
  if (!isRobotsExceptionEnabled(env)) return false;
  const site = b2bDirectorySiteForUrl(url);
  if (!site) return false;
  const parsed = URL.parse(url);
  if (!parsed) return false;
  const path = parsed.pathname.toLowerCase();
  if (site === 'europages') {
    // 仅认 SSR 类目列表页，不把客户端渲染的 `/xx/search` 误判成名录列表页
    return /^\/(?:[a-z]{2}\/)?companies\/.+/u.test(path);
  }
  if (site === 'wlw') {
    return /^\/(?:de|en|fr|it)\/(?:suche|firmen|search)\/.+/u.test(path);
  }
  if (site === 'cphi') {
    const edition = parseCphiEditionFromUrl(url);
    return edition !== null && !isCphiEditionUrlExpired(url, now);
  }
  return false;
}
