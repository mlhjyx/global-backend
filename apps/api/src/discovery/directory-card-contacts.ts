import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { decryptPii, encryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from './contact-classifier';
import { companyChannelKey, contactRowKey, frozenBinding } from './contact-freeze';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import type { DirectoryCardTrace } from './directory-card-evidence';
import type { DirectoryPageReceipt } from './directory-page-receipts';
import type { RawResultDisposition } from './discovery-provider-result-diagnostics';
import { companyIdentity, normalizeCompanyName, normalizeDomain } from './identity';
import { blockedIdentityTargets, loadCompanyPeople, similarNames } from './person-binding';
import { personNameKeyVariants } from './person-name';
import type { DiscoveryProviderResultItem, ProviderCompanyRecord } from './provider-contract';
import { isJunkContactCandidate, isPlaceholderContact } from './providers/contact-quality-filter';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { canonicalizeSuppressionValue, canonicalizeSuppressionValues } from './suppression-value';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';

export const MAX_DIRECTORY_CARD_CONTACTS = 50;
export const MAX_DIRECTORY_CARD_CHANNELS = 50;
export const MAX_DIRECTORY_CARD_CIPHERTEXT_BYTES = 65_536;

export interface DirectoryCardContact {
  fullName: string;
  title?: string;
  email?: string;
  phone?: string;
  identityReview?: 'PENDING';
}

export interface DirectoryCardChannel {
  channel: 'email' | 'phone';
  value: string;
}

export interface DirectoryCardContactsPayload {
  contacts: DirectoryCardContact[];
  channels: DirectoryCardChannel[];
}

export interface SecretariatContactExclusions {
  readonly domains: ReadonlySet<string>;
  readonly phoneDigits: ReadonlySet<string>;
}

export interface ExtractDirectoryCardContactsOptions {
  node: Element;
  pageUrl: string;
  owned: (el: Element) => boolean;
  ownedElements?: readonly Element[];
  ownedAnchors?: readonly Element[];
  companyName: string;
  companyNorm?: string;
  nameSource?: Element;
  secretariat?: SecretariatContactExclusions;
  tableHeadersCache?: WeakMap<Element, readonly string[]>;
}

export interface ExtractedDirectoryCardContactsResult {
  contacts: DirectoryCardContact[];
  channels: DirectoryCardChannel[];
  detailUrl?: string;
  phoneCountryHint?: string;
  ownedElements?: readonly Element[];
  rejection?: 'detail.contact_cap_exceeded' | 'detail.channel_cap_exceeded';
}

// Mirrors raw_source_text_secret_safe_v2 for detail_url plaintext safety.
const SQL_EMAIL_GUARD = /[\p{L}\p{Nd}._%+-]+@[\p{L}\p{Nd}-]+(?:\.[\p{L}\p{Nd}-]+)*\.\p{L}{2,}/iu;
const SQL_SECRET_WORD_GUARD = new RegExp(
  '(?:^|[^\\p{L}\\p{Nd}])(?:bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd' +
    '|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe' +
    '|john smith|alice van smith)(?:$|[^\\p{L}\\p{Nd}])',
  'iu',
);
const SQL_SK_TOKEN_GUARD = /(?:^|[^\p{L}\p{Nd}])sk-[a-z0-9_-]{6,}/iu;

const WORD_CHARS = String.raw`\p{Script=Latin}\p{M}\p{N}`;
const APOSTROPHES = String.raw`\u0027\u2019\u02BC\u00B4\u2018\u0060\uFF07`;
const FORMAT = String.raw`\p{Cf}*`;
// Negative lookahead prevents truncating an email whose top-level domain has fewer than 2 letters.
const STRICT_EMAIL_RE = new RegExp(
  String.raw`(?<![${WORD_CHARS}._%+-]${FORMAT})(?<![${WORD_CHARS}]${FORMAT}[${APOSTROPHES}]${FORMAT})` +
    String.raw`([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])`,
  'gu',
);
const ASSET_OR_BAD_EMAIL_RE = /\.(?:png|jpe?g|gif|svg|webp|css|js|pdf|eps|ico)$|^[0-9.]+@|%[0-9a-f]{2}|^\./iu;

const PHONE_SHAPE_RE = /^\+?[0-9()/ -]{5,32}$/u;

const PERSON_LABEL_RE =
  /^(?:contact(?:\s*(?:person|name))?|representative|key\s*contact|member\s*representative|primary\s*contact|ansprechpartner(?:in)?(?:\s*\/\s*kontakt)?|kontaktperson|contato|respons[áa]vel|representante|contactpersoon|vertegenwoordiger|yetkili(?:\s*kişi)?|iletişim\s*kişisi|temsilci|nom\s*du\s*contact|interlocuteur|referente|persona\s*de\s*contacto)\s*[:\-–—]?$/iu;

const ROLE_LABEL_RE =
  /^(?:(?:job\s*)?title|role|position|designation|funktion|position\s*\/\s*funktion|cargo|fun[çc][ãa]o|functie|poste|fonction|g[öo]rev(?:i)?|[üu]nvan(?:[ıi])?|pozisyon|ruolo)\s*[:\-–—]?$/iu;

const EMAIL_LABEL_RE =
  /^(?:e-?mail(?:\s*address)?|mail|correo(?:\s*electr[óo]nico)?|courriel|e-?posta|emailadres)\s*[:\-–—]?$/iu;

const PHONE_LABEL_RE =
  /^(?:phone(?:\s*(?:number|no\.?))?|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?(?:[ée]phone)?|direct(?:\s*dial)?|switchboard|mobil(?:e)?|cell|gsm|cep(?:\s*tel(?:efonu)?)?|santral|fone)\s*[:\-–—]?$/iu;

const FAX_LABEL_RE = /^(?:fax|telefax|faks|belgege[çc]er|facsimile)\b/iu;
const INLINE_PERSON_LINE_RE =
  /(?:^|[\n;|•])[^\S\n]*(?:contact(?:\s*(?:person|name))?|representative|key\s*contact|member\s*representative|primary\s*contact|ansprechpartner(?:in)?(?:\s*\/\s*kontakt)?|kontaktperson|contato|respons[áa]vel|representante|contactpersoon|vertegenwoordiger|yetk[iİı]l[iİı](?:\s*ki[şs][iİı])?|[iİı]leti[şs][iİı]m\s*ki[şs][iİı]s[iİı]|tems[iİı]lc[iİı]|nom\s*du\s*contact|[iİı]nterlocuteur|referente|persona\s*de\s*contacto)\s*[:\-–—]\s*([^\n<;|•]{3,100})/giu;
const INLINE_PHONE_LINE_RE =
  /(?:^|[\n;|•])[^\S\n]*(?:phone(?:\s*(?:number|no\.?))?|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?(?:[ée]phone)?|gsm|cep(?:\s*tel(?:efonu)?)?|mob[iİı]l(?:e)?|switchboard|santral|fone)\s*[:.\-–—]\s*([^\n<;|•]{5,64})/giu;
const INLINE_EMAIL_LINE_RE =
  /(?:^|[\n;|•])[^\S\n]*(?:e-?mail(?:\s*address)?|mail|e-?posta|correo|courriel)\s*[:.\-–—]\s*([^\n<;|•]{5,120})/giu;

const HONORIFIC_PREFIX_RE =
  /^(?:(?:univ\.?\s*-\s*prof\.?|univ\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?|\s*[öo]ğr\.?\s*[üu]yesi)?|med\.?|habil\.?|do[çc]\.?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing|volksw|phys|chem|math|inf)\.?(?:\s*\((?:fh|tu|th)\))?|dipl\.?(?:\s*\((?:fh|tu|th)\))?|y[üu]k\.?|m[üu]h\.?|av\.?|avukat|ing\.?|eng\.?|arq\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|sn\.?|say[ıi]n|sr\.?|sra\.?|ir\.?|drs\.?|mag\.?|dkfm\.?|m\.?sc\.?|b\.?sc\.?|mba)\s+){1,6}/iu;
const HONORIFIC_SUFFIX_RE =
  /(?:[,\s]+(?:m\.?sc\.?|b\.?sc\.?|mba|ph\.?d\.?|ll\.?m\.?|meng|beng|ceng|fiet|fimmm)){1,5}$/iu;
const PURE_HONORIFIC_RE =
  /^(?:prof\.?|dr\.?|ing\.?|dipl\.?-?ing\.?|av\.?|avukat|m[üu]h\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|sn\.?|say[ıi]n|sr\.?|sra\.?|m\.?sc\.?|b\.?sc\.?|mba)$/iu;

const CORPORATE_LEGAL_TOKEN_RE =
  /\b(?:gmbh|mbh|ag|kg|ohg|ug|e\.?\s?v\.?|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|b\.?\s?v\.?|n\.?\s?v\.?|s\.?\s?a\.?|s\.?\s?r\.?\s?l\.?|s\.?\s?p\.?\s?a\.?|sas|sarl|ltda\.?|eireli|a\.?\s?ş\.?|ltd\.?\s*şti\.?|şti\.?|pty|sdn|bhd)\b/iu;

const INLINE_ROLE_TAIL_RE =
  /\s+\(?(CEO|CFO|CTO|COO|CMO|CIO|CSO|Managing\s+Director|Geschäftsführer(?:in)?|Vorstand|Inhaber(?:in)?|Partner|Founder|President|Director)\)?$/iu;

