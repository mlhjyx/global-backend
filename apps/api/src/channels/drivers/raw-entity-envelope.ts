import { createHash } from 'node:crypto';
import type { ChannelDriverType } from '@global/contracts';
import {
  isBlockedNonCompanyDomain,
  isStrictRoleEmail,
  normalizeCompanyDomain,
  sanitizeLinkedinCompanyUrl,
  type EntityGraphSanitizeInput,
  type GreenFactSourceKind,
  type OperatingStatus,
  type RegistryIdKey,
} from '../../shared-facts/index';

export const RAW_ENTITY_ENVELOPE_VERSION = 'raw-entity-envelope/v1' as const;

export interface RawEntityRegistryId {
  readonly scheme: string;
  readonly regNumber: string;
}

/**
 * 声明式五驱动统一产出的客观企业信封（ADR-003 零自然人 PII 硬契约）。
 * 严禁携带个人姓名、个人邮箱、个人领英（/in/）、租户 workspaceId 或原始 HTML。
 */
export interface RawEntityEnvelope {
  readonly schemaVersion: typeof RAW_ENTITY_ENVELOPE_VERSION;
  readonly driver: ChannelDriverType;
  readonly channelSlug: string;
  readonly sourceKind: GreenFactSourceKind;
  readonly sourceUrl: string;
  readonly externalRef: string;
  readonly dedupeKey: string;
  readonly contentHash: string;
  readonly legalName: string;
  readonly nameNorm: string;
  readonly country: string | null;
  readonly domain: string | null;
  readonly website: string | null;
  readonly operatingStatus: OperatingStatus;
  readonly registryId: RawEntityRegistryId | null;
  readonly legalForm: string | null;
  readonly city: string | null;
  readonly region: string | null;
  readonly postalCode: string | null;
  readonly nace: string | null;
  readonly naceVersion: string | null;
  readonly vatId: string | null;
  readonly lei: string | null;
  readonly industry: string | null;
  readonly products: readonly string[];
  readonly keywords: readonly string[];
  readonly roleEmails: readonly string[];
  readonly switchboardPhones: readonly string[];
  readonly linkedinCompanyUrl: string | null;
  readonly attributes: Readonly<Record<string, string>>;
  readonly observedAt: string;
}

export interface RawEntityEnvelopeInput {
  readonly driver: ChannelDriverType;
  readonly channelSlug: string;
  readonly sourceKind?: GreenFactSourceKind;
  readonly sourceUrl: string;
  readonly externalRef?: string;
  readonly legalName?: string | null;
  readonly country?: string | null;
  readonly website?: string | null;
  readonly domain?: string | null;
  readonly operatingStatus?: string | null;
  readonly registryId?: { readonly scheme?: string | null; readonly regNumber?: string | null } | null;
  readonly legalForm?: string | null;
  readonly city?: string | null;
  readonly region?: string | null;
  readonly postalCode?: string | null;
  readonly nace?: string | null;
  readonly naceVersion?: string | null;
  readonly vatId?: string | null;
  readonly lei?: string | null;
  readonly industry?: string | null;
  readonly products?: readonly string[];
  readonly keywords?: readonly string[];
  readonly emails?: readonly string[];
  readonly phones?: readonly string[];
  readonly linkedinUrl?: string | null;
  readonly socialLinks?: readonly string[];
  readonly attributes?: Readonly<Record<string, unknown>> | null;
  readonly excludeDomains?: readonly string[];
  readonly rejectOnPii?: boolean;
  readonly observedAt?: string | Date;
  readonly [extraKey: string]: unknown;
}

export interface PiiViolation {
  readonly path: string;
  readonly code:
    | 'FORBIDDEN_PII_KEY'
    | 'PERSONAL_EMAIL'
    | 'PERSONAL_LINKEDIN'
    | 'INLINE_EMAIL'
    | 'INLINE_PERSONAL_LINKEDIN';
  readonly detail: string;
}

