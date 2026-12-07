/**
 * Deterministic verbatim & non-overlapping span verifier for S6 ⑧ Scheme B.
 *
 * Every candidate field emitted by `discovery.extract_directory_members` MUST:
 * 1. Match verbatim (under safe equivalence: entity decode, NFKC, zero-width /
 *    soft-hyphen removal, dash normalization, whitespace folding) together with
 *    its `*_anchor` strictly inside its own member span `[S_i, E_i)`;
 * 2. Respect strict monotonic ordering (`H_0 < H_1 < ... < H_{m-1}`), disjoint
 *    member spans, and hard sentinel truncation on either another entity's
 *    heading / corporate-suffix title line or a second independent external
 *    website domain;
 * 3. Pass anti-hallucination and hygiene gates: websites never derived solely
 *    from `@domain` emails, fax/tax numbers rejected, association secretariat
 *    and repeated template contacts stripped, addresses structured via the
 *    existing deterministic `parseDirectoryCardAddress` (+ optional `libpostal`);
 * 4. Drop any failing field silently and record ONLY reason-code counts in the
 *    receipt summary (zero plaintext PII).
 */

import { parse as parseDomain } from 'tldts';
import { decodeHtmlEntities } from '../adapters/html-visible-text';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import { normalizeCountryValue } from './company-normalization';
import type {
  RawDirectoryModelMember,
  RawDirectoryModelResponse,
} from '../ai-tasks/directory-members-extract-schema';
import {
  findAssociationDirectoryByDomain,
} from './association-directory-catalog';
import {
  readDirectoryAddress,
  type DirectoryAddress,
} from './directory-address-contract';
import {
  addressSecretariatFingerprint,
  parseDirectoryCardAddress,
} from './directory-card-address';
import {
  validateDirectoryDetailUrl,
  type DirectoryCardChannel,
  type DirectoryCardContact,
} from './directory-card-contacts';
import { directoryNameKey } from './directory-card-evidence';
import { classifyDirectoryLabel } from './directory-multilingual-labels';
import type { DirectoryModelVerificationSummary } from './directory-page-receipts';
import {
  cleanDirectoryCardName,
  directoryCardWebsiteHost,
  isDirectoryCardNoiseEntry,
  normalizeDirectoryCardWebsiteDomain,
} from './directory-record-cleaner';
import {
  isStandaloneLegalSuffixLine,
  type DirectoryHeadingSentinel,
  type DirectoryVerbatimSecretariat,
} from './directory-verbatim-text';
import {
  isTelemetryOrHexEmail,
  normalizeCandidateEmail,
  safeDecodeURIComponent,
} from './email-deobfuscation-primitives';
import { normalizeCompanyName, normalizeDomain } from './identity';
import {
  isJunkContactCandidate,
  isPlaceholderContact,
} from './providers/contact-quality-filter';
import { isContactFreeText } from './raw-source-provider-normalizer';

export const MAX_VERIFIER_TEXT_CHARS = 500_000;
const MAX_CANDIDATE_MEMBERS = 256;
const MAX_LAST_MEMBER_SPAN_CHARS = 2_500;
const MAX_LOGO_PREFIX_LINES = 2;
const MAX_LOGO_PREFIX_CHARS = 200;
const MAX_PHONE_RAW_SPAN_CHARS = 36;
const PHONE_LABEL_WINDOW_CHARS = 40;
const MAX_ADDRESS_LINES = 8;

const REASON_CODE_RE = /^[a-z][A-Za-z0-9_.]{1,63}$/u;

export interface NormalizedTextWithOffsets {
  readonly raw: string;
  /** Line-preserving normalized text (entities decoded, NFKC, zero-width stripped, spaces collapsed). */
  readonly norm: string;
  /** Line-preserving lowercase folded text (Turkish İ/I/ı safe). */
  readonly fold: string;
  /** Single-line folded text with exact 1:1 indices against `fold` (`\n` -> `' '`). */
  readonly flatFold: string;
  /** For each index `k` in `norm`, inclusive start offset in `raw`. */
  readonly normToRawStart: Int32Array;
  /** For each index `k` in `norm`, exclusive end offset in `raw`. */
  readonly normToRawEnd: Int32Array;
  /** For each raw offset `r` in `[0..raw.length]`, corresponding offset in `norm`. */
  readonly rawToNorm: Int32Array;
  /** For each index `f` in `fold`/`flatFold`, corresponding index in `norm`. */
  readonly foldToNorm: Int32Array;
  /** For each index `f` in `fold`/`flatFold`, inclusive start offset in `raw`. */
  readonly foldToRawStart: Int32Array;
  /** For each index `f` in `fold`/`flatFold`, exclusive end offset in `raw`. */
  readonly foldToRawEnd: Int32Array;
  /** For each raw offset `r` in `[0..raw.length]`, corresponding offset in `fold`/`flatFold`. */
  readonly rawToFold: Int32Array;
  /** Sorted start indices in `fold` for each line. */
  readonly lineStarts: readonly number[];
  /** Sorted exclusive end indices in `fold` (before `\n`) for each line. */
  readonly lineEnds: readonly number[];
}

export interface VerifyDirectoryModelMembersOptions {
  readonly pageUrl: string;
  readonly verbatimText: string;
  readonly headingSentinels?: readonly DirectoryHeadingSentinel[];
  readonly secretariat?: Partial<DirectoryVerbatimSecretariat>;
  readonly catalogSingleCountry?: string;
  readonly pageLangHint?: string;
  readonly pageTldCountryHint?: string;
}

export interface VerifiedDirectoryModelMember {
  readonly ordinal: number;
  readonly name: string;
  readonly websiteUrl?: string;
  readonly websiteDomain?: string;
  readonly detailUrl?: string;
  readonly contacts: readonly DirectoryCardContact[];
  readonly channels: readonly DirectoryCardChannel[];
  readonly address?: DirectoryAddress;
  readonly businessEvidence?: string;
  /** Exclusive raw-text span `[rawSpanStart, rawSpanEnd)` verified for this member. */
  readonly rawSpanStart: number;
  readonly rawSpanEnd: number;
  /** Fold-space span `[foldSpanStart, foldSpanEnd)` (strictly monotonic & disjoint). */
  readonly foldSpanStart: number;
  readonly foldSpanEnd: number;
  readonly phoneCountryHint?: string;
  readonly truncatedBySentinel?: 'heading' | 'external_domain' | 'pagination';
}

export interface VerifyDirectoryModelMembersResult {
  readonly members: readonly VerifiedDirectoryModelMember[];
  readonly summary: DirectoryModelVerificationSummary;
  readonly cardRejections: readonly { readonly ordinal: number; readonly clause: string }[];
}

const COMBINING_MARK_RE = /\p{M}/u;
const WORD_CHAR_RE = /[\p{L}\p{N}]/u;
const CJK_CHAR_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const EMAIL_LEFT_CHAR_RE = /[\p{Script=Latin}\p{M}\p{N}._%+-]/u;
const EMAIL_RIGHT_CHAR_RE = /[\p{Script=Latin}\p{M}\p{N}-]/u;
const DOMAIN_CHAR_RE = /[a-z0-9.-]/u;

const NAMED_ENTITY_FAST_RE = /^&(?:#\d{1,7}|#x[0-9a-f]{1,6}|[a-z][a-z0-9]{1,12});$/iu;

const CARD_SUBSECTION_HEADING_RE = new RegExp(
  '^(?:' +
    'contact(?:\\s+(?:us|info(?:rmation)?|details?|person|data))?|contacts|key\\s+contacts?|address|addresses|location|locations|branch\\s+offices?|' +
    'about(?:\\s+us)?|overview|profile|member\\s+profile|company\\s+(?:info(?:rmation)?|profile|details|overview)|' +
    'products?(?:\\s*(?:&|and|/)\\s*services?)?|services?|activities|activity|categories|category|sectors?|product\\s+sectors?|' +
    'industries\\s+served|associated\\s+industr(?:y|ies)|markets?(?:\\s+served)?|capabilities|brochures?|videos?|downloads?|' +
    'certifications?|details?|information|description|summary|notes?|links?|website|social(?:\\s+(?:media|links?))?|opening\\s+hours|business\\s+hours|' +
    'kontakt(?:daten|informationen)?|anschrift|adresse|standorte?|filialen|anfahrt|produkte|leistungen|[üu]ber\\s+uns|profil|' +
    'coordonn[ée]es|si[èe]ge\\s+social|d[ée]tails?|contatti|indirizzo|direcci[óo]n|contacto|endere[çc]o|contato|ileti[şs]im|adres|' +
    'dane\\s+kontaktowe|yhteystiedot|kontaktuppgifter|会社概要|連絡先|所在地|事業内容|基本情報|연락처|주소' +
    ')\\s*:?$',
  'iu',
);

const PAGINATION_LINE_RE =
  /^(?:(?:page|seite|p[áa]gina|strona|sivu|sida|side)\s+\d+\s*(?:of|\/|von|de|z)\s*\d+|(?:[«‹<]+\s*)?(?:prev(?:ious)?|zur[üu]ck|pr[ée]c[ée]dent|anterior)\b.*\b(?:next|weiter|suivant|siguiente)(?:\s*[»›>]+)?|(?:[«‹]\s*)?1\s*[|·•,/ ]+\s*2(?:\s*[|·•,/ ]+\s*(?:3|…|\.\.\.|next|weiter|suivant|siguiente|[»›]))+[\s\d|·•,/…»›]*)$/iu;

const CORPORATE_LEGAL_STOPWORDS = new Set([
  'gmbh', 'mbh', 'ag', 'kg', 'ohg', 'ug', 'kgaa', 'ev', 'ek',
  'ltd', 'limited', 'inc', 'corp', 'corporation', 'llc', 'llp', 'plc', 'pty', 'co', 'company',
  'sa', 'sl', 'slu', 'sau', 'srl', 'spa', 'sas', 'sasu', 'sarl', 'eurl', 'snc', 'bv', 'nv', 'vof', 'cv',
  'sp', 'zoo', 'sro', 'as', 'aps', 'oy', 'oyj', 'ab', 'hb', 'kb', 'asa', 'kft', 'zrt', 'bt', 'doo', 'dd',
  'ltda', 'eireli', 'sti', 'san', 'tic', 'sdn', 'bhd',
  'group', 'grupo', 'holding', 'holdings', 'international', 'global', 'the', 'and', 'und', 'et', 'de', 'di', 'van', 'von',
]);

const PERSON_HONORIFIC_PREFIX_RE =
  /^(?:(?:univ\.?\s*-\s*prof\.?|univ\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?)?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing)\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|mlle\.?|dhr\.?|mevr\.?|sig\.?(?:ra)?|sn\.?|say[ıi]n|sr\.?|sra\.?|ing\.?|eng\.?|dott\.?(?:ssa)?|av\.?|ir\.?|drs\.?|mag\.?)\s+){1,5}/iu;

const PERSON_HONORIFIC_SUFFIX_RE =
  /(?:[,\s]+(?:m\.?sc\.?|b\.?sc\.?|mba|ph\.?d\.?|ll\.?m\.?|jr\.?|sr\.?|ii|iii|iv)){1,4}$/iu;

const PERSON_LEGAL_SUFFIX_RE =
  /\b(?:gmbh|mbh|kgaa|ohg|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|b\.v\.|n\.v\.|s\.r\.l\.?|s\.p\.a\.?|s\.a\.s\.?|s\.a\.r\.l\.?|sarl|sasu|eurl|sp\.?\s*z\s*o\.o\.?|s\.r\.o\.?|ltda\.?|a\.ş\.|ltd\.?\s*şti\.?|pty|sdn|bhd)\b|(?:株式会社|有限会社|有限公司|주식회사)/iu;