const NON_NAME_EMAIL_WORDS = new Set([
  'info', 'sales', 'contact', 'contato', 'contacto', 'contatto', 'kontakt', 'iletisim', 'center', 'centre',
  'service', 'services', 'support', 'suporte', 'soporte', 'destek', 'marketing', 'mkt', 'comercial',
  'commercial', 'vendas', 'ventas', 'ventes', 'vendite', 'vertrieb', 'verkauf', 'einkauf', 'procurement',
  'purchasing', 'compras', 'achats', 'acquisti', 'satis', 'atendimento', 'corporativo', 'corporate',
  'kurumsal', 'recrutamento', 'selecao', 'recruitment', 'careers', 'jobs', 'hr', 'rh', 'personal',
  'comunicacao', 'communication', 'communications', 'presse', 'press', 'media', 'pr', 'consultoria',
  'consulting', 'advisory', 'adm', 'admin', 'administration', 'administracao', 'verwaltung', 'office',
  'bureau', 'zentrale', 'central', 'headquarters', 'hq', 'team', 'equipe', 'quotations', 'quotes',
  'orcamento', 'anfrage', 'enquiries', 'inquiries', 'enquiry', 'inquiry', 'orders', 'accounts',
  'accounting', 'billing', 'finance', 'finanzen', 'financeiro', 'muhasebe', 'treasury', 'legal',
  'juridico', 'compliance', 'privacy', 'datenschutz', 'secretariat', 'sekretariat', 'secretary',
  'general', 'geral', 'allgemein', 'post', 'mail', 'postmaster', 'webmaster', 'noreply', 'auto',
  'system', 'portal', 'member', 'members', 'membership', 'associado', 'associados', 'partner',
  'partners', 'parceiros', 'customer', 'customers', 'customercare', 'customerservice', 'client',
  'clients', 'cliente', 'engineering', 'engenharia', 'tech', 'technical', 'technology', 'technologies',
  'solutions', 'systems', 'group', 'grupo', 'global', 'international', 'worldwide', 'holding', 'holdings',
  'industrial', 'industries', 'manufacturing', 'logistics', 'export', 'import', 'trade', 'trading',
  'projects', 'project', 'projeto', 'projetos', 'institute', 'institut', 'instituto', 'university',
  'academy', 'foundation', 'association', 'federation', 'council', 'society', 'network', 'cluster',
  'alliance', 'chamber', 'agency', 'authority', 'board', 'ministry', 'department', 'division', 'unit',
  'branch', 'filial', 'matriz', 'factory', 'works', 'latam', 'emea', 'apac', 'nordics', 'benelux',
  'dach', 'iberia', 'europe', 'europa', 'asia', 'africa', 'america', 'americas',
  'ceo', 'cfo', 'cto', 'coo', 'cmo', 'cio', 'md', 'vp', 'director', 'diretor', 'diretora', 'direktion',
  'president', 'presidente', 'manager', 'gerente', 'gestor', 'head', 'chief', 'lead', 'leader', 'leitung',
  'geschaeftsfuehrung', 'geschaeftsleitung', 'vorstand', 'operations', 'operacoes', 'produccion',
  'producao', 'production', 'quality', 'qualidade', 'safety', 'sustainability', 'sustentabilidade',
  'research', 'innovation', 'digital', 'software', 'hardware', 'data', 'cloud', 'security',
  'bilgi', 'teknik', 'fabrika', 'merkez', 'ihracat', 'ithalat',
]);

const TWO_LETTER_CODES = new Set([
  'uk', 'gb', 'au', 'eu', 'us', 'de', 'br', 'es', 'pt', 'fr', 'it', 'nl', 'be', 'at', 'ch', 'tr',
  'ca', 'ie', 'pl', 'se', 'no', 'dk', 'fi', 'cz', 'hu', 'ro', 'gr', 'bg', 'hr', 'sk', 'si', 'lt',
  'lv', 'ee', 'lu', 'mt', 'cy', 'sg', 'my', 'tw', 'cn', 'jp', 'kr', 'in', 'za', 'nz', 'mx', 'ar',
  'cl', 'co', 'pe', 'ae', 'sa', 'il', 'ua', 'ru', 'hk', 'id', 'th', 'vn', 'ph',
  'sp', 'rj', 'mg', 'rs', 'pr', 'sc', 'ba', 'ce', 'go', 'df', 'mt', 'ms', 'pa', 'am', 'ma', 'pb',
  'rn', 'al', 'pi', 'ro', 'to', 'ac', 'ap', 'rr', 'nsw', 'vic', 'qld', 'wa', 'nt', 'tas', 'act',
  'on', 'qc', 'bc', 'ab', 'mb', 'ns', 'nb', 'inc', 'ltd', 'plc', 'llc', 'ag', 'kg', 'bv', 'nv',
  'sl', 'oy', 'as', 'aps', 'pty',
]);

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.uk', 'hotmail.com.br', 'outlook.com',
  'live.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.com.br', 'icloud.com', 'me.com', 'uol.com.br',
  'bol.com.br', 'terra.com.br', 'globo.com', 'ig.com.br', 'gmx.de', 'gmx.net', 'web.de', 't-online.de',
]);

const DIAL_CODE_COUNTRY: ReadonlyArray<readonly [string, string]> = [
  ['353', 'IE'], ['886', 'TW'],
  ['90', 'TR'], ['49', 'DE'], ['44', 'GB'], ['39', 'IT'], ['31', 'NL'], ['32', 'BE'],
  ['33', 'FR'], ['34', 'ES'], ['43', 'AT'], ['41', 'CH'], ['61', 'AU'], ['55', 'BR'],
  ['65', 'SG'], ['60', 'MY'], ['48', 'PL'], ['46', 'SE'], ['47', 'NO'], ['45', 'DK'],
];

function canonicalJsonForDigest(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonForDigest).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonForDigest(record[k])}`).join(',')}}`;
}