export type SanitizeEnvelopeResult =
  | {
      readonly accepted: true;
      readonly envelope: RawEntityEnvelope;
      readonly piiStrippedCount: number;
      readonly piiStrippedReasons: readonly string[];
    }
  | {
      readonly accepted: false;
      readonly reason:
        | 'MISSING_LEGAL_NAME'
        | 'INVALID_SOURCE_URL'
        | 'EXCLUDED_SELF_DOMAIN'
        | 'PII_POLICY_REJECTED';
      readonly details: string;
      readonly piiViolations?: readonly PiiViolation[];
    };

const EMAIL_TOKEN_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const EMAIL_TOKEN_TEST_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u;
const ISO2_RE = /^[A-Z]{2}$/u;

/** 严格 URL 主机/路径解析，避免不安全子串正则触发 CodeQL 告警。 */
export function isPersonalLinkedinUrl(raw: string): boolean {
  const trimmed = raw.trim().replace(/^[([<{"'`]+|[)\]>}"'`,.;:!?]+$/gu, '');
  if (!trimmed || !trimmed.includes('/')) return false;
  const candidate = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  try {
    const parsed = new URL(candidate);
    const host = parsed.hostname.toLowerCase();
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return false;
    const path = parsed.pathname.toLowerCase();
    return path.startsWith('/in/') || path.startsWith('/pub/');
  } catch {
    return false;
  }
}

function stripAngleBracketTagsLinear(raw: string): string {
  let out = '';
  let depth = 0;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i]!;
    if (ch === '<') {
      depth += 1;
      out += ' ';
    } else if (ch === '>' && depth > 0) {
      depth -= 1;
      out += ' ';
    } else if (depth === 0) {
      out += ch;
    }
  }
  return out;
}

function containsPersonalLinkedinToken(text: string): boolean {
  for (const token of text.split(/[\s,;()<>]+/u)) {
    if (token && isPersonalLinkedinUrl(token)) return true;
  }
  return false;
}

function scrubPersonalLinkedinTokens(text: string): { text: string; stripped: number } {
  let stripped = 0;
  const cleaned = text.replace(/[^\s,;()<>]+/gu, (token) => {
    if (isPersonalLinkedinUrl(token)) {
      stripped += 1;
      return ' ';
    }
    return token;
  });
  return { text: cleaned, stripped };
}

const FORBIDDEN_PII_KEYS = new Set<string>([
  'contactname',
  'contact_name',
  'contacttitle',
  'contact_title',
  'personname',
  'person_name',
  'fullname',
  'full_name',
  'firstname',
  'first_name',
  'lastname',
  'last_name',
  'personalemail',
  'personal_email',
  'personallinkedin',
  'personal_linkedin',
  'mobilephone',
  'mobile_phone',
  'homeaddress',
  'home_address',
  'workspaceid',
  'workspace_id',
  'tenantid',
  'tenant_id',
  'rawhtml',
  'raw_html',
]);

const OPERATING_STATUS_SET = new Set<OperatingStatus>([
  'active',
  'dormant',
  'liquidation',
  'dissolved',
  'unknown',
]);

const REGISTRY_SCHEME_TO_GRAPH_KEY: Readonly<Record<string, RegistryIdKey>> = Object.freeze({
  lei: 'lei',
  gb_crn: 'uk_crn',
  uk_crn: 'uk_crn',
  fr_siren: 'fr_siren',
  fr_siret: 'fr_siret',
  de_hrb: 'de_hrb',
  au_abn: 'au_abn',
  br_cnpj: 'br_cnpj',
  us_uei: 'us_uei',
  jp_cn: 'jp_cn',
  nl_kvk: 'nl_kvk',
  it_rea: 'it_rea',
  es_cif: 'es_cif',
});

export function normalizeEntityNameForKey(name: string): string {
  return name
    .normalize('NFKC')
    .replace(/\p{Script=Latin}/gu, (ch) => ch.normalize('NFD').replace(/[\u0300-\u036f]/gu, ''))
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .slice(0, 480);
}

function scrubText(raw: string | null | undefined, maxChars: number): { text: string | null; stripped: number } {
  if (typeof raw !== 'string') return { text: null, stripped: 0 };
  let stripped = 0;
  let cleaned = stripAngleBracketTagsLinear(raw);
  cleaned = cleaned.replace(EMAIL_TOKEN_RE, () => {
    stripped += 1;
    return ' ';
  });
  const linkedinScrub = scrubPersonalLinkedinTokens(cleaned);
  stripped += linkedinScrub.stripped;
  cleaned = linkedinScrub.text.replace(/\s+/gu, ' ').trim();
  return { text: cleaned ? cleaned.slice(0, maxChars).trim() : null, stripped };
}

function sanitizeSourceUrl(raw: string): string | null {
  try {
    const parsed = new URL(raw.trim());
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) return null;
    parsed.hash = '';
    return parsed.toString().slice(0, 2048);
  } catch {
    return null;
  }
}

function sanitizeWebsite(raw: string | null | undefined, domain: string | null): string | null {
  if (!raw) return domain ? `https://${domain}/` : null;
  try {
    const withScheme = /^[a-z]+:\/\//iu.test(raw.trim()) ? raw.trim() : `https://${raw.trim()}`;
    const parsed = new URL(withScheme);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    if (parsed.username || parsed.password) return null;
    parsed.protocol = 'https:';
    parsed.hash = '';
    return parsed.toString().slice(0, 2048);
  } catch {
    return domain ? `https://${domain}/` : null;
  }
}

function normalizeCountryCode(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const upper = raw.trim().toUpperCase();
  return ISO2_RE.test(upper) ? upper : null;
}

function normalizeOperatingStatus(raw: string | null | undefined): OperatingStatus {
  const norm = raw?.trim().toLowerCase() as OperatingStatus | undefined;
  return norm && OPERATING_STATUS_SET.has(norm) ? norm : 'unknown';
}

function sanitizeList(raw: readonly string[] | undefined, maxItems: number, maxLen: number): { items: string[]; stripped: number } {
  if (!Array.isArray(raw)) return { items: [], stripped: 0 };
  const items: string[] = [];
  const seen = new Set<string>();
  let stripped = 0;
  for (const entry of raw) {
    const res = scrubText(entry, maxLen);
    stripped += res.stripped;
    if (!res.text) continue;
    const key = res.text.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    items.push(res.text);
    if (items.length >= maxItems) break;
  }
  return { items, stripped };
}

function sanitizePhones(raw: readonly string[] | undefined): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const phone of raw) {
    if (typeof phone !== 'string') continue;
    const normalized = phone.replace(/[^\d+]/gu, '');
    const digits = normalized.replace(/\D/gu, '');
    if (digits.length < 7 || digits.length > 20 || seen.has(digits)) continue;
    seen.add(digits);
    out.push(normalized);
    if (out.length >= 3) break;
  }
  return out;
}