const NON_PERSON_DEPARTMENT_OR_ROLE_WORDS = new Set([
  'sales', 'marketing', 'support', 'service', 'services', 'customer', 'client', 'clients',
  'department', 'division', 'team', 'office', 'desk', 'center', 'centre', 'headquarters', 'hq',
  'branch', 'reception', 'switchboard', 'info', 'information', 'contact', 'contacts', 'person',
  'general', 'admin', 'administration', 'management', 'executive', 'board', 'secretariat',
  'secretary', 'export', 'import', 'commercial', 'procurement', 'purchasing', 'engineering',
  'technical', 'operations', 'production', 'logistics', 'finance', 'accounting', 'billing',
  'legal', 'compliance', 'hr', 'human', 'resources', 'recruitment', 'careers', 'press', 'media',
  'enquiries', 'inquiries', 'enquiry', 'inquiry', 'orders', 'shipping', 'dispatch', 'warehouse',
  'vertrieb', 'verkauf', 'einkauf', 'geschaeftsfuehrung', 'geschaeftsleitung', 'verwaltung',
  'zentrale', 'sekretariat', 'kontakt', 'ansprechpartner', 'abteilung', 'direktion',
  'direction', 'commerciale', 'comercial', 'atendimento', 'vendas', 'ventas', 'ventes',
  'vendite', 'ufficio', 'oficina', 'segreteria', 'amministrazione', 'biuro', 'centrala',
  'director', 'managing', 'manager', 'president', 'chairman', 'ceo', 'cfo', 'cto', 'coo', 'vp',
  'member', 'members', 'association', 'federation', 'institute', 'chamber', 'council', 'society',
  'company', 'enterprise', 'corporation', 'organization', 'organisation', 'firm', 'group',
  'industrial', 'industries', 'manufacturing', 'solutions', 'systems', 'technologies', 'technology',
  'energy', 'solar', 'power', 'electric', 'electrical', 'electronics', 'automation', 'machinery',
]);

const DIAL_CODE_COUNTRY: ReadonlyArray<readonly [string, string]> = [
  ['351', 'PT'], ['352', 'LU'], ['353', 'IE'], ['358', 'FI'], ['359', 'BG'],
  ['385', 'HR'], ['386', 'SI'], ['420', 'CZ'], ['421', 'SK'], ['886', 'TW'],
  ['90', 'TR'], ['49', 'DE'], ['44', 'GB'], ['39', 'IT'], ['31', 'NL'], ['32', 'BE'],
  ['33', 'FR'], ['34', 'ES'], ['43', 'AT'], ['41', 'CH'], ['61', 'AU'], ['55', 'BR'],
  ['65', 'SG'], ['60', 'MY'], ['48', 'PL'], ['46', 'SE'], ['47', 'NO'], ['45', 'DK'],
  ['36', 'HU'], ['30', 'GR'], ['40', 'RO'], ['64', 'NZ'], ['81', 'JP'], ['82', 'KR'],
  ['86', 'CN'], ['91', 'IN'], ['52', 'MX'],
];

const ADDRESS_CONTACT_NOISE_RE =
  /@|https?:\/\/|\bwww\.[a-z0-9-]+\.[a-z]{2,}\b|mailto:|tel:|(?:^|[\s|;,])(?:e-?mail|fax|telefax|faks|t[ée]l[ée]copie|facs[íi]mil|tel\.?(?:ephone|efon)?|phone|telefon|t[ée]l\.?|tlf\.?|puh\.?|传真|电话|ファックス)\s*[:：]/iu;

const PHONE_TAIL_FAX_RE = /^[ \t]{0,6}(?:\(?\s*(?:fax|telefax|faks|t[ée]l[ée]copie|facs[íi]mil|ファックス|팩스|传真)\s*\)?)(?=$|[\s,;|./-])/iu;

// Label scan regex for closest-label disambiguation inside 40-char window (strictly bounded, O(W))
const WINDOW_LABEL_RE = new RegExp(
  String.raw`(?<![\p{L}\p{N}])(` +
    // Combined phone/fax (shared line -> phone)
    String.raw`(?:tel\.?|t[ée]l\.?|phone|telefon|tlf\.?)\s*[/&+]\s*(?:fax|telefax|faks)` +
    // Pure fax labels (17 languages)
    String.raw`|telefax|telefaks|t[ée]l[ée]fax|t[ée]l[ée]copie|facsimile|facs[íi]mil|facsimil|belgege[çc]er|faksi|faks|fax|ファックス|ファクス|팩스|传真|傳真` +
    // Tax / registry IDs
    String.raw`|ust\.?-?id\.?(?:nr\.?)?|steuernr\.?|steuernummer|partita\s+iva|p\.?\s*iva|codice\s+fiscale|c\.f\.|org\.?\s*nr\.?|y-tunnus|reg\.?\s*no\.?|company\s+no\.?|business\s+id|tax\s+id|vat(?:\s*(?:id|no\.?|number))?|hrb|hra|nip|regon|krs|cnpj|cpf|siret|siren|tva|cif|nif|i[čc]o|di[čc]|cvr|kvk|uid|btw|mva|duns|iban|bic|abn|acn|ein` +
    // Phone labels (17 languages)
    String.raw`|telephone|telefonnummer|telefon|t[ée]l[ée]phone|tel[ée]fono|telefone|telefoon|puhelinnumero|puhelin|switchboard|direct\s+dial|direct|toll[\s-]?free|phone(?:\s*(?:no\.?|number))?|mobile|mobil|cell(?:ular)?|santral|zentrale|standard|gsm|cep|fone|t[ée]l\.?|tel\.?|tlf\.?|tfn\.?|puh\.?|電話|전화|电话|手机|总机` +
    // Single-letter shorthand labels (require punctuation like "F:" / "T:" / "F." / "T.")
    String.raw`|[ftpm](?=\s*[:.])` +
    String.raw`)(?![\p{L}\p{N}])`,
  'giu',
);

const COMBINED_TEL_FAX_LABEL_RE = /^(?:tel\.?|t[ée]l\.?|phone|telefon|tlf\.?)\s*[/&+]\s*(?:fax|telefax|faks)$/iu;
const PURE_FAX_LABEL_RE = /^(?:telefax|telefaks|t[ée]l[ée]fax|t[ée]l[ée]copie|facsimile|facs[íi]mil|facsimil|belgege[çc]er|faksi|faks|fax|ファックス|ファクス|팩스|传真|傳真|f)$/iu;
const TAX_ID_LABEL_RE = /^(?:ust\.?-?id\.?(?:nr\.?)?|steuernr\.?|steuernummer|partita\s+iva|p\.?\s*iva|codice\s+fiscale|c\.f\.|org\.?\s*nr\.?|y-tunnus|reg\.?\s*no\.?|company\s+no\.?|business\s+id|tax\s+id|vat(?:\s*(?:id|no\.?|number))?|hrb|hra|nip|regon|krs|cnpj|cpf|siret|siren|tva|cif|nif|i[čc]o|di[čc]|cvr|kvk|uid|btw|mva|duns|iban|bic|abn|acn|ein)$/iu;

function isZeroWidthOrSoftHyphen(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x200b ||
    code === 0x200c ||
    code === 0x200d ||
    code === 0x2060 ||
    code === 0xfeff
  );
}

function isHorizontalBlank(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x00a0 ||
    code === 0x1680 ||
    code === 0x3000 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x202f ||
    code === 0x205f
  );
}

function isDashLike(code: number): boolean {
  return (code >= 0x2010 && code <= 0x2015) || code === 0x2212;
}

function foldCharLower(ch: string): string {
  if (ch === 'İ' || ch === 'I' || ch === 'ı') return 'i';
  return ch.toLowerCase();
}

/**
 * Normalize text `T` with bidirectional offset maps:
 * - Decodes HTML entities (`&#64;`, `&amp;`, `&nbsp;`, `&commat;`, etc.)
 * - Applies NFKC (fullwidth -> halfwidth)
 * - Strips zero-width characters (`\u200B-\u200D\u2060\uFEFF`) and soft hyphens (`\u00AD`)
 * - Normalizes Unicode dashes to `-`
 * - Collapses horizontal whitespace per line, trims line edges, collapses blank lines
 * - Builds both line-preserving `fold` and 1:1 `flatFold` (`\n` -> `' '`) with exact
 *   bidirectional raw <-> norm <-> fold offset tables in O(N) linear time.
 */