/** Exact TypeScript mirror of SQL public.directory_card_detail_digest_v1. */
export function computeDirectoryCardDetailDigest(input: {
  cardKey: string;
  detailUrl?: string | null;
  addressJson?: DirectoryAddress | null;
  contactsCiphertext?: string | null;
  contactCount: number;
  channelCount: number;
}): string {
  const canonical = canonicalJsonForDigest([
    input.cardKey,
    input.detailUrl ?? null,
    input.addressJson ?? null,
    input.contactsCiphertext ?? null,
    input.contactCount,
    input.channelCount,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export function encryptDirectoryCardContacts(
  payload: DirectoryCardContactsPayload,
  workspaceId: string,
): string {
  return encryptPii(JSON.stringify(payload), {
    workspaceId,
    purpose: PII_PURPOSE.DIRECTORY_CARD_DETAIL_CONTACTS,
    deterministic: false,
  });
}

export function decryptDirectoryCardContacts(
  ciphertext: string,
  workspaceId: string,
): DirectoryCardContactsPayload {
  const raw = decryptPii(ciphertext, {
    workspaceId,
    purpose: PII_PURPOSE.DIRECTORY_CARD_DETAIL_CONTACTS,
    allowLegacyPlaintext: false,
  });
  const parsed = JSON.parse(raw) as DirectoryCardContactsPayload;
  return {
    contacts: Array.isArray(parsed.contacts) ? parsed.contacts : [],
    channels: Array.isArray(parsed.channels) ? parsed.channels : [],
  };
}

/**
 * Strict allowlist of pure member-record identifier query parameter names.
 * All session, auth, signature, tracking, or arbitrary parameters (token, sid, X-Amz-*,
 * key, auth, signature, expires, jwt, nonce, code, utm_*, etc.) are stripped so credentials
 * and ephemeral tokens can never be persisted in plaintext.
 */
const ALLOWED_DETAIL_QUERY_KEYS = new Set([
  'id', 'member', 'member_id', 'memberid', 'company', 'company_id', 'companyid',
  'firm', 'org', 'organisation', 'organization', 'slug', 'p', 'page_id', 'post_id',
  'uid', 'cid', 'mid',
]);
const SAFE_DETAIL_QUERY_VALUE_RE = /^(?:[1-9]\d{0,9}|[A-Za-z0-9][A-Za-z0-9_-]{1,79})$/u;
const HEX_OR_JWT_VALUE_RE = /^(?:[0-9a-f]{16,}|eyJ[A-Za-z0-9_-]{5,})$/iu;
const GENERIC_DETAIL_ENDPOINT_PATH_RE =
  /^(?:.*\/)?(?:profile|member|members|detail|details|view|show|item|company|directory|index)(?:\.(?:php|aspx?|jsp|html?))?\/?$/iu;

/** Exact TypeScript mirror of SQL directory_detail_url_same_site_v1 + query-parameter allowlist + plaintext checks. */
export function validateDirectoryDetailUrl(detailRaw: string | undefined, pageUrl: string): string | undefined {
  if (!detailRaw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(detailRaw, pageUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return undefined;
  parsed.hash = '';

  const hadOriginalQuery = parsed.search.length > 1;
  if (hadOriginalQuery) {
    const keptEntries: Array<[string, string]> = [];
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const keyLower = rawKey.trim().toLowerCase();
      const val = rawVal.trim();
      if (!ALLOWED_DETAIL_QUERY_KEYS.has(keyLower)) continue;
      if (!SAFE_DETAIL_QUERY_VALUE_RE.test(val) || HEX_OR_JWT_VALUE_RE.test(val)) continue;
      keptEntries.push([rawKey.trim(), val]);
      if (keptEntries.length >= 2) break;
    }
    parsed.search = '';
    for (const [k, v] of keptEntries) {
      parsed.searchParams.append(k, v);
    }
    if (keptEntries.length === 0 && GENERIC_DETAIL_ENDPOINT_PATH_RE.test(parsed.pathname)) {
      return undefined;
    }
  }

  const detail = parsed.toString();
  const detailHostMatch = /^https:\/\/([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?:\/|\?|$)/u.exec(detail);
  const pageHostMatch = /^https:\/\/([A-Za-z0-9.-]+)(?::443)?(?:\/|\?|$)/u.exec(pageUrl);
  if (!detailHostMatch || !pageHostMatch) return undefined;
  const detailHost = detailHostMatch[1]!;
  const pageBase = pageHostMatch[1]!.toLowerCase().replace(/^www\./u, '');
  if (!pageBase.includes('.')) return undefined;
  const sameSite =
    detailHost.replace(/^www\./u, '') === pageBase ||
    detailHost.endsWith('.' + pageBase);
  if (!sameSite) return undefined;
  if (parsed.pathname === '/' && !parsed.search) return undefined;
  const pageParsed = URL.parse(pageUrl);
  if (pageParsed && parsed.origin === pageParsed.origin && parsed.pathname.replace(/\/$/u, '') === pageParsed.pathname.replace(/\/$/u, '') && parsed.search === pageParsed.search) {
    return undefined;
  }
  if (detail.normalize('NFKC') !== detail) return undefined;
  const byteLen = Buffer.byteLength(detail, 'utf8');
  if (byteLen < 9 || byteLen > 2048) return undefined;
  if (/[\s\p{Cc}#@]/u.test(detail) || /%(?:25|40)/iu.test(detail)) return undefined;
  if (SQL_SECRET_WORD_GUARD.test(detail) || (/sk-/iu.test(detail) && SQL_SK_TOKEN_GUARD.test(detail)) || (detail.includes('@') && SQL_EMAIL_GUARD.test(detail))) {
    return undefined;
  }
  return detail;
}

function foldLabelForMatch(raw: string): string {
  if (!/[^\x20-\x7e]/u.test(raw)) return raw;
  return raw
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i');
}

function foldAsciiForms(value: string): string[] {
  // Fast ASCII path when input contains only printable ASCII characters
  if (!/[^\x20-\x7e]/u.test(value)) {
    const clean = value.toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
    return clean ? [clean] : [];
  }
  const base = value
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/ø/gu, 'o')
    .replace(/Ø/gu, 'o')
    .replace(/æ/gu, 'ae')
    .replace(/Æ/gu, 'ae')
    .replace(/ł/gu, 'l')
    .replace(/Ł/gu, 'l')
    .toLowerCase();
  const stripped = base
    .replace(/ß/gu, 's')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  const strippedKeepSharpS = base
    .replace(/ß/gu, 'ss')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  const german = base
    .replace(/ß/gu, 'ss')
    .replace(/ä/gu, 'ae')
    .replace(/ö/gu, 'oe')
    .replace(/ü/gu, 'ue')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  return [...new Set([strippedKeepSharpS, german, stripped].filter(Boolean))];
}

function phoneComparisonDigits(raw: string): string[] {
  const digits = raw.replace(/\D/gu, '');
  if (digits.length < 6) return [];
  const keys = new Set<string>([digits]);
  // Normalize +CC (0) XXX vs 0XXX vs +CC XXX via trailing 9 digits when >= 9 digits
  if (digits.length >= 9) keys.add('tail9:' + digits.slice(-9));
  return [...keys];
}

export function extractSecretariatContactExclusions(
  elements: Iterable<Element>,
  pageUrl: string,
): SecretariatContactExclusions {
  const domains = new Set<string>();
  const phoneDigits = new Set<string>();
  const sourceDomain = normalizeDomain(pageUrl);
  if (sourceDomain) {
    domains.add(sourceDomain);
    const entry = findAssociationDirectoryByDomain(sourceDomain);
    for (const d of entry?.selfRelatedDomains ?? []) domains.add(d.toLowerCase());
  }
  const seenRoots = new Set<Element>();
  for (const el of elements) {
    const tag = el.localName;
    const isChrome =
      tag === 'footer' ||
      tag === 'header' ||
      el.getAttribute('role') === 'contentinfo' ||
      el.classList.contains('site-footer') ||
      el.classList.contains('site-header');
    if (!isChrome) continue;
    if ([...seenRoots].some((r) => r.contains(el))) continue;
    seenRoots.add(el);
    for (const a of el.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') ?? '';
      if (/^tel:/iu.test(href)) {
        for (const k of phoneComparisonDigits(href)) phoneDigits.add(k);
      }
    }
    const text = el.textContent ?? '';
    for (const m of text.matchAll(/(?:tel\.?|phone|telefon|t[ée]l\.?)\s*[:.]?\s*(\+?[\d ()\-./]{7,24}\d)/giu)) {
      for (const k of phoneComparisonDigits(m[1]!)) phoneDigits.add(k);
    }
  }
  return { domains, phoneDigits };
}

function isExcludedSecretariatEmail(email: string, secretariat?: SecretariatContactExclusions): boolean {
  if (!secretariat) return false;
  const domain = normalizeDomain(email.split('@')[1]);
  if (!domain) return true;
  for (const blocked of secretariat.domains) {
    if (domain === blocked || domain.endsWith('.' + blocked)) return true;
  }
  return false;
}

function isExcludedSecretariatPhone(phone: string, secretariat?: SecretariatContactExclusions): boolean {
  if (!secretariat || secretariat.phoneDigits.size === 0) return false;
  return phoneComparisonDigits(phone).some((k) => secretariat.phoneDigits.has(k));
}

function cleanCandidateEmail(raw: string, secretariat?: SecretariatContactExclusions): string | undefined {
  let text = raw
    .normalize('NFKC')
    .replace(/^["'\s<]+|["'\s>,.;:)]+$/gu, '')
    .replace(/^(?:mailto\s*:\s*){1,4}/iu, '')
    .split('?')[0]!
    .trim();
  if (!text || text.includes('[email') || text.includes('email-protection') || /%(?:25|40)/iu.test(text)) {
    return undefined;
  }
  try {
    if (/%[0-9a-f]{2}/iu.test(text)) text = decodeURIComponent(text);
  } catch {
    return undefined;
  }
  if (ASSET_OR_BAD_EMAIL_RE.test(text)) return undefined;
  // Require a complete 2..24 letter TLD across the full string so truncated 1-letter TLDs are rejected.
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/u.test(text)) {
    return undefined;
  }
  const canonical = canonicalizeSuppressionValue('email', text);
  if (!canonical) return undefined;
  const tld = canonical.split('.').pop() ?? '';
  if (!/^[a-z]{2,24}$/u.test(tld)) return undefined;
  if (isExcludedSecretariatEmail(canonical, secretariat)) return undefined;
  return canonical;
}

function extractEmailsFromText(text: string, secretariat?: SecretariatContactExclusions): string[] {
  if (!text.includes('@')) return [];
  if (!/\s/u.test(text)) {
    const direct = cleanCandidateEmail(text, secretariat);
    if (direct) return [direct];
  }
  const cleanedSource = text.normalize('NFKC').replace(/\[email\s*protected\]/giu, ' ');
  const out: string[] = [];
  const seen = new Set<string>();
  STRICT_EMAIL_RE.lastIndex = 0;
  for (const m of cleanedSource.matchAll(STRICT_EMAIL_RE)) {
    const email = cleanCandidateEmail(m[1]!, secretariat);
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  }
  return out;
}

interface ParsedPhoneItem {
  value: string;
  isHotline: boolean;
  isMultiLine: boolean;
  countryHint?: string;
}

function isHotlineNumber(normalizedPhone: string): boolean {
  const compact = normalizedPhone.replace(/[\s()/-]+/gu, '');
  const withoutPlus = compact.replace(/^(?:\+\d{1,3}|00\d{1,3})/u, '0');
  if (/^(?:0?444\d{4}|444\d{4})$/u.test(withoutPlus) || /^(?:\+90|0090)?0?444\d{4}$/u.test(compact)) return true;
  if (/^0850\d{6,8}$/u.test(withoutPlus) || /^(?:\+90|0090)0?850\d{6,8}$/u.test(compact)) return true;
  if (/^0800\d{5,9}$/u.test(withoutPlus) || /^(?:\+\d{1,3}|00\d{1,3})0?800\d{5,9}$/u.test(compact)) return true;
  if (/^(?:1800|1300)\d{6}$/u.test(compact) || /^13\d{4}$/u.test(compact)) return true;
  return false;
}

function detectDialCodeCountry(normalizedPhone: string): string | undefined {
  const m = /^(?:\+|00)\s*([1-9]\d{0,2})/u.exec(normalizedPhone.replace(/[\s()-]+/gu, ''));
  if (!m) return undefined;
  const digits = m[1]!;
  for (const [code, iso] of DIAL_CODE_COUNTRY) {
    if (digits.startsWith(code)) return iso;
  }
  return undefined;
}

function parseSinglePhoneCandidate(
  raw: string,
  allowSixDigitHotline: boolean,
  secretariat?: SecretariatContactExclusions,
): ParsedPhoneItem | undefined {
  let text = raw
    .normalize('NFKC')
    .replace(/^["'\s]+|["'\s.,;:]+$/gu, '')
    .replace(/^(?:tel|callto)\s*:\s*/iu, '');
  try {
    if (/%[0-9a-f]{2}/iu.test(text)) text = decodeURIComponent(text);
  } catch {
    // ignore malformed URI sequence
  }
  // Strip leading phone label if present
  text = text.replace(/^(?:phone|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?|gsm|cep|mobil(?:e)?|fone)\s*[:.\-–—]?\s*/iu, '').trim();
  // Cut off if Fax or Email starts on the same line
  text = text.split(/\b(?:fax|telefax|faks|e-?mail|e-?posta|web(?:site)?)\b/iu)[0]!.trim();
  if (text.length > 160) return undefined;

  let isMultiLine = /\b(?:pbx|\d+\s*hat)\b/iu.test(text);
  text = text
    .replace(/\(\s*(?:pbx|\d+\s*hat)\s*\)/giu, '')
    .replace(/\b(?:pbx|\d+\s*hat)\b/giu, '')
    .replace(/[,;\s]+(?:ext\.?|extension|durchwahl|dw|dahili|interno|ramal|#)\s*[:.-]?\s*\d{1,6}\s*$/iu, '')
    .trim();

  // Detect consecutive 2-digit switchboard line suffixes (e.g. "... 67 - 68" or "... 67 / 68")
  const rangeMatch = /^(.*?\b(\d{2}))(?:\s*[-/]\s*(\d{2})){1,6}\s*$/u.exec(text);
  if (rangeMatch) {
    const d1 = Number(rangeMatch[2]);
    const d2 = Number(rangeMatch[3]);
    if (d2 === d1 + 1 || (text.includes('/') && rangeMatch[1]!.replace(/\D/gu, '').length >= 10)) {
      isMultiLine = true;
      text = rangeMatch[1]!.trim();
    }
  }

  // Normalize punctuation to match PHONE_SHAPE (/^\+?[0-9()/ -]{5,32}$/u)
  text = text
    .replace(/[–—.]/gu, ' ')
    .replace(/(?!^\+)\+/gu, ' ')
    .replace(/[^\d+()/ -]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[()/ -]+|[()/ -]+$/gu, '')
    .trim();
  if (!text || text.length < 5 || text.length > 32) return undefined;
  if (!PHONE_SHAPE_RE.test(text)) return undefined;

  const rawDigits = text.replace(/\D/gu, '');
  // Effective E.164 digit count strips redundant "(0)" after international prefix (+49 (0) ... / 0049 (0) ...)
  const effectiveDigits = text
    .replace(/^(?:\+|00)\s*\d{1,3}\s*\(0\)/u, (m) => m.replace('(0)', ''))
    .replace(/\D/gu, '');

  const isSixDigitAu = allowSixDigitHotline && /^13\d{4}$/u.test(rawDigits);
  if (!isSixDigitAu && (effectiveDigits.length < 7 || effectiveDigits.length > 15)) {
    return undefined;
  }
  if (isExcludedSecretariatPhone(text, secretariat)) return undefined;

  return {
    value: text,
    isHotline: isHotlineNumber(text),
    isMultiLine,
    countryHint: detectDialCodeCountry(text),
  };
}

function parsePhoneField(
  rawField: string,
  allowSixDigitHotline: boolean,
  secretariat?: SecretariatContactExclusions,
): ParsedPhoneItem[] {
  // Split on ";" or "|" or "/" ONLY when both sides have >= 7 digits (two full phone numbers in one field)
  const parts = rawField.split(/\s*[;|]\s*|\s+\/\s+|(?<=\d{3})\s*\/\s*(?=\+?\d[\d ()-]{6})/u).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => p.replace(/\D/gu, '').length >= 7)) {
    const parsed = parts
      .map((p) => parseSinglePhoneCandidate(p, allowSixDigitHotline, secretariat))
      .filter((x): x is ParsedPhoneItem => !!x);
    if (parsed.length > 1) {
      return parsed.map((item) => ({ ...item, isMultiLine: true }));
    }
  }
  const single = parseSinglePhoneCandidate(rawField, allowSixDigitHotline, secretariat);
  return single ? [single] : [];
}

function isFaxContext(el: Element, cardRoot: Element): boolean {
  for (let cur: Element | null = el; cur && cur !== cardRoot; cur = cur.parentElement) {
    const cls = (cur.getAttribute('class') ?? '').toLowerCase();
    if (cls.includes('fax')) return true;
    const tag = cur.localName;
    if (tag === 'li' || tag === 'p' || tag === 'div' || tag === 'td' || tag === 'dd') {
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if ((child.getAttribute('class') ?? '').toLowerCase().includes('fax')) return true;
      }
      const ownPrefix = (cur.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 24);
      if (FAX_LABEL_RE.test(ownPrefix)) return true;
      if (tag === 'dd' && FAX_LABEL_RE.test((cur.previousElementSibling?.textContent ?? '').trim())) return true;
      break;
    }
  }
  const prev = el.previousSibling?.textContent?.trim() ?? el.previousElementSibling?.textContent?.trim() ?? '';
  return FAX_LABEL_RE.test(prev.slice(-24).trim());
}

function stripHonorifics(raw: string): string {
  let text = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(HONORIFIC_PREFIX_RE, '').replace(HONORIFIC_SUFFIX_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  return text.replace(/^[,;:\-–—\s]+|[,;:\-–—\s]+$/gu, '').trim();
}

function cleanExplicitPersonName(
  raw: string,
  companyName: string,
  allowSoleProprietorSameName: boolean,
): { fullName: string; inlineTitle?: string } | undefined {
  let working = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!working || working.length > 120) return undefined;

  let inlineTitle: string | undefined;
  const roleTail = INLINE_ROLE_TAIL_RE.exec(working);
  if (roleTail) {
    inlineTitle = roleTail[1]!.trim();
    working = working.slice(0, roleTail.index).trim();
  }

  const stripped = stripHonorifics(working);
  if (!stripped || PURE_HONORIFIC_RE.test(stripped)) return undefined;
  if (CORPORATE_LEGAL_TOKEN_RE.test(stripped) || /[@/:]/u.test(stripped) || /\d/u.test(stripped)) return undefined;

  const words = stripped.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 6) return undefined;
  if (!words.some((w) => /\p{L}{2,}/u.test(w))) return undefined;
  if (personNameParts(stripped) === null) return undefined;
  if (isPlaceholderContact({ fullName: stripped }) || isJunkContactCandidate({ fullName: stripped })) {
    return undefined;
  }
  if (!allowSoleProprietorSameName) {
    const a = normalizeCompanyName(stripped);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return { fullName: stripped, ...(inlineTitle ? { inlineTitle } : {}) };
}

function cleanPersonTitle(raw: string | undefined, fullName: string, companyName: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed || PURE_HONORIFIC_RE.test(trimmed)) return undefined;
  const cleaned = cleanDiscoveredContactTitle(trimmed, fullName)?.trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 95) return undefined;
  if (PURE_HONORIFIC_RE.test(cleaned)) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower === fullName.toLowerCase() || lower === companyName.toLowerCase()) return undefined;
  if (stripHonorifics(cleaned).toLowerCase() === fullName.toLowerCase()) return undefined;
  if (isPlaceholderContact({ fullName, title: cleaned })) return undefined;
  return cleaned;
}

function splitMultiPersonSlot(
  rawName: string,
  rawRole: string | undefined,
  companyName: string,
  allowSoleProprietorSameName: boolean,
): Array<{ fullName: string; title?: string }> {
  const delimRe = /(?:[^\S\n]*[/|;\n]\s*|\s+(?:&|und|and|ve)\s+)/iu;
  if (delimRe.test(rawName)) {
    const nameParts = rawName.split(delimRe).map((s) => s.trim()).filter(Boolean);
    if (nameParts.length >= 2) {
      const parsedNames = nameParts.map((part) => cleanExplicitPersonName(part, companyName, allowSoleProprietorSameName));
      if (parsedNames.every((p): p is NonNullable<typeof p> => !!p)) {
        const roleParts = rawRole ? rawRole.split(delimRe).map((s) => s.trim()).filter(Boolean) : [];
        return parsedNames.map((person, idx) => {
          const candidateRole =
            roleParts.length === parsedNames.length
              ? roleParts[idx]
              : roleParts.length === 1 && (!rawRole || !delimRe.test(rawRole))
                ? roleParts[0]
                : person.inlineTitle;
          const title = cleanPersonTitle(candidateRole ?? person.inlineTitle, person.fullName, companyName);
          return { fullName: person.fullName, ...(title ? { title } : {}) };
        });
      }
    }
  }
  const single = cleanExplicitPersonName(rawName, companyName, allowSoleProprietorSameName);
  if (!single) return [];
  const title = cleanPersonTitle(rawRole ?? single.inlineTitle, single.fullName, companyName);
  return [{ fullName: single.fullName, ...(title ? { title } : {}) }];
}

/** Rule 4: Infer "First Last" from clear Latin two-segment `first.last@` emails only. */
export function inferNameFromPersonalEmail(email: string): string | undefined {
  const m = /^([a-z]{2,20})\.([a-z]{2,24})@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24})$/iu.exec(email.trim());
  if (!m) return undefined;
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return undefined;
  const a = m[1]!.toLowerCase();
  const b = m[2]!.toLowerCase();
  const dom = m[3]!.toLowerCase();
  if (TWO_LETTER_CODES.has(a) || TWO_LETTER_CODES.has(b)) return undefined;
  if (NON_NAME_EMAIL_WORDS.has(a) || NON_NAME_EMAIL_WORDS.has(b)) return undefined;
  if (!/[aeiouy]/u.test(a) || !/[aeiouy]/u.test(b)) return undefined;
  const impossibleOnset = /^(?:zg|xz|qx|vq|zj|wq|bx|cj|cv|cx|dx|fq|fx|gq|gx|hx|jb|jc|jd|jf|jg|jh|jk|jl|jm|jn|jp|jq|jr|js|jt|jv|jw|jx|jz)/u;
  if (impossibleOnset.test(a) || impossibleOnset.test(b)) return undefined;
  if (!FREE_MAIL_DOMAINS.has(dom)) {
    const domRoot = dom.split('.')[0] ?? '';
    if (domRoot.length >= 4 && a === domRoot) return undefined;
  }
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  return `${cap(a)} ${cap(b)}`;
}

function tokenIsPartOfCompanyName(token: string, companyForms: readonly string[]): boolean {
  for (const form of companyForms) {
    const words = form.split(/\s+/u).filter(Boolean);
    if (words.includes(token)) return true;
    if (token.length >= 4 && words.some((w) => w.includes(token))) return true;
  }
  return false;
}

/**
 * Rule 4: An email belongs to an explicit person ONLY when its local-part segments match
 * that person's whole given/surname words (or structured initial+word / word+word compositions)
 * with at least one >= 3-letter word not in the company name, and never by arbitrary substring.
 */
function emailMatchesPerson(email: string, fullName: string, companyForms: readonly string[]): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const localRaw = email.toLowerCase().split('@')[0]!.split('+')[0]!;
  const rawSegments = localRaw
    .split(/[._-]+/u)
    .map((s) => s.replace(/\d+$/u, '').trim())
    .filter((s) => /[a-z\p{L}]/iu.test(s));
  if (rawSegments.length === 0) return false;

  const rawParts = stripHonorifics(fullName).split(/[\s-]+/u).filter(Boolean);
  if (rawParts.length === 0) return false;

  const partWords: string[][] = [];
  const partInitials: string[][] = [];
  const partQualifies: boolean[] = [];

  for (const rawPart of rawParts) {
    const rawLetters = rawPart.normalize('NFKC').replace(/[^\p{L}]/gu, '');
    const forms = new Set<string>();
    const inits = new Set<string>();
    for (const folded of foldAsciiForms(rawPart)) {
      const letters = folded.replace(/[^a-z]/gu, '');
      if (!letters) continue;
      forms.add(letters);
      inits.add(letters[0]!);
      if (/(?:ae|oe|ue)/u.test(letters)) {
        const collapsed = letters.replace(/ae/gu, 'a').replace(/oe/gu, 'o').replace(/ue/gu, 'u');
        if (collapsed) {
          forms.add(collapsed);
          inits.add(collapsed[0]!);
        }
      }
    }
    if (forms.size === 0) continue;
    const qualifies =
      rawLetters.length >= 3 &&
      [...forms].some((w) => w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms));
    partWords.push([...forms]);
    partInitials.push([...inits]);
    partQualifies.push(qualifies);
  }

  if (!partQualifies.some(Boolean)) return false;

  const validQualifyingSegments = new Set<string>();
  const allowedCompanionSegments = new Set<string>();

  const n = partWords.length;
  for (let i = 0; i < n; i += 1) {
    for (const init of partInitials[i]!) allowedCompanionSegments.add(init);
    for (const w of partWords[i]!) {
      allowedCompanionSegments.add(w);
      if (partQualifies[i] && w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms)) {
        validQualifyingSegments.add(w);
      }
    }
  }

  // Structured initial + word, word + initial, and 2-word compositions
  for (let i = 0; i < n; i += 1) {
    for (let j = 0; j < n; j += 1) {
      if (i === j) continue;
      if (partQualifies[j]) {
        for (const init of partInitials[i]!) {
          for (const w of partWords[j]!) {
            if (w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms)) {
              validQualifyingSegments.add(init + w);
              validQualifyingSegments.add(w + init);
            }
          }
        }
      }
      if (partQualifies[i] || partQualifies[j]) {
        for (const w1 of partWords[i]!) {
          for (const w2 of partWords[j]!) {
            validQualifyingSegments.add(w1 + w2);
          }
        }
      }
      for (const i1 of partInitials[i]!) {
        for (const i2 of partInitials[j]!) {
          allowedCompanionSegments.add(i1 + i2);
        }
      }
    }
  }

  // 3-part ordered compositions (i0+i1+w2 and w0+w1+w2)
  if (n >= 3) {
    for (let k = 2; k < n; k += 1) {
      if (partQualifies[k]) {
        for (const i0 of partInitials[0]!) {
          for (const i1 of partInitials[1]!) {
            for (const w2 of partWords[k]!) {
              if (w2.length >= 3 && !tokenIsPartOfCompanyName(w2, companyForms)) {
                validQualifyingSegments.add(i0 + i1 + w2);
              }
            }
          }
        }
      }
    }
    if (partQualifies[0] || partQualifies[1] || partQualifies[2]) {
      for (const w0 of partWords[0]!) {
        for (const w1 of partWords[1]!) {
          for (const w2 of partWords[2]!) {
            validQualifyingSegments.add(w0 + w1 + w2);
          }
        }
      }
    }
  }

  let matchedQualifying = false;
  for (const rawSeg of rawSegments) {
    const segForms = new Set<string>();
    for (const f of foldAsciiForms(rawSeg)) {
      const letters = f.replace(/[^a-z]/gu, '');
      if (!letters) continue;
      segForms.add(letters);
      if (/(?:ae|oe|ue)/u.test(letters)) {
        segForms.add(letters.replace(/ae/gu, 'a').replace(/oe/gu, 'o').replace(/ue/gu, 'u'));
      }
    }
    if (segForms.size === 0) continue;
    const isQualifyingHit = [...segForms].some((sf) => validQualifyingSegments.has(sf));
    if (isQualifyingHit) {
      matchedQualifying = true;
      continue;
    }
    const minLen = Math.min(...[...segForms].map((sf) => sf.length));
    if (minLen >= 2) {
      const isCompanion = [...segForms].some((sf) => allowedCompanionSegments.has(sf) || NON_NAME_EMAIL_WORDS.has(sf));
      if (!isCompanion) return false;
    } else {
      const isInit = [...segForms].some((sf) => allowedCompanionSegments.has(sf));
      if (!isInit) return false;
    }
  }
  return matchedQualifying;
}