function sanitizeAttributes(
  raw: Readonly<Record<string, unknown>> | null | undefined,
): { attrs: Record<string, string>; stripped: number; violations: PiiViolation[] } {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { attrs: {}, stripped: 0, violations: [] };
  }
  const attrs: Record<string, string> = {};
  const violations: PiiViolation[] = [];
  let stripped = 0;
  let count = 0;
  for (const [key, val] of Object.entries(raw)) {
    if (FORBIDDEN_PII_KEYS.has(key.toLowerCase())) {
      stripped += 1;
      violations.push({ path: `attributes.${key}`, code: 'FORBIDDEN_PII_KEY', detail: `forbidden key ${key}` });
      continue;
    }
    if (val === null || val === undefined) continue;
    const res = scrubText(String(val), 200);
    if (res.stripped > 0) {
      stripped += res.stripped;
      violations.push({ path: `attributes.${key}`, code: 'INLINE_EMAIL', detail: 'inline PII scrubbed' });
    }
    if (!res.text) continue;
    attrs[key.slice(0, 64)] = res.text;
    count += 1;
    if (count >= 12) break;
  }
  return { attrs, stripped, violations };
}

function collectInputPiiKeys(input: RawEntityEnvelopeInput): PiiViolation[] {
  const violations: PiiViolation[] = [];
  for (const [key, value] of Object.entries(input)) {
    if (value === undefined || value === null || value === '') continue;
    if (FORBIDDEN_PII_KEYS.has(key.toLowerCase())) {
      violations.push({ path: key, code: 'FORBIDDEN_PII_KEY', detail: `forbidden key ${key}` });
    }
  }
  return violations;
}