export function normalizeWithOffsetMap(input: string): NormalizedTextWithOffsets {
  const raw =
    input.length > MAX_VERIFIER_TEXT_CHARS
      ? input.slice(0, MAX_VERIFIER_TEXT_CHARS)
      : input;
  const rawLen = raw.length;

  // Stage 1: Linear entity decode + CRLF normalization with exact raw spans
  const decChars: string[] = [];
  const decRawStart: number[] = [];
  const decRawEnd: number[] = [];

  for (let i = 0; i < rawLen; ) {
    const ch = raw[i]!;
    if (ch === '\r') {
      const end = i + 1 < rawLen && raw[i + 1] === '\n' ? i + 2 : i + 1;
      decChars.push('\n');
      decRawStart.push(i);
      decRawEnd.push(end);
      i = end;
      continue;
    }
    if (ch === '&') {
      const maxSemi = Math.min(rawLen - 1, i + 15);
      let semi = -1;
      for (let j = i + 2; j <= maxSemi; j += 1) {
        if (raw[j] === ';') {
          semi = j;
          break;
        }
        if (raw[j] === '&' || raw[j] === '\n' || raw[j] === ' ') break;
      }
      if (semi > i + 1) {
        const token = raw.slice(i, semi + 1);
        if (NAMED_ENTITY_FAST_RE.test(token)) {
          const decoded = decodeHtmlEntities(token);
          if (decoded && decoded !== token) {
            for (let k = 0; k < decoded.length; k += 1) {
              decChars.push(decoded[k]!);
              decRawStart.push(i);
              decRawEnd.push(semi + 1);
            }
            i = semi + 1;
            continue;
          }
        }
      }
    }
    decChars.push(ch);
    decRawStart.push(i);
    decRawEnd.push(i + 1);
    i += 1;
  }

  // Stage 2: NFKC (cluster-aware for combining marks), strip zero-width/soft-hyphen,
  // normalize dashes, collapse whitespace and trim line edges, tracking exact raw spans.
  const normChars: string[] = [];
  const normStartList: number[] = [];
  const normEndList: number[] = [];

  let atLineStart = true;
  let pendingSpaceStart = -1;
  let pendingSpaceEnd = -1;

  const pushNormChar = (ch: string, rStart: number, rEnd: number) => {
    normChars.push(ch);
    normStartList.push(rStart);
    normEndList.push(rEnd);
  };

  for (let i = 0; i < decChars.length; ) {
    const first = decChars[i]!;
    const code = first.charCodeAt(0);
    const rStart = decRawStart[i]!;
    let rEnd = decRawEnd[i]!;

    if (isZeroWidthOrSoftHyphen(code)) {
      i += 1;
      continue;
    }

    if (first === '\n') {
      pendingSpaceStart = -1;
      pendingSpaceEnd = -1;
      if (normChars.length > 0 && normChars[normChars.length - 1] !== '\n') {
        pushNormChar('\n', rStart, rEnd);
      }
      atLineStart = true;
      i += 1;
      continue;
    }

    if (isHorizontalBlank(code)) {
      if (!atLineStart) {
        if (pendingSpaceStart < 0) pendingSpaceStart = rStart;
        pendingSpaceEnd = rEnd;
      }
      i += 1;
      continue;
    }

    // Group surrogate pair + any immediately following combining marks (capped at 16)
    let cluster = first;
    let nextIdx = i + 1;
    if (code >= 0xd800 && code <= 0xdbff && nextIdx < decChars.length) {
      const low = decChars[nextIdx]!.charCodeAt(0);
      if (low >= 0xdc00 && low <= 0xdfff) {
        cluster += decChars[nextIdx]!;
        rEnd = decRawEnd[nextIdx]!;
        nextIdx += 1;
      }
    }
    let markCount = 0;
    while (nextIdx < decChars.length && markCount < 16) {
      const nxt = decChars[nextIdx]!;
      if (nxt !== '\n' && COMBINING_MARK_RE.test(nxt)) {
        cluster += nxt;
        rEnd = decRawEnd[nextIdx]!;
        nextIdx += 1;
        markCount += 1;
      } else {
        break;
      }
    }
    i = nextIdx;

    const nfkc = cluster.normalize('NFKC');
    for (let k = 0; k < nfkc.length; k += 1) {
      const ch = nfkc[k]!;
      const cCode = ch.charCodeAt(0);
      if (isZeroWidthOrSoftHyphen(cCode)) continue;
      if (ch === '\n' || ch === '\r') {
        pendingSpaceStart = -1;
        pendingSpaceEnd = -1;
        if (normChars.length > 0 && normChars[normChars.length - 1] !== '\n') {
          pushNormChar('\n', rStart, rEnd);
        }
        atLineStart = true;
        continue;
      }
      if (isHorizontalBlank(cCode)) {
        if (!atLineStart) {
          if (pendingSpaceStart < 0) pendingSpaceStart = rStart;
          pendingSpaceEnd = rEnd;
        }
        continue;
      }
      if (cCode < 0x20 || (cCode >= 0x7f && cCode <= 0x9f)) continue;

      if (pendingSpaceStart >= 0 && !atLineStart) {
        pushNormChar(' ', pendingSpaceStart, pendingSpaceEnd);
        pendingSpaceStart = -1;
        pendingSpaceEnd = -1;
      }
      pushNormChar(isDashLike(cCode) ? '-' : ch, rStart, rEnd);
      atLineStart = false;
    }
  }

  // Drop trailing newline if present
  while (normChars.length > 0 && normChars[normChars.length - 1] === '\n') {
    normChars.pop();
    normStartList.pop();
    normEndList.pop();
  }

  const norm = normChars.join('');
  const normLen = norm.length;
  const normToRawStart = Int32Array.from(normStartList);
  const normToRawEnd = Int32Array.from(normEndList);

  // Build reverse rawToNorm table (monotonic O(N))
  const rawToNorm = new Int32Array(rawLen + 1);
  let rawCursor = 0;
  for (let k = 0; k < normLen; k += 1) {
    const s = normToRawStart[k]!;
    while (rawCursor <= s && rawCursor <= rawLen) {
      rawToNorm[rawCursor] = k;
      rawCursor += 1;
    }
  }
  while (rawCursor <= rawLen) {
    rawToNorm[rawCursor] = normLen;
    rawCursor += 1;
  }

  // Stage 3: Build fold (Turkish-safe lowercase) + 1:1 flatFold + lineStarts/lineEnds
  const foldChars: string[] = [];
  const flatChars: string[] = [];
  const foldToNormList: number[] = [];
  const foldRawStartList: number[] = [];
  const foldRawEndList: number[] = [];
  const normToFold = new Int32Array(normLen + 1);

  for (let k = 0; k < normLen; k += 1) {
    normToFold[k] = foldChars.length;
    const ch = norm[k]!;
    const rS = normToRawStart[k]!;
    const rE = normToRawEnd[k]!;
    if (ch === '\n') {
      foldChars.push('\n');
      flatChars.push(' ');
      foldToNormList.push(k);
      foldRawStartList.push(rS);
      foldRawEndList.push(rE);
      continue;
    }
    const lowered = foldCharLower(ch);
    for (let j = 0; j < lowered.length; j += 1) {
      const c = lowered[j]!;
      foldChars.push(c);
      flatChars.push(c === '\n' ? ' ' : c);
      foldToNormList.push(k);
      foldRawStartList.push(rS);
      foldRawEndList.push(rE);
    }
  }
  normToFold[normLen] = foldChars.length;

  const fold = foldChars.join('');
  const flatFold = flatChars.join('');
  const foldToNorm = Int32Array.from(foldToNormList);
  const foldToRawStart = Int32Array.from(foldRawStartList);
  const foldToRawEnd = Int32Array.from(foldRawEndList);

  const rawToFold = new Int32Array(rawLen + 1);
  for (let r = 0; r <= rawLen; r += 1) {
    rawToFold[r] = normToFold[rawToNorm[r]!]!;
  }

  const lineStarts: number[] = [];
  const lineEnds: number[] = [];
  if (fold.length > 0) {
    let start = 0;
    for (let i = 0; i < fold.length; i += 1) {
      if (fold[i] === '\n') {
        lineStarts.push(start);
        lineEnds.push(i);
        start = i + 1;
      }
    }
    lineStarts.push(start);
    lineEnds.push(fold.length);
  }

  return {
    raw,
    norm,
    fold,
    flatFold,
    normToRawStart,
    normToRawEnd,
    rawToNorm,
    foldToNorm,
    foldToRawStart,
    foldToRawEnd,
    rawToFold,
    lineStarts,
    lineEnds,
  };
}

/** Normalize a single candidate value/anchor into single-line folded comparison text. */
export function normalizeInlineText(value: string): string {
  if (!value) return '';
  return normalizeWithOffsetMap(value).flatFold;
}

/** Binary search for the 0-based line index containing `foldIdx`. */
export function lineIndexAt(map: NormalizedTextWithOffsets, foldIdx: number): number {
  const count = map.lineStarts.length;
  if (count === 0) return 0;
  let lo = 0;
  let hi = count - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    if (map.lineStarts[mid]! <= foldIdx) {
      if (mid + 1 >= count || map.lineStarts[mid + 1]! > foldIdx) return mid;
      lo = mid + 1;
    } else {
      hi = mid - 1;
    }
  }
  return 0;
}

function hasWordBoundaryBefore(text: string, pos: number, needleFirst: string): boolean {
  if (pos <= 0) return true;
  if (!WORD_CHAR_RE.test(needleFirst) || CJK_CHAR_RE.test(needleFirst)) return true;
  const prev = text[pos - 1]!;
  return !WORD_CHAR_RE.test(prev) || CJK_CHAR_RE.test(prev);
}

function hasWordBoundaryAfter(text: string, endPos: number, needleLast: string): boolean {
  if (endPos >= text.length) return true;
  if (!WORD_CHAR_RE.test(needleLast) || CJK_CHAR_RE.test(needleLast)) return true;
  const next = text[endPos]!;
  return !WORD_CHAR_RE.test(next) || CJK_CHAR_RE.test(next);
}

interface TextMatch {
  readonly start: number;
  readonly end: number;
}

function findInSpan(
  haystack: string,
  spanStart: number,
  spanEnd: number,
  needle: string,
  wordBoundary: boolean,
): TextMatch | null {
  if (!needle || spanStart >= spanEnd || needle.length > spanEnd - spanStart) return null;
  const first = needle[0]!;
  const last = needle[needle.length - 1]!;
  let pos = spanStart;
  while (pos <= spanEnd - needle.length) {
    const found = haystack.indexOf(needle, pos);
    if (found < 0 || found + needle.length > spanEnd) return null;
    if (
      !wordBoundary ||
      (hasWordBoundaryBefore(haystack, found, first) &&
        hasWordBoundaryAfter(haystack, found + needle.length, last))
    ) {
      return { start: found, end: found + needle.length };
    }
    pos = found + 1;
  }
  return null;
}

function findEmailInSpan(
  foldText: string,
  spanStart: number,
  spanEnd: number,
  normalizedEmail: string,
): TextMatch | null {
  if (!normalizedEmail || spanStart >= spanEnd) return null;
  let pos = spanStart;
  while (pos <= spanEnd - normalizedEmail.length) {
    const found = foldText.indexOf(normalizedEmail, pos);
    if (found < 0 || found + normalizedEmail.length > spanEnd) return null;
    const end = found + normalizedEmail.length;
    const leftOk = found === 0 || !EMAIL_LEFT_CHAR_RE.test(foldText[found - 1]!);
    const rightOk = end >= foldText.length || !EMAIL_RIGHT_CHAR_RE.test(foldText[end]!);
    if (leftOk && rightOk) {
      return { start: found, end };
    }
    pos = found + 1;
  }
  return null;
}

function significantEntityTokens(nameKey: string): string[] {
  return nameKey
    .split(/[^\p{L}\p{N}]+/u)
    .filter((tok) => tok.length >= 2 && !CORPORATE_LEGAL_STOPWORDS.has(tok));
}

function isSameEntityHeading(candidateHeading: string, memberName: string): boolean {
  const candKey = directoryNameKey(candidateHeading);
  const memberKey = directoryNameKey(memberName);
  if (!candKey || !memberKey) return true;
  if (candKey === memberKey) return true;
  if (candKey.includes(memberKey) || memberKey.includes(candKey)) {
    const shorter = Math.min(candKey.length, memberKey.length);
    const longer = Math.max(candKey.length, memberKey.length);
    if (shorter >= 4 && shorter / longer >= 0.45) return true;
  }
  const candTokens = significantEntityTokens(candKey);
  const memberTokens = significantEntityTokens(memberKey);
  if (candTokens.length === 0 || memberTokens.length === 0) return true;
  const candSet = new Set(candTokens);
  const memberSet = new Set(memberTokens);
  if (candTokens.every((t) => memberSet.has(t)) || memberTokens.every((t) => candSet.has(t))) {
    return true;
  }
  return false;
}

function isGeographicLocationHeading(rawHeading: string): boolean {
  const trimmed = rawHeading.trim();
  if (trimmed.length < 4 || trimmed.length > 80) return false;
  if (isStandaloneLegalSuffixLine(trimmed)) return false;
  // Match "<City/Province> / <Country>" or "<City/Province>, <Country>" (e.g. "Sakarya / Türkiye")
  const slashIdx = trimmed.lastIndexOf('/');
  if (slashIdx > 1 && slashIdx < trimmed.length - 2) {
    const tail = trimmed.slice(slashIdx + 1).trim();
    const head = trimmed.slice(0, slashIdx).trim();
    if (head.split(/\s+/u).length <= 3 && tail.split(/\s+/u).length <= 3 && normalizeCountryValue(tail)) {
      return true;
    }
  }
  return false;
}

/**
 * Extract independent external registrable domains (eTLD+1) appearing on a single folded line,
 * strictly ignoring email domains (preceded by `@` or `mailto:`), directory self-domains, and
 * social/noise domains. Strictly linear O(L).
 */