function readLabelValueText(labelEl: Element, cardRoot: Element, owned?: (el: Element) => boolean): string | undefined {
  if (labelEl.localName === 'dt') {
    const dd = labelEl.nextElementSibling;
    return dd?.localName === 'dd' && (!owned || owned(dd)) ? (dd.textContent ?? '').trim() : undefined;
  }
  if (labelEl.localName === 'th') {
    const td = labelEl.nextElementSibling;
    return td?.localName === 'td' && (!owned || owned(td)) ? (td.textContent ?? '').trim() : undefined;
  }
  const parent = labelEl.parentElement;
  if (!parent || parent === cardRoot || (owned && !owned(parent))) return undefined;
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n === labelEl) return;
    if (n.nodeType === 3) {
      parts.push(n.textContent ?? '');
      return;
    }
    if (n.nodeType === 1) {
      if (owned && !owned(n as Element)) return;
      for (const c of n.childNodes) walk(c);
    }
  };
  walk(parent);
  const inline = parts.join(' ').replace(/\s+/gu, ' ').trim().replace(/^[:\-–—\s]+/u, '');
  if (inline) return inline;
  const sib = parent.nextElementSibling;
  return sib && cardRoot.contains(sib) && (!owned || owned(sib)) ? (sib.textContent ?? '').replace(/\s+/gu, ' ').trim() : undefined;
}