function sanitizeLinkedinCandidates(
  primary: string | null | undefined,
  socialLinks: readonly string[] | undefined,
): { linkedinCompanyUrl: string | null; violations: PiiViolation[] } {
  const candidates = [
    ...(typeof primary === 'string' && primary.trim() ? [primary] : []),
    ...(Array.isArray(socialLinks) ? socialLinks.filter((u): u is string => typeof u === 'string' && u.trim().length > 0) : []),
  ];
  let linkedinCompanyUrl: string | null = null;
  const violations: PiiViolation[] = [];
  for (const raw of candidates) {
    const clean = sanitizeLinkedinCompanyUrl(raw);
    if (clean) {
      linkedinCompanyUrl ??= clean;
    } else if (isPersonalLinkedinUrl(raw)) {
      violations.push({ path: 'linkedinUrl', code: 'PERSONAL_LINKEDIN', detail: 'personal LinkedIn profile rejected' });
    }
  }
  return { linkedinCompanyUrl, violations };
}

function sanitizeEmailsForEnvelope(
  rawEmails: readonly string[] | undefined,
  domain: string | null,
): { roleEmails: string[]; violations: PiiViolation[] } {
  if (!Array.isArray(rawEmails)) return { roleEmails: [], violations: [] };
  const roleEmails: string[] = [];
  const violations: PiiViolation[] = [];
  const seen = new Set<string>();
  for (const raw of rawEmails) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const cleaned = raw.trim().toLowerCase();
    if (!isStrictRoleEmail(cleaned, domain ?? undefined)) {
      violations.push({ path: 'emails', code: 'PERSONAL_EMAIL', detail: 'non-role or off-domain email rejected' });
      continue;
    }
    if (seen.has(cleaned)) continue;
    seen.add(cleaned);
    roleEmails.push(cleaned);
    if (roleEmails.length >= 6) break;
  }
  return { roleEmails, violations };
}

export function computeEnvelopeContentHash(fields: {
  legalName: string;
  country: string | null;
  domain: string | null;
  operatingStatus: OperatingStatus;
  registryId: RawEntityRegistryId | null;
  legalForm: string | null;
  city: string | null;
  region: string | null;
  postalCode: string | null;
  nace: string | null;
  vatId: string | null;
  lei: string | null;
  industry: string | null;
}): string {
  return createHash('sha256').update(JSON.stringify(fields), 'utf8').digest('hex');
}

function buildDedupeKey(
  registryId: RawEntityRegistryId | null,
  domain: string | null,
  country: string | null,
  nameNorm: string,
): string {
  if (registryId) return `reg:${registryId.scheme}:${registryId.regNumber}`;
  if (domain) return `dom:${domain}`;
  const digest = createHash('sha256').update(`${country ?? 'XX'}:${nameNorm}`).digest('hex').slice(0, 24);
  return `name:${country ?? 'XX'}:${digest}`;
}

function resolveRegistryId(
  raw: RawEntityEnvelopeInput['registryId'],
): RawEntityRegistryId | null {
  const scheme = raw?.scheme?.trim().toLowerCase();
  const regNumber = raw?.regNumber?.trim().toUpperCase().replace(/\s+/gu, '');
  if (!scheme || !regNumber || regNumber.length > 64) return null;
  return { scheme, regNumber };
}