function extractIndependentExternalDomainsFromLine(
  lineFold: string,
  sourceDirectoryDomain: string,
  secretariatDomains: ReadonlySet<string>,
): string[] {
  const domains: string[] = [];
  const seen = new Set<string>();

  const tryAddHost = (rawHost: string) => {
    const cleaned = rawHost.toLowerCase().replace(/^www\./u, '').replace(/\.$/u, '');
    if (!cleaned || !cleaned.includes('.') || cleaned.length > 253) return;
    const safeHost = directoryCardWebsiteHost(cleaned, sourceDirectoryDomain);
    if (!safeHost) return;
    for (const blocked of secretariatDomains) {
      if (safeHost === blocked || safeHost.endsWith(`.${blocked}`)) return;
    }
    const parsed = parseDomain(safeHost, { allowIcannDomains: true, allowPrivateDomains: false });
    if (!parsed.isIcann || !parsed.domain) return;
    const reg = parsed.domain;
    if (!seen.has(reg)) {
      seen.add(reg);
      domains.push(reg);
    }
  };

  // Scan explicit `http://`, `https://`, and `www.` URLs linearly
  let i = 0;
  const len = lineFold.length;
  while (i < len) {
    let hostStart = -1;
    if (lineFold.startsWith('https://', i)) {
      hostStart = i + 8;
    } else if (lineFold.startsWith('http://', i)) {
      hostStart = i + 7;
    } else if (
      lineFold.startsWith('www.', i) &&
      (i === 0 || (!DOMAIN_CHAR_RE.test(lineFold[i - 1]!) && lineFold[i - 1] !== '@'))
    ) {
      hostStart = i;
    }
    if (hostStart >= 0) {
      let end = hostStart;
      while (end < len && DOMAIN_CHAR_RE.test(lineFold[end]!)) end += 1;
      const host = lineFold.slice(hostStart, end);
      if (host.includes('.')) {
        tryAddHost(host);
      }
      i = Math.max(end, i + 4);
      continue;
    }
    i += 1;
  }

  return domains;
}

function checkPartialNameOnHeading(
  map: NormalizedTextWithOffsets,
  nameMatch: TextMatch,
  nameFold: string,
  headingLineSet: ReadonlySet<number>,
): boolean {
  const lineIdx = lineIndexAt(map, nameMatch.start);
  const lineEndIdx = lineIndexAt(map, Math.max(nameMatch.start, nameMatch.end - 1));
  if (lineIdx !== lineEndIdx) return false; // multi-line name span

  const lineStart = map.lineStarts[lineIdx]!;
  const lineEnd = map.lineEnds[lineIdx]!;
  const lineText = map.fold.slice(lineStart, lineEnd);
  const relStart = nameMatch.start - lineStart;
  const relEnd = nameMatch.end - lineStart;

  // Locate the enclosing segment delimited by `|`, `<`, `>`, `;`, `\t`
  let segStart = relStart;
  while (segStart > 0 && !'|<>;'.includes(lineText[segStart - 1]!)) segStart -= 1;
  let segEnd = relEnd;
  while (segEnd < lineText.length && !'|<>;'.includes(lineText[segEnd]!)) segEnd += 1;

  const rawSeg = lineText.slice(segStart, segEnd).trim();
  const isHeadingLike =
    headingLineSet.has(lineIdx) ||
    (rawSeg.length <= 100 &&
      !rawSeg.includes('@') &&
      !rawSeg.includes('http://') &&
      !rawSeg.includes('https://') &&
      !/\d{7,}/u.test(rawSeg));

  if (!isHeadingLike) return false;

  // Strip optional leading list numbering ("1. ", "12) ") or trailing badge ("(Gold Member)")
  const cleanedSeg = cleanDirectoryCardName(rawSeg);
  if (!cleanedSeg) return false;
  const cleanedSegFold = normalizeInlineText(cleanedSeg);
  if (cleanedSegFold.length <= nameFold.length) return false;

  // Check if name is followed immediately by a space + more words inside the SAME unbroken heading
  const afterChar = lineText[relEnd];
  const beforeChar = relStart > segStart ? lineText[relStart - 1] : undefined;
  const afterRest = lineText.slice(relEnd, segEnd).trim();
  const beforeRest = lineText.slice(segStart, relStart).trim();

  // If separated by explicit punctuation delimiter (dash/comma/paren/colon), allow (e.g. "Acme GmbH - Berlin")
  const afterDelimited =
    afterChar === undefined ||
    afterRest.length === 0 ||
    /^[\s]*[-–—,:([/]/.test(lineText.slice(relEnd, segEnd));
  const beforeDelimited =
    beforeChar === undefined ||
    beforeRest.length === 0 ||
    /[-–—,:)\]/]\s*$/.test(lineText.slice(segStart, relStart)) ||
    /^\d{1,4}[.)]?$/u.test(beforeRest);

  if (afterDelimited && beforeDelimited) return false;

  // Inside a clean company heading segment, if there is non-delimited adjacent text
  // that is part of the cleaned company name itself (not a field label prefix like "Company: "),
  // treat as a partial name match!
  if (!beforeDelimited && beforeRest.length >= 2 && !classifyDirectoryLabel(beforeRest)) {
    // Prefix words were omitted (e.g. "Industrial GmbH" from "Apex Industrial GmbH")
    const beforeClean = normalizeInlineText(beforeRest);
    if (cleanedSegFold.startsWith(beforeClean) && nameFold.length < cleanedSegFold.length * 0.88) {
      return true;
    }
  }
  if (!afterDelimited && afterRest.length >= 2) {
    // Suffix words were omitted (e.g. "Apex" from "Apex Industrial GmbH" or "Acme" from "Acme GmbH")
    if (cleanedSegFold.startsWith(nameFold) && nameFold.length < cleanedSegFold.length * 0.88) {
      // Allow only when the trailing text is purely a standalone country/region or badge
      const remainder = cleanedSegFold.slice(nameFold.length).trim();
      if (remainder.length >= 2) {
        return true;
      }
    }
  }
  return false;
}