const CONTACT_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template']);
const CONTACT_BLOCK_TAGS = new Set(['p', 'div', 'li', 'tr', 'dt', 'dd']);
const CONTACT_LABEL_TAGS = new Set(['dt', 'th', 'strong', 'b', 'label', 'span']);
const PHONE_ICON_CLASS_RE = /(?:icon-call|icon-phone|icon-tel|fa-phone|phone-icon)/iu;
const PERSON_BLOCK_CLASS_RE = /(?:^|\s)(?:person|contact-person|member-contact|representative)(?=$|\s)/u;
const PERSON_NAME_CLASS_RE = /(?:^|\s)(?:fullname|person-name|contact-name)(?=$|\s)/u;
const PERSON_ROLE_CLASS_RE = /(?:^|\s)(?:role|position|job-title|contact-role|contact-title)(?=$|\s)/u;
const PHONE_BOX_CLASS_RE = /(?:^|\s)(?:phone|tel|telephone)(?=$|\s)/u;
const MAIL_BOX_CLASS_RE = /email|(?:^|\s)mail(?=$|\s)/iu;

function isCfEmailElement(el: Element): boolean {
  const cls = el.getAttribute('class');
  return Boolean((cls && cls.includes('__cf_email__')) || el.hasAttribute('data-cfemail'));
}

function hasCfEmailChild(el: Element): boolean {
  if (isCfEmailElement(el)) return true;
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (hasCfEmailChild(child)) return true;
  }
  return false;
}

function buildCardTextForLabeledLines(
  root: Element,
  cardHasCfEmail: boolean,
  owned: (el: Element) => boolean,
): string {
  const chunks: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      chunks.push((n.textContent ?? '').replace(/[\r\n\t\f\v]+/gu, ' '));
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    const tag = el.localName;
    if (CONTACT_SKIP_TAGS.has(tag)) return;
    if (el !== root && !owned(el)) return;
    if (cardHasCfEmail && isCfEmailElement(el)) return;
    if (tag === 'br') {
      chunks.push('\n');
      return;
    }
    const isBlock = CONTACT_BLOCK_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (let c = el.firstChild; c; c = c.nextSibling) walk(c);
    if (isBlock) chunks.push('\n');
  };
  walk(root);
  return chunks.join('');
}

function getTableHeaders(node: Element, cache?: WeakMap<Element, readonly string[]>): readonly string[] {
  const table = node.closest('table');
  if (!table) return [];
  const cached = cache?.get(table);
  if (cached) return cached;
  const headerEls = [...table.querySelectorAll('thead th, tr:first-child > th')];
  if (headerEls.some((h) => Number(h.getAttribute('colspan') || 1) > 1)) {
    cache?.set(table, []);
    return [];
  }
  const headers = headerEls.map((h) => foldLabelForMatch((h.textContent ?? '').replace(/\s+/gu, ' ').trim()));
  cache?.set(table, headers);
  return headers;
}

function ancestorHasClass(el: Element, root: Element, predicate: (cls: string, cur: Element) => boolean): boolean {
  for (let cur: Element | null = el; cur && cur !== root; cur = cur.parentElement) {
    const cls = cur.getAttribute('class');
    if (cls && predicate(cls, cur)) return true;
  }
  return false;
}