function resolveDomainField(
  rawDomain: string | null | undefined,
  rawWebsite: string | null | undefined,
  excludeDomains: readonly string[] | undefined,
): { domain: string | null; excluded: boolean } {
  const candidate = normalizeCompanyDomain(rawDomain ?? rawWebsite);
  if (!candidate || isBlockedNonCompanyDomain(candidate)) {
    return { domain: null, excluded: false };
  }
  const excludedSet = new Set((excludeDomains ?? []).map((d) => d.trim().toLowerCase().replace(/^www\./u, '')));
  if (excludedSet.has(candidate) || [...excludedSet].some((ex) => ex && candidate.endsWith(`.${ex}`))) {
    return { domain: null, excluded: true };
  }
  return { domain: candidate, excluded: false };
}

/**
 * 清洗外部原始记录为标准零 PII `RawEntityEnvelope`；若命中 `rejectOnPii` 且存在任何自然人 PII，立即拒收。
 */
export function sanitizeToRawEntityEnvelope(input: RawEntityEnvelopeInput): SanitizeEnvelopeResult {
  const sourceUrl = sanitizeSourceUrl(input.sourceUrl);
  if (!sourceUrl) {
    return { accepted: false, reason: 'INVALID_SOURCE_URL', details: 'sourceUrl must be a valid credential-free https URL' };
  }

  const piiViolations = collectInputPiiKeys(input);
  const nameScrub = scrubText(input.legalName, 300);
  if (nameScrub.stripped > 0) {
    piiViolations.push({ path: 'legalName', code: 'INLINE_EMAIL', detail: 'inline PII in legalName' });
  }
  if (!nameScrub.text || nameScrub.text.length < 2) {
    return { accepted: false, reason: 'MISSING_LEGAL_NAME', details: 'legalName is missing or too short' };
  }

  const domainRes = resolveDomainField(input.domain, input.website, input.excludeDomains);
  const registryId = resolveRegistryId(input.registryId);
  if (domainRes.excluded && !registryId) {
    return { accepted: false, reason: 'EXCLUDED_SELF_DOMAIN', details: 'record points only to excluded directory host' };
  }

  const emailRes = sanitizeEmailsForEnvelope(input.emails, domainRes.domain);
  piiViolations.push(...emailRes.violations);

  const linkedinRes = sanitizeLinkedinCandidates(input.linkedinUrl, input.socialLinks);
  const linkedinCompanyUrl = linkedinRes.linkedinCompanyUrl;
  piiViolations.push(...linkedinRes.violations);

  const industryRes = scrubText(input.industry, 200);
  const cityRes = scrubText(input.city, 120);
  const regionRes = scrubText(input.region, 120);
  const legalFormRes = scrubText(input.legalForm, 80);
  const productsRes = sanitizeList(input.products, 20, 80);
  const keywordsRes = sanitizeList(input.keywords, 20, 80);
  const attrsRes = sanitizeAttributes(input.attributes);
  const textPiiCount =
    industryRes.stripped + cityRes.stripped + regionRes.stripped + legalFormRes.stripped +
    productsRes.stripped + keywordsRes.stripped;
  if (textPiiCount > 0) {
    piiViolations.push({ path: 'textFields', code: 'INLINE_EMAIL', detail: `inline PII tokens scrubbed (${textPiiCount})` });
  }
  piiViolations.push(...attrsRes.violations);

  if (input.rejectOnPii && piiViolations.length > 0) {
    return {
      accepted: false,
      reason: 'PII_POLICY_REJECTED',
      details: `rejected due to ${piiViolations.length} PII violation(s)`,
      piiViolations,
    };
  }

  const country = normalizeCountryCode(input.country);
  const operatingStatus = normalizeOperatingStatus(input.operatingStatus);
  const nameNorm = normalizeEntityNameForKey(nameScrub.text);
  const dedupeKey = buildDedupeKey(registryId, domainRes.domain, country, nameNorm);
  const postalCode = scrubText(input.postalCode, 24).text;
  const nace = scrubText(input.nace, 16).text;
  const naceVersion = scrubText(input.naceVersion, 16).text;
  const vatId = scrubText(input.vatId, 32).text?.toUpperCase() ?? null;
  const lei = scrubText(input.lei, 20).text?.toUpperCase() ?? null;
  const contentHash = computeEnvelopeContentHash({
    legalName: nameScrub.text,
    country,
    domain: domainRes.domain,
    operatingStatus,
    registryId,
    legalForm: legalFormRes.text,
    city: cityRes.text,
    region: regionRes.text,
    postalCode,
    nace,
    vatId,
    lei,
    industry: industryRes.text,
  });
  const observedAt =
    input.observedAt instanceof Date
      ? input.observedAt.toISOString()
      : typeof input.observedAt === 'string' && Number.isFinite(Date.parse(input.observedAt))
        ? new Date(input.observedAt).toISOString()
        : new Date().toISOString();

  const envelope: RawEntityEnvelope = {
    schemaVersion: RAW_ENTITY_ENVELOPE_VERSION,
    driver: input.driver,
    channelSlug: input.channelSlug,
    sourceKind: input.sourceKind ?? 'public_directory',
    sourceUrl,
    externalRef: (input.externalRef?.trim() || dedupeKey).slice(0, 200),
    dedupeKey,
    contentHash,
    legalName: nameScrub.text,
    nameNorm,
    country,
    domain: domainRes.domain,
    website: sanitizeWebsite(input.website, domainRes.domain),
    operatingStatus,
    registryId,
    legalForm: legalFormRes.text,
    city: cityRes.text,
    region: regionRes.text,
    postalCode,
    nace,
    naceVersion,
    vatId,
    lei,
    industry: industryRes.text,
    products: productsRes.items,
    keywords: keywordsRes.items,
    roleEmails: emailRes.roleEmails,
    switchboardPhones: sanitizePhones(input.phones),
    linkedinCompanyUrl,
    attributes: attrsRes.attrs,
    observedAt,
  };

  return {
    accepted: true,
    envelope,
    piiStrippedCount: piiViolations.length,
    piiStrippedReasons: piiViolations.map((v) => `${v.code}:${v.path}`),
  };
}