function phoneDigitsForMatching(raw: string): { hasPlus: boolean; digits: string } | null {
  let text = safeDecodeURIComponent(raw)
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
    .trim()
    .replace(/^(?:tel|callto)\s*:\s*/iu, '');
  // Strip trailing extension notation ("ext. 102", "x102", "durchwahl 5")
  text = text.replace(/\s*(?:ext\.?|extension|x|durchwahl|app\.?|int\.?)\s*\d{1,6}$/iu, '').trim();
  const hasPlus = text.startsWith('+');
  // Reject obvious date/year-range shapes like "2020-2026" or "2026-12-07"
  if (/^\d{4}\s*[-/]\s*\d{4}$/u.test(text) || /^\d{4}-\d{2}-\d{2}$/u.test(text)) {
    return null;
  }
  const digits = text.replace(/\D+/gu, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return { hasPlus, digits };
}

function phoneSecretariatKeys(digits: string): string[] {
  const keys = new Set<string>([digits]);
  if (digits.startsWith('00') && digits.length >= 9) keys.add(digits.slice(2));
  if (digits.length >= 9) keys.add(digits.slice(-9));
  if (digits.length >= 8) keys.add(digits.slice(-8));
  return [...keys];
}

function detectDialCodeCountry(normalizedPhone: string): string | undefined {
  const compact = normalizedPhone.replace(/[\s()-]+/gu, '');
  const m = /^(?:\+|00)([1-9]\d{0,2})/u.exec(compact);
  if (!m) return undefined;
  const prefix = m[1]!;
  for (const [code, iso] of DIAL_CODE_COUNTRY) {
    if (prefix.startsWith(code)) return iso;
  }
  return undefined;
}

function classifyClosestLabelInWindow(
  windowText: string,
): 'phone' | 'fax' | 'tax' | 'none' {
  WINDOW_LABEL_RE.lastIndex = 0;
  let lastKind: 'phone' | 'fax' | 'tax' | 'none' = 'none';
  let m: RegExpExecArray | null;
  while ((m = WINDOW_LABEL_RE.exec(windowText)) !== null) {
    const token = m[1]!.trim();
    if (COMBINED_TEL_FAX_LABEL_RE.test(token)) {
      lastKind = 'phone';
    } else if (PURE_FAX_LABEL_RE.test(token)) {
      lastKind = 'fax';
    } else if (TAX_ID_LABEL_RE.test(token)) {
      lastKind = 'tax';
    } else {
      lastKind = 'phone';
    }
  }
  return lastKind;
}

function isPhoneSepChar(code: number): boolean {
  return (
    code === 0x20 || // space
    code === 0x2d || // -
    code === 0x2e || // .
    code === 0x2f || // /
    code === 0x28 || // (
    code === 0x29 // )
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

interface PhoneSpanHit {
  readonly start: number;
  readonly end: number;
  readonly labelKind: 'phone' | 'fax' | 'tax' | 'none';
}

/**
 * Linear scan inside `fold[spanStart..spanEnd)` for every contiguous phone span (<= 36 chars)
 * whose leading `+` and digit sequence matches the candidate phone (with safe handling for
 * European trunk `(0)` after `+CC`), returning label context for each hit.
 */
function findPhoneSpansInRange(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  target: { readonly hasPlus: boolean; readonly digits: string },
): PhoneSpanHit[] {
  const fold = map.fold;
  const hits: PhoneSpanHit[] = [];
  const targetDigits = target.digits;
  const targetLen = targetDigits.length;

  for (let i = spanStart; i < spanEnd; i += 1) {
    const code = fold.charCodeAt(i);
    if (target.hasPlus) {
      if (code !== 0x2b /* '+' */) continue;
    } else {
      if (!isAsciiDigit(code)) continue;
      // Ensure not starting inside a longer digit sequence
      if (i > spanStart && isAsciiDigit(fold.charCodeAt(i - 1))) continue;
    }

    const maxEnd = Math.min(spanEnd, i + MAX_PHONE_RAW_SPAN_CHARS);
    let pos = target.hasPlus ? i + 1 : i;
    let dIdx = 0;
    let lastDigitEnd = -1;
    let skippedTrunkZero = false;

    while (pos < maxEnd && dIdx < targetLen) {
      const c = fold.charCodeAt(pos);
      if (isAsciiDigit(c)) {
        if (fold[pos] === targetDigits[dIdx]) {
          dIdx += 1;
          lastDigitEnd = pos + 1;
          pos += 1;
          continue;
        }
        break;
      }
      // Support European trunk `(0)` right after `+CC` when candidate dropped `(0)`
      if (
        target.hasPlus &&
        !skippedTrunkZero &&
        dIdx >= 1 &&
        dIdx <= 3 &&
        fold.startsWith('(0)', pos)
      ) {
        skippedTrunkZero = true;
        pos += 3;
        continue;
      }
      if (isPhoneSepChar(c)) {
        pos += 1;
        continue;
      }
      break;
    }

    if (dIdx !== targetLen || lastDigitEnd < 0) continue;
    // Reject if immediately followed by another digit (prevents prefix match of a longer number)
    if (lastDigitEnd < spanEnd && isAsciiDigit(fold.charCodeAt(lastDigitEnd))) continue;
    // If candidate did NOT have '+', reject if preceded by a digit or a `+<CC> ` international prefix
    const lineIdx = lineIndexAt(map, i);
    const curLineStart = map.lineStarts[lineIdx]!;
    const curLineEnd = map.lineEnds[lineIdx]!;
    if (!target.hasPlus && i > curLineStart) {
      if (isAsciiDigit(fold.charCodeAt(i - 1))) continue;
      const prePrefix = fold.slice(Math.max(curLineStart, i - 6), i);
      if (/\+\d{1,3}[\s().\-/]+$/u.test(prePrefix)) continue;
    }

    // Inspect left label window (same line, or previous line if number starts right after line break)
    const windowStart = Math.max(curLineStart, i - PHONE_LABEL_WINDOW_CHARS);
    let leftWindow = fold.slice(windowStart, i);

    if (leftWindow.replace(/[^a-z0-9\p{L}]+/gu, '').length === 0 && lineIdx > 0) {
      const prevLineStart = map.lineStarts[lineIdx - 1]!;
      const prevLineEnd = map.lineEnds[lineIdx - 1]!;
      if (prevLineStart >= spanStart) {
        const prevSliceStart = Math.max(prevLineStart, prevLineEnd - PHONE_LABEL_WINDOW_CHARS);
        leftWindow = `${fold.slice(prevSliceStart, prevLineEnd)} ${leftWindow}`;
      }
    }

    let labelKind = classifyClosestLabelInWindow(leftWindow);
    if (labelKind !== 'fax') {
      const rightTail = fold.slice(lastDigitEnd, Math.min(curLineEnd, lastDigitEnd + 16));
      if (PHONE_TAIL_FAX_RE.test(rightTail)) {
        labelKind = 'fax';
      }
    }

    hits.push({ start: i, end: lastDigitEnd, labelKind });
    i = lastDigitEnd - 1;
  }

  return hits;
}

function phoneMatchesAnchorText(
  anchorFold: string,
  target: { readonly hasPlus: boolean; readonly digits: string },
): { matched: boolean; labelKind: 'phone' | 'fax' | 'tax' | 'none' } {
  const anchorMap = normalizeWithOffsetMap(anchorFold);
  const hits = findPhoneSpansInRange(anchorMap, 0, anchorMap.fold.length, target);
  if (hits.length === 0) return { matched: false, labelKind: 'none' };
  const nonFax = hits.find((h) => h.labelKind !== 'fax' && h.labelKind !== 'tax');
  if (nonFax) return { matched: true, labelKind: nonFax.labelKind };
  return { matched: true, labelKind: hits[0]!.labelKind };
}

function isValidVerifiedPersonName(rawName: string, companyName: string): string | undefined {
  const trimmed = rawName
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (trimmed.length < 2 || trimmed.length > 140) return undefined;
  if (/@|https?:\/\/|www\.|\d|[|<>;/]/iu.test(trimmed)) return undefined;
  if (PERSON_LEGAL_SUFFIX_RE.test(trimmed)) return undefined;
  if (isPlaceholderContact({ fullName: trimmed }) || isJunkContactCandidate({ fullName: trimmed })) {
    return undefined;
  }

  const stripped = trimmed
    .replace(PERSON_HONORIFIC_PREFIX_RE, '')
    .replace(PERSON_HONORIFIC_SUFFIX_RE, '')
    .trim();
  if (stripped.length < 2) return undefined;

  // Reject pure CJK or Latin department / role strings
  const isCjk = CJK_CHAR_RE.test(stripped) && !/[A-Za-z]/u.test(stripped);
  if (isCjk) {
    const compact = stripped.replace(/\s+/gu, '');
    if (compact.length < 2 || compact.length > 6) return undefined;
    return trimmed;
  }

  if (personNameParts(stripped) === null) return undefined;

  const words = stripped
    .split(/[\s,]+/u)
    .map((w) =>
      w
        .normalize('NFD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase()
        .replace(/[^a-z]/gu, ''),
    )
    .filter(Boolean);

  if (words.length < 2 || words.length > 6) return undefined;
  if (words.every((w) => NON_PERSON_DEPARTMENT_OR_ROLE_WORDS.has(w))) return undefined;
  if (words.some((w) => w === 'department' || w === 'division' || w === 'secretariat' || w === 'switchboard' || w === 'headquarters')) {
    return undefined;
  }

  // Reject exact equality to a multi-word / corporate company name
  const compNorm = normalizeCompanyName(companyName);
  const personNorm = normalizeCompanyName(stripped);
  if (compNorm && personNorm && compNorm === personNorm && PERSON_LEGAL_SUFFIX_RE.test(companyName)) {
    return undefined;
  }

  return trimmed;
}

function isValidVerifiedTitle(rawTitle: string): string | undefined {
  const trimmed = rawTitle
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (trimmed.length < 2 || trimmed.length > 160) return undefined;
  if (/@|https?:\/\/|mailto:|tel:/iu.test(trimmed)) return undefined;
  if (/\d{6,}/u.test(trimmed)) return undefined;
  if (isJunkContactCandidate({ title: trimmed })) return undefined;
  return trimmed;
}

function isSecretariatEmail(
  email: string,
  secretariatDomains: ReadonlySet<string>,
  secretariatEmails: ReadonlySet<string>,
): boolean {
  if (secretariatEmails.has(email)) return true;
  const domain = normalizeDomain(email.split('@')[1]);
  if (!domain) return true;
  for (const blocked of secretariatDomains) {
    if (domain === blocked || domain.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function isSecretariatPhone(digits: string, secretariatPhoneDigits: ReadonlySet<string>): boolean {
  if (secretariatPhoneDigits.size === 0) return false;
  return phoneSecretariatKeys(digits).some((k) => secretariatPhoneDigits.has(k));
}

function verifyWebsiteUrlInSpan(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  rawWebsite: string,
  rawAnchor: string | undefined,
  sourceDirectoryDomain: string,
  secretariatDomains: ReadonlySet<string>,
): { url?: string; domain?: string; dropReason?: string } {
  const anchorFold = normalizeInlineText(rawAnchor ?? '');
  if (!anchorFold) return { dropReason: 'website.missing_anchor' };
  const anchorMatch = findInSpan(map.flatFold, spanStart, spanEnd, anchorFold, false);
  if (!anchorMatch) return { dropReason: 'website.anchor_out_of_span' };

  const trimmed = rawWebsite.trim();
  if (!trimmed || trimmed.includes('@') || /^mailto:/iu.test(trimmed)) {
    return { dropReason: 'website.invalid_url' };
  }

  const withScheme = /^https?:\/\//iu.test(trimmed) ? trimmed : `https://${trimmed}`;
  const parsed = URL.parse(withScheme);
  if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) {
    return { dropReason: 'website.invalid_url' };
  }
  if (parsed.username || parsed.password) {
    return { dropReason: 'website.invalid_url' };
  }

  const normalizedDomain = normalizeDirectoryCardWebsiteDomain(trimmed, sourceDirectoryDomain);
  if (!normalizedDomain) {
    return { dropReason: 'website.secretariat_or_noise' };
  }
  for (const blocked of secretariatDomains) {
    if (normalizedDomain === blocked || normalizedDomain.endsWith(`.${blocked}`)) {
      return { dropReason: 'website.secretariat_or_noise' };
    }
  }

  const hostWithoutWww = parsed.hostname.toLowerCase().replace(/^www\./u, '');
  const spanSlice = map.flatFold.slice(spanStart, spanEnd);

  // Locate every occurrence of `hostWithoutWww` inside the member's span and distinguish
  // independent website mentions from email-only `@domain` occurrences.
  let sawEmailOnly = false;
  let sawIndependentHost = false;
  let matchedPath = false;
  const nonRootPath =
    parsed.pathname && parsed.pathname !== '/'
      ? parsed.pathname.toLowerCase().replace(/\/+$/u, '')
      : '';

  let pos = 0;
  while (pos <= spanSlice.length - hostWithoutWww.length) {
    const idx = spanSlice.indexOf(hostWithoutWww, pos);
    if (idx < 0) break;
    const end = idx + hostWithoutWww.length;
    const prevChar = idx > 0 ? spanSlice[idx - 1]! : '';
    const nextChar = end < spanSlice.length ? spanSlice[end]! : '';

    // Check left/right host boundaries (allowing leading `www.` or `//` or space/delimiter)
    const leftIsWww = idx >= 4 && spanSlice.slice(idx - 4, idx) === 'www.';
    const charBeforeHostOrWww = leftIsWww
      ? idx >= 5
        ? spanSlice[idx - 5]!
        : ''
      : prevChar;

    const rightOk = !nextChar || !DOMAIN_CHAR_RE.test(nextChar);
    const leftBoundaryOk =
      !charBeforeHostOrWww ||
      charBeforeHostOrWww === '@' ||
      !/[a-z0-9-]/u.test(charBeforeHostOrWww);

    if (rightOk && leftBoundaryOk) {
      if (charBeforeHostOrWww === '@') {
        sawEmailOnly = true;
      } else {
        // Also ensure not immediately after `mailto:...@`
        sawIndependentHost = true;
        if (!nonRootPath) {
          matchedPath = true;
        } else {
          const afterHost = spanSlice.slice(end, Math.min(spanSlice.length, end + nonRootPath.length + 16));
          if (afterHost.startsWith(nonRootPath)) {
            matchedPath = true;
          }
        }
      }
    }
    pos = idx + 1;
  }

  // Also require the anchor itself to contain the independent host (not just `@host`)
  const anchorHostIdx = anchorFold.indexOf(hostWithoutWww);
  const anchorHasIndependentHost = (() => {
    let p = anchorHostIdx;
    while (p >= 0) {
      const leftWww = p >= 4 && anchorFold.slice(p - 4, p) === 'www.';
      const chBefore = leftWww ? (p >= 5 ? anchorFold[p - 5]! : '') : p > 0 ? anchorFold[p - 1]! : '';
      const chAfter = p + hostWithoutWww.length < anchorFold.length ? anchorFold[p + hostWithoutWww.length]! : '';
      if (chBefore !== '@' && (!chBefore || !/[a-z0-9-]/u.test(chBefore)) && (!chAfter || !DOMAIN_CHAR_RE.test(chAfter))) {
        return true;
      }
      p = anchorFold.indexOf(hostWithoutWww, p + 1);
    }
    return false;
  })();

  if (!sawIndependentHost || !anchorHasIndependentHost) {
    if (sawEmailOnly || anchorFold.includes(`@${hostWithoutWww}`)) {
      return { dropReason: 'website.from_email_only' };
    }
    return { dropReason: 'website.out_of_span' };
  }

  if (nonRootPath && !matchedPath) {
    return { dropReason: 'website.path_not_verbatim' };
  }

  return {
    url: parsed.href,
    domain: normalizedDomain,
  };
}

function verifyDetailUrlInSpan(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  rawDetailUrl: string,
  rawAnchor: string | undefined,
  pageUrl: string,
): { url?: string; dropReason?: string } {
  const anchorFold = normalizeInlineText(rawAnchor ?? '');
  if (!anchorFold) return { dropReason: 'detail_url.missing_anchor' };
  if (!findInSpan(map.flatFold, spanStart, spanEnd, anchorFold, false)) {
    return { dropReason: 'detail_url.anchor_out_of_span' };
  }
  const validated = validateDirectoryDetailUrl(rawDetailUrl, pageUrl);
  if (!validated) return { dropReason: 'detail_url.invalid' };

  const parsed = URL.parse(validated);
  const urlFold = normalizeInlineText(validated);
  const pathFold = parsed ? normalizeInlineText(`${parsed.pathname}${parsed.search}`) : '';

  const inSpan =
    Boolean(findInSpan(map.flatFold, spanStart, spanEnd, urlFold, false)) ||
    (pathFold.length >= 2 && Boolean(findInSpan(map.flatFold, spanStart, spanEnd, pathFold, false)));
  const inAnchor =
    anchorFold.includes(urlFold) ||
    (pathFold.length >= 2 && anchorFold.includes(pathFold));

  if (!inSpan || !inAnchor) {
    return { dropReason: 'detail_url.out_of_span' };
  }
  return { url: validated };
}

function verifyEmailInSpan(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  rawEmail: string,
  rawAnchor: string | undefined,
  secretariatDomains: ReadonlySet<string>,
  secretariatEmails: ReadonlySet<string>,
): { email?: string; dropReason?: string } {
  const anchorFold = normalizeInlineText(rawAnchor ?? '');
  if (!anchorFold) return { dropReason: 'email.missing_anchor' };
  if (!findInSpan(map.flatFold, spanStart, spanEnd, anchorFold, false)) {
    return { dropReason: 'email.anchor_out_of_span' };
  }

  const stripped = safeDecodeURIComponent(
    decodeHtmlEntities(rawEmail)
      .normalize('NFKC')
      .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
      .trim()
      .replace(/^mailto:\s*/iu, '')
      .split(/[?#]/u, 1)[0] ?? '',
  );

  const normalized = normalizeCandidateEmail(stripped, {
    requireIcannTld: true,
    rejectWwwHost: true,
  });
  if (!normalized || isTelemetryOrHexEmail(normalized)) {
    return { dropReason: 'email.invalid' };
  }
  if (isSecretariatEmail(normalized, secretariatDomains, secretariatEmails)) {
    return { dropReason: 'email.secretariat' };
  }

  // Require exact email verbatim in both member span and anchor with strict boundaries
  if (!findEmailInSpan(map.flatFold, spanStart, spanEnd, normalized)) {
    return { dropReason: 'email.out_of_span' };
  }
  if (!findEmailInSpan(anchorFold, 0, anchorFold.length, normalized)) {
    return { dropReason: 'email.anchor_out_of_span' };
  }
  return { email: normalized };
}

function verifyPhoneInSpan(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  rawPhone: string,
  rawAnchor: string | undefined,
  secretariatPhoneDigits: ReadonlySet<string>,
): { phone?: string; digits?: string; countryHint?: string; dropReason?: string } {
  const anchorFold = normalizeInlineText(rawAnchor ?? '');
  if (!anchorFold) return { dropReason: 'phone.missing_anchor' };
  if (!findInSpan(map.flatFold, spanStart, spanEnd, anchorFold, false)) {
    return { dropReason: 'phone.anchor_out_of_span' };
  }

  const target = phoneDigitsForMatching(rawPhone);
  if (!target) return { dropReason: 'phone.invalid' };
  if (isSecretariatPhone(target.digits, secretariatPhoneDigits)) {
    return { dropReason: 'phone.secretariat' };
  }

  // Check anchor itself for phone presence and fax/tax labels
  const anchorCheck = phoneMatchesAnchorText(anchorFold, target);
  if (!anchorCheck.matched) {
    return { dropReason: 'phone.anchor_out_of_span' };
  }
  if (anchorCheck.labelKind === 'fax') {
    return { dropReason: 'phone.fax_label' };
  }
  if (anchorCheck.labelKind === 'tax') {
    return { dropReason: 'phone.tax_or_id_label' };
  }

  // Locate contiguous number span in member range and inspect 40-char preceding label window
  const hits = findPhoneSpansInRange(map, spanStart, spanEnd, target);
  if (hits.length === 0) {
    return { dropReason: 'phone.out_of_span' };
  }
  const cleanHit = hits.find((h) => h.labelKind !== 'fax' && h.labelKind !== 'tax');
  if (!cleanHit) {
    const anyFax = hits.some((h) => h.labelKind === 'fax');
    return { dropReason: anyFax ? 'phone.fax_label' : 'phone.tax_or_id_label' };
  }

  const cleanedPhone = safeDecodeURIComponent(rawPhone)
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\u2060\uFEFF]/gu, '')
    .replace(/^(?:tel|callto)\s*:\s*/iu, '')
    .replace(/\s+/gu, ' ')
    .trim();

  return {
    phone: cleanedPhone,
    digits: target.digits,
    countryHint: detectDialCodeCountry(cleanedPhone),
  };
}

function verifyAddressInSpan(
  map: NormalizedTextWithOffsets,
  spanStart: number,
  spanEnd: number,
  rawAddress: string,
  rawAnchor: string | undefined,
  options: {
    readonly companyName: string;
    readonly phoneCountryHint?: string;
    readonly catalogSingleCountry?: string;
    readonly pageTldCountryHint?: string;
    readonly pageLangHint?: string;
    readonly secretariatAddressFingerprints: ReadonlySet<string>;
  },
): { address?: DirectoryAddress; dropReason?: string } {
  const anchorRaw = (rawAnchor ?? '').trim();
  if (!anchorRaw) return { dropReason: 'address.missing_anchor' };

  // Check anchor verbatim in span (support single-block anchor or ordered multi-line split-column anchor)
  const anchorSingleFold = normalizeInlineText(anchorRaw);
  const anchorFullMatched =
    anchorSingleFold.length > 0 &&
    Boolean(findInSpan(map.flatFold, spanStart, spanEnd, anchorSingleFold, false));

  if (!anchorFullMatched) {
    const anchorLines = anchorRaw
      .replace(/\r\n?/gu, '\n')
      .split('\n')
      .map((l) => normalizeInlineText(l))
      .filter(Boolean);
    if (anchorLines.length === 0 || anchorLines.length > MAX_ADDRESS_LINES) {
      return { dropReason: 'address.anchor_out_of_span' };
    }
    let aCursor = spanStart;
    for (const line of anchorLines) {
      const m = findInSpan(map.flatFold, aCursor, spanEnd, line, false);
      if (!m) return { dropReason: 'address.anchor_out_of_span' };
      aCursor = m.end;
    }
  }

  const rawLines = rawAddress
    .replace(/\r\n?/gu, '\n')
    .split('\n')
    .map((l) => l.replace(/[ \t\u00A0]+/gu, ' ').trim())
    .filter(Boolean);

  if (rawLines.length === 0) return { dropReason: 'address.parse_failed' };
  if (rawLines.length > MAX_ADDRESS_LINES) return { dropReason: 'address.too_many_lines' };

  let cursor = spanStart;
  for (const line of rawLines) {
    if (ADDRESS_CONTACT_NOISE_RE.test(line)) {
      return { dropReason: 'address.contains_contact_noise' };
    }
    const lineFold = normalizeInlineText(line);
    if (!lineFold) continue;
    const match = findInSpan(map.flatFold, cursor, spanEnd, lineFold, false);
    if (!match) {
      return { dropReason: 'address.out_of_span' };
    }
    cursor = match.end;
  }

  const normalizedRaw = rawLines.join('\n').normalize('NFKC');
  const parsed = parseDirectoryCardAddress(normalizedRaw, {
    companyName: options.companyName,
    phoneCountryHint: options.phoneCountryHint,
    catalogSingleCountry: options.catalogSingleCountry,
    pageTldCountryHint: options.pageTldCountryHint,
    pageLangHint: options.pageLangHint,
  });
  if (!parsed) return { dropReason: 'address.parse_failed' };

  const validated = readDirectoryAddress(parsed);
  if (!validated) return { dropReason: 'address.parse_failed' };

  const fp = addressSecretariatFingerprint(validated);
  if (fp && options.secretariatAddressFingerprints.has(fp)) {
    return { dropReason: 'address.secretariat' };
  }

  return { address: validated };
}

/**
 * Verify model-extracted directory members against verbatim text `T` using
 * monotonic non-overlapping spans, entity/domain sentinels, per-field verbatim
 * + anchor checks, secretariat exclusions, and deterministic address parsing.
 */
export function verifyDirectoryModelMembers(
  response: Pick<RawDirectoryModelResponse, 'members'>,
  options: VerifyDirectoryModelMembersOptions,
): VerifyDirectoryModelMembersResult {
  const droppedFields: Record<string, number> = {};
  const cardRejections: { ordinal: number; clause: string }[] = [];

  const recordDrop = (reason: string) => {
    if (!REASON_CODE_RE.test(reason)) return;
    droppedFields[reason] = (droppedFields[reason] ?? 0) + 1;
  };

  const rawMembers = Array.isArray(response?.members)
    ? response.members.slice(0, MAX_CANDIDATE_MEMBERS)
    : [];

  if (rawMembers.length === 0 || !options.verbatimText) {
    return {
      members: [],
      summary: {
        rawMembers: rawMembers.length,
        verifiedMembers: 0,
        droppedFields,
      },
      cardRejections,
    };
  }

  const map = normalizeWithOffsetMap(options.verbatimText);
  const sourceDirectoryDomain = normalizeDomain(options.pageUrl) ?? '';
  const catalogEntry = sourceDirectoryDomain
    ? findAssociationDirectoryByDomain(sourceDirectoryDomain)
    : undefined;
  const catalogSingleCountry =
    options.catalogSingleCountry ??
    (catalogEntry && !catalogEntry.internationalMembers ? catalogEntry.countryIso : undefined);

  const secretariatDomains = new Set<string>(options.secretariat?.domains ?? []);
  if (sourceDirectoryDomain) {
    secretariatDomains.add(sourceDirectoryDomain);
    for (const d of catalogEntry?.selfRelatedDomains ?? []) {
      secretariatDomains.add(d.toLowerCase());
    }
  }
  const secretariatEmails = new Set<string>(options.secretariat?.emails ?? []);
  const secretariatPhoneDigits = new Set<string>(options.secretariat?.phoneDigits ?? []);
  const secretariatAddressFingerprints = new Set<string>(
    options.secretariat?.addressFingerprints ?? [],
  );

  // Map DOM heading sentinels + text-derived legal-suffix lines to 0-based line indices in `map`
  interface HeadingLineInfo {
    readonly text: string;
    readonly source: 'heading_tag' | 'name_class' | 'table_first_cell' | 'legal_suffix_line';
    readonly headingLevel?: number;
  }
  const headingLineMeta = new Map<number, HeadingLineInfo>();
  for (const sentinel of options.headingSentinels ?? []) {
    if (sentinel.lineStart < 0 || sentinel.lineStart > map.raw.length) continue;
    const foldPos = map.rawToFold[sentinel.lineStart]!;
    const lIdx = lineIndexAt(map, Math.min(foldPos, Math.max(0, map.fold.length - 1)));
    if (!headingLineMeta.has(lIdx)) {
      headingLineMeta.set(lIdx, {
        text: sentinel.text,
        source: sentinel.source,
        headingLevel: sentinel.headingLevel,
      });
    }
  }
  for (let lIdx = 0; lIdx < map.lineStarts.length; lIdx += 1) {
    if (headingLineMeta.has(lIdx)) continue;
    const rawLineStart = map.foldToRawStart[map.lineStarts[lIdx]!] ?? 0;
    const lineEndFold = map.lineEnds[lIdx]!;
    const rawLineEnd =
      lineEndFold > map.lineStarts[lIdx]!
        ? (map.foldToRawEnd[lineEndFold - 1] ?? rawLineStart)
        : rawLineStart;
    const lineNorm = map.norm.slice(
      map.foldToNorm[map.lineStarts[lIdx]!] ?? 0,
      lineEndFold > map.lineStarts[lIdx]! ? (map.foldToNorm[lineEndFold - 1]! + 1) : 0,
    );
    const candidateLine = lineNorm || map.raw.slice(rawLineStart, rawLineEnd);
    if (isStandaloneLegalSuffixLine(candidateLine)) {
      headingLineMeta.set(lIdx, {
        text: candidateLine,
        source: 'legal_suffix_line',
      });
    }
  }
  const headingLineSet = new Set<number>(headingLineMeta.keys());

  // Pass 1: Monotonic name anchoring (`H_0 < H_1 < ... < H_{k-1}`)
  interface AnchoredMember {
    readonly rawOrdinal: number;
    readonly candidate: RawDirectoryModelMember;
    readonly cleanedName: string;
    readonly nameStart: number;
    readonly nameEnd: number;
    readonly lineIdx: number;
    multiCompanyLine: boolean;
  }

  const anchored: AnchoredMember[] = [];
  let cursor = 0;

  for (let i = 0; i < rawMembers.length; i += 1) {
    const candidate = rawMembers[i]!;
    const rawName = typeof candidate.name === 'string' ? candidate.name.trim() : '';
    const cleanedName = cleanDirectoryCardName(rawName);

    if (
      !cleanedName ||
      isDirectoryCardNoiseEntry({
        name: cleanedName,
        sourceDirectoryDomain,
      })
    ) {
      cardRejections.push({ ordinal: i + 1, clause: 'model.noise_entry' });
      continue;
    }

    const nameFold = normalizeInlineText(rawName);
    const cleanedNameFold = normalizeInlineText(cleanedName);
    const anchorFold = normalizeInlineText(candidate.name_anchor ?? '');

    if (!nameFold || !anchorFold) {
      cardRejections.push({ ordinal: i + 1, clause: 'model.name_not_verbatim' });
      continue;
    }

    // Require `name_anchor` to contain `name` (with word boundaries) AND match verbatim at >= cursor
    const activeNameFold = findInSpan(anchorFold, 0, anchorFold.length, nameFold, true)
      ? nameFold
      : cleanedNameFold && findInSpan(anchorFold, 0, anchorFold.length, cleanedNameFold, true)
        ? cleanedNameFold
        : null;

    if (!activeNameFold) {
      cardRejections.push({ ordinal: i + 1, clause: 'model.name_not_verbatim' });
      continue;
    }

    const nameInAnchor = findInSpan(anchorFold, 0, anchorFold.length, activeNameFold, true)!;

    // Locate `anchorFold` in `flatFold[cursor..]` ensuring word boundaries on `name` inside `flatFold`.
    // If an earlier occurrence is a partial heading match (e.g. `<img alt="Logo of Acme GmbH">`
    // immediately above the actual heading `Acme GmbH`), continue scanning forward for the full match.
    let matchedName: TextMatch | null = null;
    let sawPartialMatch = false;
    let searchPos = cursor;
    while (searchPos <= map.flatFold.length - anchorFold.length) {
      const aMatch = findInSpan(map.flatFold, searchPos, map.flatFold.length, anchorFold, false);
      if (!aMatch) break;
      const nStart = aMatch.start + nameInAnchor.start;
      const nEnd = nStart + activeNameFold.length;
      if (
        hasWordBoundaryBefore(map.flatFold, nStart, activeNameFold[0]!) &&
        hasWordBoundaryAfter(map.flatFold, nEnd, activeNameFold[activeNameFold.length - 1]!)
      ) {
        const candidateMatch: TextMatch = { start: nStart, end: nEnd };
        if (checkPartialNameOnHeading(map, candidateMatch, activeNameFold, headingLineSet)) {
          sawPartialMatch = true;
          searchPos = aMatch.start + 1;
          continue;
        }
        matchedName = candidateMatch;
        break;
      }
      searchPos = aMatch.start + 1;
    }

    if (!matchedName) {
      cardRejections.push({
        ordinal: i + 1,
        clause: sawPartialMatch ? 'model.name_partial_match' : 'model.name_not_verbatim',
      });
      continue;
    }

    const lineIdx = lineIndexAt(map, matchedName.start);
    anchored.push({
      rawOrdinal: i + 1,
      candidate,
      cleanedName,
      nameStart: matchedName.start,
      nameEnd: matchedName.end,
      lineIdx,
      multiCompanyLine: false,
    });
    cursor = matchedName.end;
  }

  // Flag consecutive members sharing the exact same line (`model.multi_company_line`)
  for (let i = 1; i < anchored.length; i += 1) {
    if (anchored[i]!.lineIdx === anchored[i - 1]!.lineIdx) {
      anchored[i - 1]!.multiCompanyLine = true;
      anchored[i]!.multiCompanyLine = true;
    }
  }

  // Pass 2: Compute disjoint member spans `[ownLine_i, E_i)` with heading & external-domain sentinels,
  // then verify every field strictly inside its own member span.
  interface MutableVerifiedMember {
    ordinal: number;
    name: string;
    websiteUrl?: string;
    websiteDomain?: string;
    detailUrl?: string;
    contacts: DirectoryCardContact[];
    channels: DirectoryCardChannel[];
    address?: DirectoryAddress;
    businessEvidence?: string;
    rawSpanStart: number;
    rawSpanEnd: number;
    foldSpanStart: number;
    foldSpanEnd: number;
    phoneCountryHint?: string;
    truncatedBySentinel?: 'heading' | 'external_domain' | 'pagination';
  }

  const verifiedList: MutableVerifiedMember[] = [];
  let prevMemberEnd = 0;

  for (let i = 0; i < anchored.length; i += 1) {
    const item = anchored[i]!;
    const ownLineStart = map.lineStarts[item.lineIdx]!;

    if (item.multiCompanyLine) {
      const ownLineEnd = map.lineEnds[item.lineIdx]!;
      cardRejections.push({ ordinal: item.rawOrdinal, clause: 'model.multi_company_line' });
      recordDrop('member.multi_company_line');
      verifiedList.push({
        ordinal: item.rawOrdinal,
        name: item.cleanedName,
        contacts: [],
        channels: [],
        rawSpanStart: map.foldToRawStart[ownLineStart] ?? 0,
        rawSpanEnd:
          ownLineEnd > ownLineStart
            ? (map.foldToRawEnd[ownLineEnd - 1] ?? 0)
            : (map.foldToRawStart[ownLineStart] ?? 0),
        foldSpanStart: ownLineStart,
        foldSpanEnd: ownLineEnd,
      });
      prevMemberEnd = Math.max(prevMemberEnd, ownLineEnd);
      continue;
    }

    const nextLineStart =
      i + 1 < anchored.length
        ? map.lineStarts[anchored[i + 1]!.lineIdx]!
        : Math.min(map.fold.length, item.nameStart + MAX_LAST_MEMBER_SPAN_CHARS);

    let spanEnd = Math.max(map.lineEnds[item.lineIdx]!, nextLineStart);
    let truncatedBySentinel: 'heading' | 'external_domain' | 'pagination' | undefined;

    // Optional logo prefix band (<= 2 lines, <= 200 chars, strictly after prevMemberEnd,
    // pure link/alt text, zero contacts or other headings) — ONLY for website_url / detail_url.
    let urlSpanStart = ownLineStart;
    for (let step = 1; step <= MAX_LOGO_PREFIX_LINES; step += 1) {
      const pIdx = item.lineIdx - step;
      if (pIdx < 0) break;
      const pStart = map.lineStarts[pIdx]!;
      const pEnd = map.lineEnds[pIdx]!;
      if (pStart < prevMemberEnd) break;
      if (ownLineStart - pStart > MAX_LOGO_PREFIX_CHARS) break;
      const pText = map.fold.slice(pStart, pEnd);
      const hasUrl = pText.includes('http://') || pText.includes('https://');
      const hasContactNoise =
        pText.includes('@') ||
        pText.includes('mailto:') ||
        pText.includes('tel:') ||
        /\d{7,}/u.test(pText);
      const headingInfo = headingLineMeta.get(pIdx);
      const isOtherHeading =
        headingInfo !== undefined &&
        !CARD_SUBSECTION_HEADING_RE.test(headingInfo.text.trim()) &&
        !classifyDirectoryLabel(headingInfo.text) &&
        !isSameEntityHeading(headingInfo.text, item.cleanedName);
      if (hasUrl && !hasContactNoise && !isOtherHeading) {
        urlSpanStart = pStart;
      } else {
        break;
      }
    }

    // Collect initial external domain ONLY from own heading line (never from preceding logo
    // prefix band, which can hold a partner/filter link or previous card's link on un-gated pages).
    let firstExternalDomain: string | undefined;
    let firstExternalDomainLine = -1;
    const ownDomains = extractIndependentExternalDomainsFromLine(
      map.fold.slice(ownLineStart, map.lineEnds[item.lineIdx]!),
      sourceDirectoryDomain,
      secretariatDomains,
    );
    if (ownDomains.length > 0) {
      firstExternalDomain = ownDomains[0];
      firstExternalDomainLine = item.lineIdx;
    }

    // Scan lines strictly after `item.lineIdx` up to `spanEnd` for:
    // 1. Pagination chrome
    // 2. Sentinel 1: Another entity's heading / corporate-suffix title line
    // 3. Sentinel 2: Second independent external website domain
    const endLineIdx =
      spanEnd > 0 ? lineIndexAt(map, Math.min(spanEnd - 1, map.fold.length - 1)) : item.lineIdx;
    for (let lIdx = item.lineIdx + 1; lIdx <= endLineIdx; lIdx += 1) {
      const lStart = map.lineStarts[lIdx]!;
      const lEnd = map.lineEnds[lIdx]!;
      if (lStart >= spanEnd) break;
      const lineFold = map.fold.slice(lStart, lEnd);

      // Pagination sentinel
      if (PAGINATION_LINE_RE.test(lineFold.trim())) {
        spanEnd = Math.min(spanEnd, lStart);
        truncatedBySentinel = 'pagination';
        break;
      }

      // Sentinel 1: Different-entity DOM heading or corporate-suffix title line
      const ownHeadingLevel = headingLineMeta.get(item.lineIdx)?.headingLevel;
      const headingInfo = headingLineMeta.get(lIdx);
      if (headingInfo !== undefined) {
        const trimmedHeading = headingInfo.text.trim();
        // A strictly deeper heading tag (e.g. `<h3>`/`<h4>`/`<h5>` inside an `<h2>` member card)
        // is an internal card sub-section unless it explicitly carries a corporate legal suffix.
        const isDeeperSubheading =
          headingInfo.source === 'heading_tag' &&
          ownHeadingLevel !== undefined &&
          headingInfo.headingLevel !== undefined &&
          headingInfo.headingLevel > ownHeadingLevel &&
          !isStandaloneLegalSuffixLine(trimmedHeading);
        const isGeoSubtitle =
          headingInfo.source === 'heading_tag' &&
          isGeographicLocationHeading(trimmedHeading);
        if (
          !isDeeperSubheading &&
          !isGeoSubtitle &&
          trimmedHeading.length >= 2 &&
          !CARD_SUBSECTION_HEADING_RE.test(trimmedHeading) &&
          !classifyDirectoryLabel(trimmedHeading) &&
          !isSameEntityHeading(trimmedHeading, item.cleanedName)
        ) {
          spanEnd = Math.min(spanEnd, lStart);
          truncatedBySentinel = 'heading';
          break;
        }
      }

      // Sentinel 2: Second independent external website domain on a later line
      const lineDomains = extractIndependentExternalDomainsFromLine(
        lineFold,
        sourceDirectoryDomain,
        secretariatDomains,
      );
      if (lineDomains.length > 0) {
        if (!firstExternalDomain) {
          firstExternalDomain = lineDomains[0];
          firstExternalDomainLine = lIdx;
        } else {
          const secondDomain = lineDomains.find((d) => d !== firstExternalDomain);
          if (secondDomain && lIdx > firstExternalDomainLine) {
            let cutStart = lStart;
            // If an immediately preceding line (within 3 lines after firstExternalDomainLine)
            // already introduced `secondDomain` (e.g. email `@secondDomain` above `https://secondDomain`),
            // pull the cut back to that line to stop cross-member email bleed too.
            const lookbackFloor = Math.max(item.lineIdx + 1, firstExternalDomainLine + 1, lIdx - 3);
            for (let bIdx = lIdx - 1; bIdx >= lookbackFloor; bIdx -= 1) {
              const bStart = map.lineStarts[bIdx]!;
              const bEnd = map.lineEnds[bIdx]!;
              const bText = map.fold.slice(bStart, bEnd);
              if (bText.includes(secondDomain) && !bText.includes(firstExternalDomain)) {
                cutStart = bStart;
              } else {
                break;
              }
            }
            spanEnd = Math.min(spanEnd, cutStart);
            truncatedBySentinel = 'external_domain';
            break;
          }
        }
      }
    }

    const c = item.candidate;

    // 1. Website URL
    let websiteUrl: string | undefined;
    let websiteDomain: string | undefined;
    if (typeof c.website_url === 'string' && c.website_url.trim()) {
      const res = verifyWebsiteUrlInSpan(
        map,
        urlSpanStart,
        spanEnd,
        c.website_url,
        c.website_anchor,
        sourceDirectoryDomain,
        secretariatDomains,
      );
      if (res.url) {
        websiteUrl = res.url;
        websiteDomain = res.domain;
      } else if (res.dropReason) {
        recordDrop(res.dropReason);
      }
    }

    // 2. Detail URL
    let detailUrl: string | undefined;
    if (typeof c.detail_url === 'string' && c.detail_url.trim()) {
      const res = verifyDetailUrlInSpan(
        map,
        urlSpanStart,
        spanEnd,
        c.detail_url,
        c.detail_anchor,
        options.pageUrl,
      );
      if (res.url) detailUrl = res.url;
      else if (res.dropReason) recordDrop(res.dropReason);
    }

    // 3. Contacts & Channels (strictly inside `[ownLineStart, spanEnd)`)
    const contacts: DirectoryCardContact[] = [];
    const channels: DirectoryCardChannel[] = [];
    const seenChannelKeys = new Set<string>();
    const seenContactKeys = new Set<string>();
    let phoneCountryHint: string | undefined;

    const addChannel = (channel: 'email' | 'phone', value: string) => {
      const key =
        channel === 'email'
          ? `email:${value.toLowerCase()}`
          : `phone:${value.replace(/\D+/gu, '')}`;
      if (seenChannelKeys.has(key)) return;
      seenChannelKeys.add(key);
      channels.push({ channel, value });
    };

    for (const contact of Array.isArray(c.contacts) ? c.contacts.slice(0, 20) : []) {
      const rawFullName = typeof contact.full_name === 'string' ? contact.full_name.trim() : '';
      const nameAnchorFold = normalizeInlineText(contact.name_anchor ?? '');

      let verifiedName: string | undefined;
      if (!nameAnchorFold) {
        recordDrop('contact.name_missing_anchor');
      } else if (!findInSpan(map.flatFold, ownLineStart, spanEnd, nameAnchorFold, false)) {
        recordDrop('contact.name_out_of_span');
      } else {
        const nameFold = normalizeInlineText(rawFullName);
        const nameInSpan =
          nameFold.length > 0 &&
          Boolean(findInSpan(map.flatFold, ownLineStart, spanEnd, nameFold, true)) &&
          Boolean(findInSpan(nameAnchorFold, 0, nameAnchorFold.length, nameFold, true));
        if (!nameInSpan) {
          recordDrop('contact.name_out_of_span');
        } else {
          const validPerson = isValidVerifiedPersonName(rawFullName, item.cleanedName);
          if (!validPerson) {
            recordDrop('contact.invalid_person_name');
          } else {
            verifiedName = validPerson;
          }
        }
      }

      // Independently verify contact's email & phone even if person name fails (demote valid ones to channels)
      let verifiedEmail: string | undefined;
      if (typeof contact.email === 'string' && contact.email.trim()) {
        const res = verifyEmailInSpan(
          map,
          ownLineStart,
          spanEnd,
          contact.email,
          contact.email_anchor,
          secretariatDomains,
          secretariatEmails,
        );
        if (res.email) verifiedEmail = res.email;
        else if (res.dropReason) recordDrop(res.dropReason);
      }

      let verifiedPhone: string | undefined;
      if (typeof contact.phone === 'string' && contact.phone.trim()) {
        const res = verifyPhoneInSpan(
          map,
          ownLineStart,
          spanEnd,
          contact.phone,
          contact.phone_anchor,
          secretariatPhoneDigits,
        );
        if (res.phone) {
          verifiedPhone = res.phone;
          phoneCountryHint ??= res.countryHint;
        } else if (res.dropReason) {
          recordDrop(res.dropReason);
        }
      }

      if (!verifiedName) {
        if (verifiedEmail) addChannel('email', verifiedEmail);
        if (verifiedPhone) addChannel('phone', verifiedPhone);
        continue;
      }

      let verifiedTitle: string | undefined;
      if (typeof contact.title === 'string' && contact.title.trim()) {
        const titleAnchorFold = normalizeInlineText(contact.title_anchor ?? '');
        const titleFold = normalizeInlineText(contact.title);
        if (!titleAnchorFold) {
          recordDrop('contact.title_missing_anchor');
        } else if (
          !findInSpan(map.flatFold, ownLineStart, spanEnd, titleAnchorFold, false) ||
          !titleFold ||
          !findInSpan(map.flatFold, ownLineStart, spanEnd, titleFold, false) ||
          !titleAnchorFold.includes(titleFold)
        ) {
          recordDrop('contact.title_out_of_span');
        } else {
          const cleanedTitle = isValidVerifiedTitle(contact.title);
          if (cleanedTitle) verifiedTitle = cleanedTitle;
          else recordDrop('contact.title_invalid');
        }
      }

      const contactKey = `${normalizeInlineText(verifiedName)}|${verifiedEmail ?? ''}|${verifiedPhone?.replace(/\D+/gu, '') ?? ''}`;
      if (!seenContactKeys.has(contactKey)) {
        seenContactKeys.add(contactKey);
        contacts.push({
          fullName: verifiedName,
          ...(verifiedTitle ? { title: verifiedTitle } : {}),
          ...(verifiedEmail ? { email: verifiedEmail } : {}),
          ...(verifiedPhone ? { phone: verifiedPhone } : {}),
        });
      }
    }

    for (const ch of Array.isArray(c.channels) ? c.channels.slice(0, 20) : []) {
      if (ch.channel === 'email') {
        const res = verifyEmailInSpan(
          map,
          ownLineStart,
          spanEnd,
          ch.value,
          ch.anchor,
          secretariatDomains,
          secretariatEmails,
        );
        if (res.email) addChannel('email', res.email);
        else if (res.dropReason) recordDrop(res.dropReason);
      } else if (ch.channel === 'phone') {
        const res = verifyPhoneInSpan(
          map,
          ownLineStart,
          spanEnd,
          ch.value,
          ch.anchor,
          secretariatPhoneDigits,
        );
        if (res.phone) {
          addChannel('phone', res.phone);
          phoneCountryHint ??= res.countryHint;
        } else if (res.dropReason) {
          recordDrop(res.dropReason);
        }
      }
    }

    // 4. Address (verbatim line-by-line ordered check -> parseDirectoryCardAddress)
    let address: DirectoryAddress | undefined;
    if (c.address && typeof c.address.raw === 'string' && c.address.raw.trim()) {
      const res = verifyAddressInSpan(
        map,
        ownLineStart,
        spanEnd,
        c.address.raw,
        c.address.anchor,
        {
          companyName: item.cleanedName,
          phoneCountryHint,
          catalogSingleCountry,
          pageTldCountryHint: options.pageTldCountryHint,
          pageLangHint: options.pageLangHint,
          secretariatAddressFingerprints,
        },
      );
      if (res.address) address = res.address;
      else if (res.dropReason) recordDrop(res.dropReason);
    }

    // 5. Business evidence (optional, contact-free & verbatim in span)
    let businessEvidence: string | undefined;
    if (typeof c.business_evidence === 'string' && c.business_evidence.trim()) {
      const evFold = normalizeInlineText(c.business_evidence);
      if (!isContactFreeText(c.business_evidence)) {
        recordDrop('business_evidence.contains_pii');
      } else if (!evFold || !findInSpan(map.flatFold, ownLineStart, spanEnd, evFold, false)) {
        recordDrop('business_evidence.out_of_span');
      } else {
        businessEvidence = c.business_evidence.trim().slice(0, 300);
      }
    }

    const rawSpanStart = map.foldToRawStart[ownLineStart] ?? 0;
    const rawSpanEnd =
      spanEnd > ownLineStart
        ? (map.foldToRawEnd[spanEnd - 1] ?? rawSpanStart)
        : rawSpanStart;

    verifiedList.push({
      ordinal: item.rawOrdinal,
      name: item.cleanedName,
      ...(websiteUrl ? { websiteUrl } : {}),
      ...(websiteDomain ? { websiteDomain } : {}),
      ...(detailUrl ? { detailUrl } : {}),
      contacts,
      channels,
      ...(address ? { address } : {}),
      ...(businessEvidence ? { businessEvidence } : {}),
      rawSpanStart,
      rawSpanEnd,
      foldSpanStart: ownLineStart,
      foldSpanEnd: spanEnd,
      ...(phoneCountryHint ? { phoneCountryHint } : {}),
      ...(truncatedBySentinel ? { truncatedBySentinel } : {}),
    });

    prevMemberEnd = Math.max(prevMemberEnd, spanEnd);
  }

  // Pass 3: Cross-member high-frequency template repetition exclusion (>= 3 members AND >= 50%)
  if (verifiedList.length >= 3) {
    const emailCounts = new Map<string, number>();
    const phoneCounts = new Map<string, number>();
    const addressCounts = new Map<string, number>();

    for (const m of verifiedList) {
      const mEmails = new Set<string>();
      const mPhones = new Set<string>();
      for (const ct of m.contacts) {
        if (ct.email) mEmails.add(ct.email.toLowerCase());
        if (ct.phone) {
          const d = ct.phone.replace(/\D+/gu, '');
          if (d.length >= 7) mPhones.add(d);
        }
      }
      for (const ch of m.channels) {
        if (ch.channel === 'email') mEmails.add(ch.value.toLowerCase());
        else {
          const d = ch.value.replace(/\D+/gu, '');
          if (d.length >= 7) mPhones.add(d);
        }
      }
      for (const e of mEmails) emailCounts.set(e, (emailCounts.get(e) ?? 0) + 1);
      for (const p of mPhones) phoneCounts.set(p, (phoneCounts.get(p) ?? 0) + 1);
      if (m.address) {
        const fp = addressSecretariatFingerprint(m.address);
        if (fp) addressCounts.set(fp, (addressCounts.get(fp) ?? 0) + 1);
      }
    }

    const threshold = Math.max(3, Math.ceil(verifiedList.length / 2));
    const repeatedEmails = new Set(
      [...emailCounts.entries()].filter(([, cnt]) => cnt >= threshold).map(([k]) => k),
    );
    const repeatedPhones = new Set(
      [...phoneCounts.entries()].filter(([, cnt]) => cnt >= threshold).map(([k]) => k),
    );
    const repeatedAddresses = new Set(
      [...addressCounts.entries()].filter(([, cnt]) => cnt >= threshold).map(([k]) => k),
    );

    if (repeatedEmails.size > 0 || repeatedPhones.size > 0 || repeatedAddresses.size > 0) {
      for (const m of verifiedList) {
        if (repeatedEmails.size > 0 || repeatedPhones.size > 0) {
          for (const ct of m.contacts) {
            if (ct.email && repeatedEmails.has(ct.email.toLowerCase())) {
              delete ct.email;
              recordDrop('email.template_repeat');
            }
            if (ct.phone && repeatedPhones.has(ct.phone.replace(/\D+/gu, ''))) {
              delete ct.phone;
              recordDrop('phone.template_repeat');
            }
          }
          m.channels = m.channels.filter((ch) => {
            if (ch.channel === 'email' && repeatedEmails.has(ch.value.toLowerCase())) {
              recordDrop('email.template_repeat');
              return false;
            }
            if (ch.channel === 'phone' && repeatedPhones.has(ch.value.replace(/\D+/gu, ''))) {
              recordDrop('phone.template_repeat');
              return false;
            }
            return true;
          });
        }
        if (m.address && repeatedAddresses.size > 0) {
          const fp = addressSecretariatFingerprint(m.address);
          if (fp && repeatedAddresses.has(fp)) {
            delete m.address;
            recordDrop('address.template_repeat');
          }
        }
      }
    }
  }

  return {
    members: verifiedList,
    summary: {
      rawMembers: rawMembers.length,
      verifiedMembers: verifiedList.length,
      droppedFields,
    },
    cardRejections,
  };
}