/** Deterministically extract member contacts, company channels, and same-site detail_url within a card. */
export function extractDirectoryCardContacts(
  options: ExtractDirectoryCardContactsOptions,
): ExtractedDirectoryCardContactsResult {
  const { node, pageUrl, owned, companyName, nameSource, secretariat } = options;
  const companyForms = foldAsciiForms(companyName);
  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= normalizeCompanyName(companyName));

  let cardHasCfEmail = false;
  const ownedEls: readonly Element[] = options.ownedElements ?? (() => {
    const acc: Element[] = [];
    const walk = (cur: Element) => {
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if (CONTACT_SKIP_TAGS.has(child.localName)) continue;
        if (!cardHasCfEmail && isCfEmailElement(child)) cardHasCfEmail = true;
        if (owned(child)) acc.push(child);
        walk(child);
      }
    };
    walk(node);
    return acc;
  })();
  if (options.ownedElements) {
    cardHasCfEmail = ownedEls.some(isCfEmailElement);
  }

  const explicitContacts: Array<{
    fullName: string;
    title?: string;
    email?: string;
    phone?: string;
    container?: Element;
  }> = [];
  const seenPersonKeys = new Set<string>();
  const addPersons = (persons: Array<{ fullName: string; title?: string }>, container?: Element) => {
    for (const p of persons) {
      const key = foldAsciiForms(p.fullName)[0] ?? p.fullName.toLowerCase();
      if (seenPersonKeys.has(key)) continue;
      seenPersonKeys.add(key);
      explicitContacts.push({ ...p, container });
    }
  };

  const rowCells = node.localName === 'tr'
    ? [...node.children].filter((c) => c.localName === 'td' || c.localName === 'th')
    : [];
  const rowHasColspan = rowCells.some((c) => Number(c.getAttribute('colspan') || 1) > 1);
  const tableHeaders = node.localName === 'tr' && !rowHasColspan
    ? getTableHeaders(node, options.tableHeadersCache)
    : [];

  // 1) Extract explicit named contacts from table columns, semantic person blocks, or labeled fields
  if (tableHeaders.length > 0) {
    const personIdx = tableHeaders.findIndex((h) => PERSON_LABEL_RE.test(h));
    const roleIdx = tableHeaders.findIndex((h) => ROLE_LABEL_RE.test(h));
    const personCell = personIdx >= 0 ? rowCells[personIdx] : undefined;
    if (personCell && owned(personCell)) {
      const rawName = (personCell.textContent ?? '').trim();
      const roleCell = roleIdx >= 0 ? rowCells[roleIdx] : undefined;
      const rawRole = roleCell && owned(roleCell) ? (roleCell.textContent ?? '').trim() : undefined;
      addPersons(splitMultiPersonSlot(rawName, rawRole, companyName, true), node);
    }
  }

  // Semantic person containers (.person, .contact-person, .member-contact, .representative, [itemprop="employee"])
  for (const block of ownedEls) {
    const bCls = block.getAttribute('class');
    const isPersonBlock =
      (bCls && PERSON_BLOCK_CLASS_RE.test(bCls)) ||
      block.getAttribute('itemprop') === 'employee' ||
      (block.getAttribute('itemtype') ?? '').endsWith('/Person');
    if (!isPersonBlock) continue;
    let nameEl: Element | undefined;
    let roleEl: Element | undefined;
    const scanPerson = (cur: Element) => {
      for (let sub = cur.firstElementChild; sub; sub = sub.nextElementSibling) {
        if (!owned(sub)) continue;
        const sCls = sub.getAttribute('class');
        if (!nameEl && ((sCls && PERSON_NAME_CLASS_RE.test(sCls)) || sub.getAttribute('itemprop') === 'name')) {
          nameEl = sub;
        }
        if (!roleEl && ((sCls && PERSON_ROLE_CLASS_RE.test(sCls)) || sub.getAttribute('itemprop') === 'jobTitle')) {
          roleEl = sub;
        }
        if (!nameEl || !roleEl) scanPerson(sub);
      }
    };
    scanPerson(block);
    if (nameEl && nameEl !== nameSource) {
      const rawName = (nameEl.textContent ?? '').trim();
      const rawRole = roleEl ? (roleEl.textContent ?? '').trim() : undefined;
      addPersons(splitMultiPersonSlot(rawName, rawRole, companyName, true), block);
    }
  }

  // Explicit labeled key-value pairs (Yetkili:, Ansprechpartner:, Contact Person:, ...)
  if (explicitContacts.length === 0) {
    let pendingName: { text: string; container: Element } | undefined;
    let pendingRole: string | undefined;
    for (const label of ownedEls) {
      if (!CONTACT_LABEL_TAGS.has(label.localName) || label === nameSource) continue;
      if (label.firstElementChild?.nextElementSibling) continue;
      const labelText = foldLabelForMatch((label.textContent ?? '').replace(/\s+/gu, ' ').trim());
      if (!labelText || labelText.length > 36) continue;
      if (!pendingName && PERSON_LABEL_RE.test(labelText)) {
        const val = readLabelValueText(label, node, owned);
        if (val) pendingName = { text: val, container: label.parentElement ?? node };
      } else if (!pendingRole && ROLE_LABEL_RE.test(labelText)) {
        pendingRole = readLabelValueText(label, node, owned);
      }
    }
    if (pendingName) {
      addPersons(splitMultiPersonSlot(pendingName.text, pendingRole, companyName, true), pendingName.container);
    }
  }

  let lazyCardLines: string | undefined;
  const getCardLines = () => {
    if (lazyCardLines === undefined) lazyCardLines = buildCardTextForLabeledLines(node, cardHasCfEmail, owned);
    return lazyCardLines;
  };
  let lazyFoldedLines: string | undefined;
  const getFoldedLines = () => {
    if (lazyFoldedLines === undefined) lazyFoldedLines = foldLabelForMatch(getCardLines());
    return lazyFoldedLines;
  };

  if (explicitContacts.length === 0 &&
      /(?:contact|representative|ansprechpartner|kontaktperson|contato|contacto|respons|representante|contactpersoon|vertegenwoordiger|yetkili|iletisim|iletişim|temsilci|interlocuteur|referente)[^\n:]{0,18}[:\-–—]/iu.test(getFoldedLines())) {
    INLINE_PERSON_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_PERSON_LINE_RE)) {
      const candidateText = m[1]!.trim();
      const splitComma = /^([^,–—-]{4,50}?)(?:\s*,\s*|\s+[-–—]\s+)([^,–—-]{2,60})$/u.exec(candidateText);
      if (splitComma && !HONORIFIC_SUFFIX_RE.test(candidateText)) {
        const p1 = cleanExplicitPersonName(splitComma[1]!, companyName, true);
        const p2 = cleanExplicitPersonName(splitComma[2]!, companyName, true);
        if (p1 && !p2) {
          const role = cleanPersonTitle(splitComma[2]!, p1.fullName, companyName);
          addPersons([{ fullName: p1.fullName, ...(role ? { title: role } : {}) }], node);
          continue;
        }
      }
      addPersons(splitMultiPersonSlot(candidateText, undefined, companyName, true), node);
    }
  }

  // Partition owned anchors once
  const ownedAnchors: readonly Element[] =
    options.ownedAnchors ?? ownedEls.filter((el) => el.localName === 'a' && el.hasAttribute('href'));

  // 2) Collect all card emails (visible text preferred over mistyped mailto: href when visible text is a valid email)
  const emails: string[] = [];
  const seenEmails = new Set<string>();
  const pushEmail = (candidate: string | undefined) => {
    if (candidate && !seenEmails.has(candidate)) {
      seenEmails.add(candidate);
      emails.push(candidate);
    }
  };

  for (const anchor of ownedAnchors) {
    const href = (anchor.getAttribute('href') ?? '').trim().replace(/^["']+|["']+$/gu, '');
    if (/cdn-cgi\/l\/email-protection/iu.test(href) || (cardHasCfEmail && hasCfEmailChild(anchor))) {
      continue;
    }
    const isMailto = /^mailto:/iu.test(href);
    const inMailField = !isMailto && ancestorHasClass(anchor, node, (cls) => MAIL_BOX_CLASS_RE.test(cls));
    if (!isMailto && !inMailField) continue;

    const visibleText = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const visibleEmails = extractEmailsFromText(visibleText, secretariat);
    if (visibleEmails.length > 0) {
      for (const e of visibleEmails) pushEmail(e);
    } else {
      pushEmail(cleanCandidateEmail(href, secretariat));
    }
  }

  // Table email column (when row has no colspan misalignment)
  if (tableHeaders.length > 0) {
    tableHeaders.forEach((h, idx) => {
      if (!EMAIL_LABEL_RE.test(h)) return;
      const cell = rowCells[idx];
      if (!cell || !owned(cell) || (cardHasCfEmail && hasCfEmailChild(cell))) return;
      for (const e of extractEmailsFromText(cell.textContent ?? '', secretariat)) pushEmail(e);
    });
  }

  // Labeled email rows / inline text (catches plain-text emails without <a href="mailto:">)
  for (const label of ownedEls) {
    const cls = label.getAttribute('class');
    const isMailContainer = Boolean(cls && MAIL_BOX_CLASS_RE.test(cls));
    if (!CONTACT_LABEL_TAGS.has(label.localName) && !isMailContainer) continue;
    if (cardHasCfEmail && hasCfEmailChild(label)) continue;
    const rawTxt = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const foldedTxt = foldLabelForMatch(rawTxt);
    if (EMAIL_LABEL_RE.test(foldedTxt)) {
      const val = readLabelValueText(label, node, owned);
      if (val) for (const e of extractEmailsFromText(val, secretariat)) pushEmail(e);
    } else if (isMailContainer) {
      for (const e of extractEmailsFromText(rawTxt, secretariat)) pushEmail(e);
    }
  }
  if (/(?:mail|posta|correo|courriel)\s*[:.\-–—]/iu.test(getFoldedLines())) {
    INLINE_EMAIL_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_EMAIL_LINE_RE)) {
      for (const e of extractEmailsFromText(m[1]!, secretariat)) pushEmail(e);
    }
  }

  // 3) Collect all card phones (excluding Fax rows/icons, never deleting valid Tel numbers that match Fax)
  const phones: ParsedPhoneItem[] = [];
  const seenPhoneKeys = new Set<string>();
  const pushPhone = (item: ParsedPhoneItem) => {
    const dedupeKey = item.value.replace(/\D/gu, '');
    if (!seenPhoneKeys.has(dedupeKey)) {
      seenPhoneKeys.add(dedupeKey);
      phones.push(item);
    }
  };

  // 3a) <a href="tel:..."> and links inside explicit .phone containers
  for (const anchor of ownedAnchors) {
    if (isFaxContext(anchor, node)) continue;
    const rawHref = (anchor.getAttribute('href') ?? '').trim().replace(/^["']+|["']+$/gu, '');
    const isTel = /^tel:/iu.test(rawHref);
    const inPhoneBox = !isTel && ancestorHasClass(anchor, node, (cls) => PHONE_BOX_CLASS_RE.test(cls));
    if (!isTel && !inPhoneBox) continue;
    if (/^(?:mailto:|https?:|javascript:|#)/iu.test(rawHref)) continue;

    const visibleText = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const fromVisible = parsePhoneField(visibleText, isTel, secretariat);
    if (fromVisible.length > 0) {
      for (const ph of fromVisible) pushPhone(ph);
    } else {
      for (const ph of parsePhoneField(rawHref, true, secretariat)) pushPhone(ph);
    }
  }

  // 3b) Table phone column
  if (tableHeaders.length > 0) {
    tableHeaders.forEach((h, idx) => {
      if (FAX_LABEL_RE.test(h) || !PHONE_LABEL_RE.test(h)) return;
      const cell = rowCells[idx];
      if (!cell || !owned(cell)) return;
      for (const ph of parsePhoneField(cell.textContent ?? '', true, secretariat)) pushPhone(ph);
    });
  }

  // 3c) Phone icon items (e.g. <i class="icon-call"></i> ..., excluding fax icons)
  for (const icon of ownedEls) {
    const cls = icon.getAttribute('class') ?? '';
    if (!cls || !PHONE_ICON_CLASS_RE.test(cls)) continue;
    if (isFaxContext(icon, node)) continue;
    let host: Element | null = null;
    for (let cur: Element | null = icon.parentElement; cur && cur !== node; cur = cur.parentElement) {
      const t = cur.localName;
      if (t === 'li' || t === 'p' || t === 'div' || t === 'td' || t === 'dd') { host = cur; break; }
    }
    host ??= icon.parentElement;
    if (!host || host === node || !owned(host) || isFaxContext(host, node)) continue;
    for (const ph of parsePhoneField(host.textContent ?? '', true, secretariat)) pushPhone(ph);
  }

  // 3d) Labeled phone elements & inline labeled lines ("Tel: ...", "Telefon: ...", within owned scope)
  for (const label of ownedEls) {
    if (!CONTACT_LABEL_TAGS.has(label.localName) || label.firstElementChild?.nextElementSibling) continue;
    if (isFaxContext(label, node)) continue;
    const txt = foldLabelForMatch((label.textContent ?? '').replace(/\s+/gu, ' ').trim());
    if (PHONE_LABEL_RE.test(txt)) {
      const val = readLabelValueText(label, node, owned);
      if (val) for (const ph of parsePhoneField(val, true, secretariat)) pushPhone(ph);
    }
  }
  if (/(?:phone|tel|t[ée]l|gsm|cep|mobil|switchboard|santral|fone)[^\n:]{0,12}[:.\-–—]/iu.test(getFoldedLines())) {
    INLINE_PHONE_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_PHONE_LINE_RE)) {
      for (const ph of parsePhoneField(m[1]!, true, secretariat)) pushPhone(ph);
    }
  }

  // 4) Pair emails & phones to contacts vs company channels (Rules 4 & 5)
  const channels: DirectoryCardChannel[] = [];
  const pendingEmailContacts: DirectoryCardContact[] = [];

  for (const email of emails) {
    const matchingContacts = explicitContacts.filter((c) => emailMatchesPerson(email, c.fullName, companyForms));
    if (matchingContacts.length === 1 && !matchingContacts[0]!.email) {
      matchingContacts[0]!.email = email;
      continue;
    }
    if (matchingContacts.length === 0) {
      const inferredName = inferNameFromPersonalEmail(email);
      if (inferredName) {
        pendingEmailContacts.push({
          fullName: inferredName,
          email,
          identityReview: 'PENDING',
        });
        continue;
      }
    }
    channels.push({ channel: 'email', value: email });
  }

  const ordinaryPhones = phones.filter((p) => !p.isHotline && !p.isMultiLine);
  const channelPhones = phones.filter((p) => p.isHotline || p.isMultiLine);
  for (const ph of channelPhones) {
    channels.push({ channel: 'phone', value: ph.value });
  }

  if (explicitContacts.length === 1 && ordinaryPhones.length === 1) {
    explicitContacts[0]!.phone = ordinaryPhones[0]!.value;
  } else {
    for (const ph of ordinaryPhones) {
      channels.push({ channel: 'phone', value: ph.value });
    }
  }

  const finalContacts: DirectoryCardContact[] = [
    ...explicitContacts.map(({ fullName, title, email, phone }) => ({
      fullName,
      ...(title ? { title } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
    })),
    ...pendingEmailContacts,
  ];

  // 5) Extract same-site detail_url from owned <a href> anchors
  let detailUrl: string | undefined;
  const pageBaseHost = /^https:\/\/([A-Za-z0-9.-]+)(?::443)?(?:\/|\?|$)/u.exec(pageUrl)?.[1]?.toLowerCase().replace(/^www\./u, '');
  const detailCandidates: Array<{ url: string; priority: number }> = [];
  for (const anchor of ownedAnchors) {
    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (!rawHref || /^(?:mailto|tel|callto|sms|whatsapp|javascript|#):|^http:\/\//iu.test(rawHref) || rawHref.startsWith('#')) {
      continue;
    }
    if (pageBaseHost && /^https?:\/\//iu.test(rawHref) && !rawHref.toLowerCase().includes(pageBaseHost)) {
      continue;
    }
    const validUrl = validateDirectoryDetailUrl(rawHref, pageUrl);
    if (!validUrl) continue;
    // Skip obvious taxonomy/filter/pagination links
    const validPathname = new URL(validUrl).pathname;
    if (/\/(?:category|categories|tag|tags|sector|sectors|page|filter)\b/iu.test(validPathname)) {
      continue;
    }
    const label = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const directNameMatch =
      anchor === nameSource ||
      Boolean(nameSource && (anchor.contains(nameSource) || (nameSource.contains(anchor) && label === companyName)));
    const matchesName = directNameMatch || (Boolean(label) && Boolean(getCompanyNorm()) && normalizeCompanyName(label) === getCompanyNorm());
    const isProfilePath = !matchesName && /\/(?:members?|mitglieder|uyeler(?:imiz)?|associados|leden|directory|profile|company|empresa|firma)\//iu.test(
      validPathname,
    );
    const isProfileLabel = !matchesName && !isProfilePath && /^(?:view\s+profile|profile|member\s+profile|details?|more\s+details|read\s+more|mehr\s+erfahren|detay(?:lar)?|ver\s+perfil)$/iu.test(
      label,
    );
    if (matchesName) detailCandidates.push({ url: validUrl, priority: 1 });
    else if (isProfilePath || isProfileLabel) detailCandidates.push({ url: validUrl, priority: 2 });
  }
  detailCandidates.sort((a, b) => a.priority - b.priority);
  const uniqueDetailUrls = [...new Set(detailCandidates.map((d) => d.url))];
  if (uniqueDetailUrls.length === 1) {
    detailUrl = uniqueDetailUrls[0];
  } else if (detailCandidates[0]?.priority === 1) {
    const p1 = [...new Set(detailCandidates.filter((d) => d.priority === 1).map((d) => d.url))];
    if (p1.length === 1) detailUrl = p1[0];
  }

  const phoneCountryHint = phones.map((p) => p.countryHint).find(Boolean);

  // Enforce anomaly cap of 50 without silent truncation (§7.3.3)
  if (finalContacts.length > MAX_DIRECTORY_CARD_CONTACTS) {
    return { contacts: [], channels: [], phoneCountryHint, ownedElements: ownedEls, rejection: 'detail.contact_cap_exceeded' };
  }
  if (channels.length > MAX_DIRECTORY_CARD_CHANNELS) {
    return { contacts: [], channels: [], phoneCountryHint, ownedElements: ownedEls, rejection: 'detail.channel_cap_exceeded' };
  }

  return {
    contacts: finalContacts,
    channels,
    ownedElements: ownedEls,
    ...(detailUrl ? { detailUrl } : {}),
    ...(phoneCountryHint ? { phoneCountryHint } : {}),
  };
}

const ISO_DIAL_PREFIX: Readonly<Record<string, string>> = {
  GB: '44', DE: '49', TR: '90', BR: '55', AU: '61', CA: '1', US: '1',
  NL: '31', BE: '32', FR: '33', ES: '34', IT: '39', AT: '43', CH: '41',
  IE: '353', SG: '65', TW: '886', PL: '48', PT: '351', SE: '46', NO: '47', DK: '45',
};

const DETAIL_MAX_WINDOW_MS = 14 * 86_400_000;

export function candidateE164Phones(raw: string, countryIso?: string): string[] {
  const out = new Set<string>();
  const direct = canonicalizeSuppressionValue('phone', raw);
  if (direct) out.add(direct);
  const cc = countryIso ? ISO_DIAL_PREFIX[countryIso.toUpperCase()] : undefined;
  if (cc && !raw.trim().startsWith('+') && !raw.trim().startsWith('00')) {
    const digits = raw.replace(/\D/gu, '');
    const national = digits.startsWith('0') && countryIso !== 'IT' ? digits.slice(1) : digits;
    if (national.length >= 6 && national.length + cc.length <= 15) {
      const withCc = canonicalizeSuppressionValue('phone', `+${cc}${national}`);
      if (withCc) out.add(withCc);
    }
  }
  return [...out];
}

export async function prepareDirectoryCardDetailBatch(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    runId: string;
    operationId: string;
    records: readonly ProviderCompanyRecord[];
    observations?: readonly DiscoveryProviderResultItem[];
    traces?: readonly (DirectoryCardTrace | undefined)[];
    dispositions: readonly RawResultDisposition[];
    acceptedIndexes: ReadonlySet<number>;
    pages: readonly DirectoryPageReceipt[];
    sourceAllowed: (url: string) => boolean;
    retentionDaysFor: (url: string) => number | undefined;
  },
): Promise<Prisma.DirectoryCardDetailCreateManyInput[]> {
  if (!args.records.length || !args.traces?.length) return [];

  const items: readonly DiscoveryProviderResultItem[] =
    args.observations ??
    args.records.map((_, recordIndex) => ({ requestOrdinal: 1, requestRank: recordIndex + 1, recordIndex }));
  const hasAnyPiiCandidates = items.some((item) => {
    const idx = item.recordIndex;
    if (idx === undefined || !args.acceptedIndexes.has(idx)) return false;
    const trace = args.traces?.[idx];
    return Boolean(
      trace?.method === 'deterministic' &&
      trace.card &&
      !trace.card.detailRejection &&
      ((trace.card.contacts?.length ?? 0) > 0 || (trace.card.channels?.length ?? 0) > 0),
    );
  });

  let suppressedEmails = new Set<string>();
  let suppressedDomains = new Set<string>();
  let suppressedPhones = new Set<string>();
  let suppressedContactKeys = new Set<string>();
  const companyByDedupeKey = new Map<string, { id: string; people: Awaited<ReturnType<typeof loadCompanyPeople>>; blockedIds: Set<string> }>();

  if (hasAnyPiiCandidates) {
    await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
    const suppressions = await tx.suppressionRecord.findMany({
      where: {
        type: { in: ['email', 'domain', 'phone', 'whatsapp', 'contact_key'] },
      },
      select: { type: true, value: true },
    });
    suppressedEmails = canonicalizeSuppressionValues(
      'email',
      suppressions.filter((r) => r.type === 'email').map((r) => r.value),
    );
    suppressedDomains = canonicalizeSuppressionValues(
      'domain',
      suppressions.filter((r) => r.type === 'domain').map((r) => r.value),
    );
    suppressedPhones = new Set<string>([
      ...canonicalizeSuppressionValues('phone', suppressions.filter((r) => r.type === 'phone').map((r) => r.value)),
      ...canonicalizeSuppressionValues('whatsapp', suppressions.filter((r) => r.type === 'whatsapp').map((r) => r.value)),
    ]);
    suppressedContactKeys = new Set<string>(
      suppressions.filter((r) => r.type === 'contact_key').map((r) => r.value.toLowerCase()),
    );

    if (suppressedContactKeys.size > 0) {
      const dedupeKeys = [...new Set(args.records.map((rec) =>
        companyIdentity({ name: rec.name, domain: rec.domain, country: rec.country }).dedupeKey,
      ))];
      if (dedupeKeys.length > 0) {
        const existingCompanies = await tx.canonicalCompany.findMany({
          where: { workspaceId: args.workspaceId, dedupeKey: { in: dedupeKeys } },
          select: { id: true, dedupeKey: true },
        });
        for (const comp of existingCompanies) {
          const people = await loadCompanyPeople(tx, args.workspaceId, comp.id);
          const blockedIds = await blockedIdentityTargets(tx, args.workspaceId, people.map((p) => p.id), suppressedContactKeys);
          companyByDedupeKey.set(comp.dedupeKey, { id: comp.id, people, blockedIds });
        }
      }
    }
  }

  const [{ now: dbNow }] = await tx.$queryRaw<[{ now: Date }]>`SELECT statement_timestamp() AS now`;
  const stagedRows: Prisma.DirectoryCardDetailCreateManyInput[] = [];
  const stagedRawIds = new Set<string>();

  for (const item of items) {
    const idx = item.recordIndex;
    if (idx === undefined) continue;
    const record = args.records[idx];
    const trace = args.traces[idx];
    const disposition = args.dispositions[idx];
    if (!record || !trace || trace.method !== 'deterministic' || !trace.card || trace.card.detailRejection) continue;
    if (!disposition?.rawRecordId || (disposition.failedClauses?.length ?? 0) > 0 || !args.acceptedIndexes.has(idx)) {
      continue;
    }

    const page = args.pages.find((p) => p.ordinal === trace.pageOrdinal);
    const projectionCard = page?.listingProjection?.cards.find((c) => c.key === trace.card!.key);
    const pageUrl = page?.canonicalUrl || page?.url || record.provenance?.sourceUrl;
    if (!page || !projectionCard || !pageUrl || !args.sourceAllowed(pageUrl)) continue;

    const dedupeKey = companyIdentity({ name: record.name, domain: record.domain, country: record.country }).dedupeKey;
    const matchedCompany = companyByDedupeKey.get(dedupeKey);
    const countryHint = trace.card.address?.country ?? record.country;

    const filteredContacts = (trace.card.contacts ?? []).filter((contact) => {
      if (contact.email) {
        const email = canonicalizeSuppressionValue('email', contact.email);
        const emailDom = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
        if (!email || suppressedEmails.has(email) || (emailDom !== null && suppressedDomains.has(emailDom))) {
          return false;
        }
      }
      const phoneCandidates = contact.phone ? candidateE164Phones(contact.phone, countryHint) : [];
      if (phoneCandidates.some((ph) => suppressedPhones.has(ph))) return false;

      if (suppressedContactKeys.size > 0) {
        const nameVariants = personNameKeyVariants(contact.fullName);
        const rawBindings: string[] = [
          ...nameVariants,
          ...nameVariants.map((v) => `${dedupeKey}::${v}`),
        ];
        if (matchedCompany) {
          for (const v of nameVariants) rawBindings.push(`${matchedCompany.id}::${v}`);
          for (const ph of phoneCandidates) {
            rawBindings.push(companyChannelKey(matchedCompany.id, { type: 'phone', value: ph }));
          }
          for (const existingPerson of matchedCompany.people) {
            if (similarNames(contact.fullName, existingPerson.fullName)) {
              rawBindings.push(contactRowKey(existingPerson.id));
              if (matchedCompany.blockedIds.has(existingPerson.id)) return false;
            }
          }
        }
        if (frozenBinding(suppressedContactKeys, args.workspaceId, rawBindings)) {
          return false;
        }
      }
      return true;
    });

    const filteredChannels = (trace.card.channels ?? []).filter((ch) => {
      if (ch.channel === 'email') {
        const email = canonicalizeSuppressionValue('email', ch.value);
        const emailDom = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
        return Boolean(email && !suppressedEmails.has(email) && (emailDom === null || !suppressedDomains.has(emailDom)));
      }
      const phoneCandidates = candidateE164Phones(ch.value, countryHint);
      if (phoneCandidates.some((ph) => suppressedPhones.has(ph))) return false;
      if (suppressedContactKeys.size > 0 && matchedCompany) {
        const bindings = phoneCandidates.map((ph) => companyChannelKey(matchedCompany.id, { type: 'phone', value: ph }));
        if (frozenBinding(suppressedContactKeys, args.workspaceId, bindings)) return false;
      }
      return true;
    });

    const rawSourceUrl = record.provenance?.sourceUrl ?? pageUrl;
    const detailUrl = validateDirectoryDetailUrl(trace.card.detailUrl, rawSourceUrl) ?? null;
    const addressJson = trace.card.address ? (readDirectoryAddress(trace.card.address) ?? null) : null;
    const hasContactsPayload = filteredContacts.length > 0 || filteredChannels.length > 0;
    const contactsCiphertext = hasContactsPayload
      ? encryptDirectoryCardContacts({ contacts: filteredContacts, channels: filteredChannels }, args.workspaceId)
      : null;

    if (contactsCiphertext && Buffer.byteLength(contactsCiphertext, 'utf8') > MAX_DIRECTORY_CARD_CIPHERTEXT_BYTES) {
      (page.cardRejections ??= []).push({
        ordinal: item.requestRank,
        cardKey: trace.card.key,
        clause: 'detail.ciphertext_too_large',
      });
      continue;
    }

    if (!detailUrl && !addressJson && !contactsCiphertext) continue;

    const detailDigest = computeDirectoryCardDetailDigest({
      cardKey: trace.card.key,
      detailUrl,
      addressJson,
      contactsCiphertext,
      contactCount: filteredContacts.length,
      channelCount: filteredChannels.length,
    });
    projectionCard.detailDigest = detailDigest;

    if (disposition.rawInserted && !stagedRawIds.has(disposition.rawRecordId)) {
      stagedRawIds.add(disposition.rawRecordId);
      const retentionDays = Math.min(14, Math.max(1, args.retentionDaysFor(pageUrl) ?? 14));
      const maxWindow = dbNow.getTime() + DETAIL_MAX_WINDOW_MS - 1_000;
      const desiredExpiry = Math.min(
        dbNow.getTime() + retentionDays * 86_400_000 - 1_000,
        disposition.expiresAt ? disposition.expiresAt.getTime() : maxWindow,
        maxWindow,
      );
      const expiresAt = new Date(Math.max(dbNow.getTime() + 60_000, desiredExpiry));
      stagedRows.push({
        workspaceId: args.workspaceId,
        rawRecordId: disposition.rawRecordId,
        runId: args.runId,
        directoryQueryOperationId: args.operationId,
        cardKey: trace.card.key,
        detailUrl,
        ...(addressJson ? { addressJson: addressJson as unknown as Prisma.InputJsonValue } : {}),
        contactsCiphertext,
        contactCount: filteredContacts.length,
        channelCount: filteredChannels.length,
        detailDigest,
        expiresAt,
      });
    }
  }

  return stagedRows;
}