/** 递归扫描任意记录/信封是否残留自然人 PII（PROBE 门禁与写前硬断言共用）。 */
export function inspectEnvelopeForPii(value: unknown, path = 'root', out: PiiViolation[] = []): PiiViolation[] {
  if (typeof value === 'string') {
    if (containsPersonalLinkedinToken(value)) {
      out.push({ path, code: 'INLINE_PERSONAL_LINKEDIN', detail: 'personal LinkedIn URL detected' });
    }
    const emails = value.match(EMAIL_TOKEN_RE) ?? [];
    for (const email of emails) {
      if (!isStrictRoleEmail(email)) {
        out.push({ path, code: 'PERSONAL_EMAIL', detail: 'personal or webmail address detected' });
      }
    }
    return out;
  }
  if (!value || typeof value !== 'object') return out;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => inspectEnvelopeForPii(item, `${path}[${idx}]`, out));
    return out;
  }
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (FORBIDDEN_PII_KEYS.has(key.toLowerCase()) && nested !== undefined && nested !== null && nested !== '') {
      out.push({ path: `${path}.${key}`, code: 'FORBIDDEN_PII_KEY', detail: `forbidden PII key ${key}` });
      continue;
    }
    inspectEnvelopeForPii(nested, `${path}.${key}`, out);
  }
  return out;
}

export function assertRawEntityEnvelopeClean(envelope: RawEntityEnvelope): void {
  if (envelope.schemaVersion !== RAW_ENTITY_ENVELOPE_VERSION) {
    throw new Error('RAW_ENTITY_ENVELOPE_INVALID_VERSION');
  }
  const violations = inspectEnvelopeForPii(envelope);
  if (violations.length > 0) {
    throw new Error(`RAW_ENTITY_ENVELOPE_PII_VIOLATION:${violations[0]!.code}:${violations[0]!.path}`);
  }
  for (const email of envelope.roleEmails) {
    if (!isStrictRoleEmail(email, envelope.domain ?? undefined)) {
      throw new Error('RAW_ENTITY_ENVELOPE_NON_ROLE_EMAIL');
    }
  }
  if (EMAIL_TOKEN_TEST_RE.test(envelope.legalName)) {
    throw new Error('RAW_ENTITY_ENVELOPE_INLINE_EMAIL_IN_NAME');
  }
}

/** 将带有效企业域名的 `RawEntityEnvelope` 映射为七层平台图谱（`platform_shared.company_fact`）入库输入。 */
export function envelopeToEntityGraphInput(envelope: RawEntityEnvelope): EntityGraphSanitizeInput | null {
  assertRawEntityEnvelopeClean(envelope);
  if (!envelope.domain) return null;
  const registryIds: Record<string, string> = {};
  if (envelope.registryId) {
    const mappedKey = REGISTRY_SCHEME_TO_GRAPH_KEY[envelope.registryId.scheme] ?? 'other_corporate_id';
    registryIds[mappedKey] = envelope.registryId.regNumber;
  }
  if (envelope.vatId) registryIds.eu_vat = envelope.vatId;
  if (envelope.lei) registryIds.lei = envelope.lei;
  const locations = [envelope.city, envelope.region].filter((v): v is string => Boolean(v));
  return {
    domain: envelope.domain,
    homepageUrl: envelope.website ?? `https://${envelope.domain}/`,
    legalName: envelope.legalName,
    country: envelope.country,
    operatingStatus: envelope.operatingStatus,
    registryIds,
    locations,
    websiteSummary: envelope.industry ? `${envelope.legalName} — ${envelope.industry}` : envelope.legalName,
    productCategories: [...envelope.products, ...envelope.keywords].slice(0, 12),
    roleEmails: envelope.roleEmails,
    switchboardPhones: envelope.switchboardPhones,
    linkedinCompanyUrl: envelope.linkedinCompanyUrl,
    sourceKind: envelope.sourceKind,
    lastVerifiedAt: envelope.observedAt,
  };
}

export interface RegistryEntityProjection {
  readonly scheme: string;
  readonly regNumber: string;
  readonly country: string;
  readonly name: string;
  readonly nameNorm: string;
  readonly legalForm: string | null;
  readonly status: 'ACTIVE' | 'DISSOLVED' | 'INSOLVENT' | 'UNKNOWN';
  readonly city: string | null;
  readonly region: string | null;
  readonly postalCode: string | null;
  readonly nace: string | null;
  readonly naceVersion: string | null;
  readonly vatId: string | null;
  readonly lei: string | null;
  readonly website: string | null;
  readonly contentHash: string;
  readonly attributes: Readonly<Record<string, string>> | null;
}

/** 将带注册号的 `RawEntityEnvelope` 投影为 `registry_entity` 写库记录。 */
export function envelopeToRegistryEntityRecord(envelope: RawEntityEnvelope): RegistryEntityProjection | null {
  assertRawEntityEnvelopeClean(envelope);
  if (!envelope.registryId || !envelope.country) return null;
  const statusMap: Record<OperatingStatus, RegistryEntityProjection['status']> = {
    active: 'ACTIVE',
    dissolved: 'DISSOLVED',
    liquidation: 'INSOLVENT',
    dormant: 'UNKNOWN',
    unknown: 'UNKNOWN',
  };
  return {
    scheme: envelope.registryId.scheme,
    regNumber: envelope.registryId.regNumber,
    country: envelope.country,
    name: envelope.legalName.slice(0, 500),
    nameNorm: envelope.nameNorm.slice(0, 500),
    legalForm: envelope.legalForm,
    status: statusMap[envelope.operatingStatus],
    city: envelope.city,
    region: envelope.region,
    postalCode: envelope.postalCode,
    nace: envelope.nace,
    naceVersion: envelope.naceVersion,
    vatId: envelope.vatId,
    lei: envelope.lei,
    website: envelope.website,
    contentHash: envelope.contentHash,
    attributes: Object.keys(envelope.attributes).length > 0 ? envelope.attributes : null,
  };
}
