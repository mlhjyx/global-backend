import { FROZEN_ICANN_TLD_SET } from "./icann-tlds";

export const RAW_PAYLOAD_MAX_DEPTH = 6;
export const RAW_PAYLOAD_MAX_NODES = 768;
export const RAW_PAYLOAD_MAX_ARRAY_LENGTH = 50;
export const RAW_PAYLOAD_MAX_OBJECT_KEYS = 48;

export const FOUNDED_YEAR_MIN = 1600;
export const FOUNDED_YEAR_MAX = 2100;

export const DOMAIN_RE =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u;

// An unpaired UTF-16 surrogate cannot be serialized as PostgreSQL UTF-8 jsonb text.
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// Explicit whitespace list mirrored 1:1 in PostgreSQL (no locale-dependent \s or [[:space:]]).
const EXPLICIT_WS_CHARS =
  " \\t\\n\\r\\f\\v\\u00A0\\u1680\\u2000-\\u200A\\u2028\\u2029\\u202F\\u205F\\u3000\\uFEFF";

const EDGE_WHITESPACE_RE = new RegExp(
  `^[${EXPLICIT_WS_CHARS}]|[${EXPLICIT_WS_CHARS}]$`,
  "u",
);

// Explicit C0/C1 control characters and invisible/bidi format characters mirrored 1:1 in SQL.
function isInvisibleFormatCode(code: number): boolean {
  return (
    code === 0x00ad ||
    code === 0x061c ||
    (code >= 0x200b && code <= 0x200f) ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2060 && code <= 0x2069) ||
    code === 0xfeff
  );
}

// Applied to ASCII-lowercased text: blocks HTML tags/comments and script/html URI schemes while
// allowing legitimate technical inequalities like "< 0.5 mm" or Algolia facet paths "A > B".
const HTML_INJECTION_RE =
  /<(?:[a-z/!?]|!--)|(?:javascript|vbscript)[ \t\n\r\f\v]*:|data[ \t\n\r\f\v]*:[ \t\n\r\f\v]*text\/html/u;

// Structural email predicate: zero Unicode/locale character tables (\p{L} / [[:alnum:]]) so Node ICU
// and PostgreSQL glibc agree on 100% of Unicode codepoints, including Devanagari/Thai/Tamil combining marks.
const EMAIL_DELIM = "<>()\\[\\],;:\"'\\\\";
const EMAIL_LOCAL_CLASS = `[^${EXPLICIT_WS_CHARS}@${EMAIL_DELIM}]`;
const EMAIL_DOMAIN_CLASS = `[^${EXPLICIT_WS_CHARS}@.${EMAIL_DELIM}/!?]`;
const EMAIL_TLD_FIRST_CLASS = `[^${EXPLICIT_WS_CHARS}@.${EMAIL_DELIM}/!?0-9_-]`;

export const STRUCTURAL_EMAIL_RE = new RegExp(
  `${EMAIL_LOCAL_CLASS}+@(?:${EMAIL_DOMAIN_CLASS}+\\.)+${EMAIL_TLD_FIRST_CLASS}${EMAIL_DOMAIN_CLASS}`,
  "u",
);

const STRUCTURAL_EMAIL_STRIP_RE = new RegExp(
  `(?:(?:e-?mail|mail)[ \\t]*:[ \\t]*)?${EMAIL_LOCAL_CLASS}+@(?:${EMAIL_DOMAIN_CLASS}+\\.)+${EMAIL_TLD_FIRST_CLASS}${EMAIL_DOMAIN_CLASS}*`,
  "giu",
);

// Obfuscated email detection for business prose/descriptions (mirrored 1:1 in SQL).
// Bounded domain label repetitions ({0,4}) prevent NFA backtracking on long adversarial inputs.
const COMMON_EMAIL_TLDS =
  "com|net|org|de|uk|fr|it|es|nl|ch|at|be|pl|eu|io|co|biz|info|gov|edu|jp|cn|in|us|ca|au|se|dk|no|fi|cz|ro|hr|br|mx";

const OBFUSCATED_EMAIL_BRACKET_RE = new RegExp(
  `${EMAIL_LOCAL_CLASS}+[ \\t]*[\\[\\({][ \\t]*at[ \\t]*[\\]\\)}][ \\t]*[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,4}\\.[a-z]{2,24}(?![a-z0-9])`,
  "u",
);

const OBFUSCATED_EMAIL_DOT_RE = new RegExp(
  `${EMAIL_LOCAL_CLASS}+[ \\t]*[\\[\\({][ \\t]*at[ \\t]*[\\]\\)}][ \\t]*[a-z0-9-]{1,63}[ \\t]*[\\[\\({][ \\t]*dot[ \\t]*[\\]\\)}][ \\t]*[a-z]{2,24}(?![a-z0-9])`,
  "u",
);

const OBFUSCATED_EMAIL_BARE_AT_RE = new RegExp(
  `(?:^|[^a-z0-9])[a-z0-9._%+-]{1,64}[ \\t]+at[ \\t]+[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,4}\\.(?:${COMMON_EMAIL_TLDS})(?![a-z0-9])`,
  "u",
);

const OBFUSCATED_EMAIL_STRIP_BRACKET_RE = new RegExp(
  OBFUSCATED_EMAIL_BRACKET_RE.source,
  "giu",
);
const OBFUSCATED_EMAIL_STRIP_DOT_RE = new RegExp(
  OBFUSCATED_EMAIL_DOT_RE.source,
  "giu",
);
const OBFUSCATED_EMAIL_STRIP_BARE_AT_RE = new RegExp(
  `(^|[^A-Za-z0-9])[A-Za-z0-9._%+-]{1,64}[ \\t]+at[ \\t]+[A-Za-z0-9-]{1,63}(?:\\.[A-Za-z0-9-]{1,63}){0,4}\\.(?:${COMMON_EMAIL_TLDS})(?![A-Za-z0-9])`,
  "giu",
);

// Explicit ASCII boundaries for secret words & sk- tokens (zero Unicode/locale drift).
const PII_SECRET_WORD_RE =
  /(?:^|[^A-Za-z0-9])(?:bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe|john smith|alice van smith)(?:$|[^A-Za-z0-9])/u;
const SK_CANDIDATE_RE = /[sS][kK]-[A-Za-z0-9_-]{6,}/gu;
const SK_BOUNDARY_ASCII_ALNUM_RE = /[A-Za-z0-9]/u;
const SK_DOMAIN_TOKEN_RE = /^sk-[a-z0-9-]{6,60}$/u;
const SK_KNOWN_KEY_PREFIX_RE =
  /^sk-(?:proj|svcacct|ant|live|test|admin|org|sess|none|or-v1)-/u;
const HOST_PREFIX_CHARS_BEFORE_SK_RE = /([A-Za-z0-9.-]*)$/u;
const HOST_SUFFIX_LABELS_AFTER_SK_RE = /^((?:\.[A-Za-z0-9-]+)+)/u;

// Benign non-phone numeric patterns masked identically in TS and SQL before phone detection.
// Covers uppercase standard/norm numbers (EN 10204-3.1, ISO 9001:2015, DIN 12345, ASTM A240-20;
// case-sensitive so French/Spanish lowercase "en 01-23-45-67-89" is never masked),
// calendar dates and date ranges (01.01.2026-31.12.2027, 2026-01-01), year ranges (1990-2020),
// and decimal measurement ranges (0.01-1000).
const MASK_STANDARD_CODE_RE =
  /(^|[^A-Za-z0-9])(?:DIN[ /-]EN[ /-]ISO|DIN[ /-]EN|DIN[ /-]ISO|EN[ /-]ISO|BS[ /-]EN|NF[ /-]EN|ISO\/IEC|ANSI\/ASME|GB\/T|ISO|DIN|EN|ASTM|IEC|ANSI|ASME|IEEE|VDI|VDE|SAE|JIS|UNI|NEN|BS|NF)[ .-]+[A-Z]?[1-9][0-9]{0,5}(?:[.:/-][0-9]{1,4}| [0-9]{1,2}\.[0-9]{1,2}){0,2}(?![A-Za-z0-9])/gu;
const MASK_DMY_DATE_RANGE_RE =
  /(^|[^A-Za-z0-9])(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2}(?:[ ]*[-\u2013\u2014~][ ]*(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2})?(?![A-Za-z0-9])/gu;
const MASK_YMD_DATE_RANGE_RE =
  /(^|[^A-Za-z0-9])(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01])(?:[ ]*[-\u2013\u2014~][ ]*(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01]))?(?![A-Za-z0-9])/gu;
const MASK_YEAR_RANGE_RE =
  /(^|[^A-Za-z0-9])(?:19|20)[0-9]{2}[ ]*[-\u2013\u2014~][ ]*(?:19|20)[0-9]{2}(?![A-Za-z0-9])/gu;
const MASK_DECIMAL_RANGE_RE =
  /(^|[^A-Za-z0-9])[0-9]{1,4}\.[0-9]{1,4}[ ]*[-\u2013\u2014~][ ]*[0-9]{1,6}(?:\.[0-9]{1,4})?(?![A-Za-z0-9])/gu;

// Shared explicit company-name character manifest (TS + SQL generated from identical codepoint ranges).
// Includes ASCII, Latin Extended, Greek, Cyrillic, Armenian, Hebrew, Arabic, Indic, Thai, Georgian,
// Hiragana, Katakana, Bopomofo, Hangul, CJK Unified Ideographs, plus Japanese middle dots ・ (U+30FB) and ･ (U+FF65).
export const COMPANY_NAME_START_RANGES: readonly (readonly [number, number])[] =
  Object.freeze([
    [0x0030, 0x0039], // ASCII 0-9
    [0x0041, 0x005a], // ASCII A-Z
    [0x0061, 0x007a], // ASCII a-z
    [0x00c0, 0x00d6], // Latin-1 Supplement letters
    [0x00d8, 0x00f6],
    [0x00f8, 0x024f], // Latin Extended-A/B
    [0x0370, 0x0377], // Greek & Coptic
    [0x037a, 0x037f],
    [0x0386, 0x0386],
    [0x0388, 0x038a],
    [0x038c, 0x038c],
    [0x038e, 0x03a1],
    [0x03a3, 0x03ff],
    [0x0400, 0x052f], // Cyrillic
    [0x0531, 0x0556], // Armenian
    [0x0561, 0x0587],
    [0x05d0, 0x05ea], // Hebrew
    [0x0620, 0x064a], // Arabic
    [0x0660, 0x0669],
    [0x066e, 0x06d3],
    [0x06d5, 0x06d5],
    [0x06ee, 0x06fc],
    [0x0900, 0x0d7f], // Devanagari through Malayalam (Indic scripts)
    [0x0e01, 0x0e3a], // Thai
    [0x0e40, 0x0e4e],
    [0x0e50, 0x0e59],
    [0x10a0, 0x10ff], // Georgian
    [0x1100, 0x11ff], // Hangul Jamo
    [0x1e00, 0x1eff], // Latin Extended Additional (Vietnamese, etc.)
    [0x3041, 0x3096], // Hiragana
    [0x309d, 0x309f],
    [0x30a1, 0x30fa], // Katakana
    [0x30fc, 0x30ff],
    [0x3105, 0x312f], // Bopomofo
    [0x3131, 0x318e], // Hangul Compatibility Jamo
    [0x3400, 0x4dbf], // CJK Unified Ideographs Extension A
    [0x4e00, 0x9fff], // CJK Unified Ideographs
    [0xac00, 0xd7a3], // Hangul Syllables
    [0xf900, 0xfaff], // CJK Compatibility Ideographs
  ]);

function formatJsRange([start, end]: readonly [number, number]): string {
  const esc = (cp: number) => `\\u${cp.toString(16).toUpperCase().padStart(4, "0")}`;
  return start === end ? esc(start) : `${esc(start)}-${esc(end)}`;
}

function formatPgRange([start, end]: readonly [number, number]): string {
  const esc = (cp: number) => `\\${cp.toString(16).toUpperCase().padStart(4, "0")}`;
  return start === end ? esc(start) : `${esc(start)}-${esc(end)}`;
}

const COMPANY_NAME_START_CLASS_JS = COMPANY_NAME_START_RANGES.map(formatJsRange).join("");
const COMPANY_NAME_PUNCT_JS = " ._+&'(),/#:\\u30FB\\uFF65-";

export const EXPLICIT_WS_RUN_RE = new RegExp(`[${EXPLICIT_WS_CHARS}]+`, "gu");

export const COMPANY_NAME_CHARSET_RE = new RegExp(
  `^[${COMPANY_NAME_START_CLASS_JS}][${COMPANY_NAME_START_CLASS_JS}${COMPANY_NAME_PUNCT_JS}]*$`,
  "u",
);

export const REGISTRY_NUMBER_CHARSET_RE = new RegExp(
  `^[${COMPANY_NAME_START_CLASS_JS}][${COMPANY_NAME_START_CLASS_JS} ._:/-]*$`,
  "u",
);

/** Exact PostgreSQL U&'...' regex pattern string derived from the shared manifest. */
export function renderSqlCompanyNameRegex(): string {
  const startPg = COMPANY_NAME_START_RANGES.map(formatPgRange).join("");
  return `^[${startPg}][${startPg} ._+&'(),/#:\\30FB\\FF65-]*$`;
}

/** Exact PostgreSQL U&'...' regex pattern string for company registry / TED national identifiers. */
export function renderSqlRegistryNumberRegex(): string {
  const startPg = COMPANY_NAME_START_RANGES.map(formatPgRange).join("");
  return `^[${startPg}][${startPg} ._:/-]*$`;
}

const POSTAL_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9 ./-]{0,23}$/u;
const VAT_ID_RE = /^[A-Za-z0-9][A-Za-z0-9 .:/-]{1,47}$/u;
const REGISTRATION_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9 .:/-]{1,63}$/u;
const TED_NATID_SHAPE_RE = new RegExp(
  `^[${COMPANY_NAME_START_CLASS_JS}][${COMPANY_NAME_START_CLASS_JS} ._:/-]{0,79}$`,
  "u",
);
const TED_NUMERIC_NATID_RE = /^(?:[A-Z]{2,3}[ .:/-]?)?[0-9]{5,20}$/u;
// Suggestion 5: employee band forbids leading zeros (blocks DE local phones like 030-1234567)
// and enforces low <= high on ranges.
const EMPLOYEE_BAND_RANGE_RE =
  /^([1-9][0-9]{0,6})[ \t\u00A0]*[-\u2013\u2014~][ \t\u00A0]*([1-9][0-9]{0,6})$/u;
const EMPLOYEE_BAND_PLUS_RE = /^[1-9][0-9]{0,6}\+$/u;
const REGULATION_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$/u;
const FDA_K_NUMBER_RE = /^[A-Za-z0-9][A-Za-z0-9._:/-]{1,31}$/u;
const CATEGORY_CODE_RE = /^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,39}$/u;
const COMPANY_ROLE_CODE_RE = /^[a-z][a-z0-9_]{1,47}$/u;
const ISO_DATE_RE = /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/u;
const DEVICE_CLASS_RE = /^[A-Za-z0-9._-]{1,16}$/u;

const COMPANY_SOCIAL_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|wa\.me|whatsapp\.com|t\.me|telegram\.me|vk\.com|line\.me|lin\.ee|zalo\.me|pf\.kakao\.com|open\.kakao\.com)$/u;

// Social / messaging / shortener platforms that must never be stored as a company's official website_url.
const SOCIAL_PLATFORM_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|vk\.com|line\.me|lin\.ee|zalo\.me|pf\.kakao\.com|open\.kakao\.com|weibo\.com|reddit\.com|snapchat\.com|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|rebrand\.ly|rb\.gy|cutt\.ly|shorturl\.at|goo\.gl|t\.ly)$/u;

const DISALLOWED_SOCIAL_SHORTENER_OR_MESSENGER_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:lnkd\.in|t\.co|fb\.me|snapchat\.com|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|rebrand\.ly|rb\.gy|cutt\.ly|shorturl\.at|goo\.gl|t\.ly)$/u;

// Platforms whose URLs cannot reliably separate company pages from individual accounts.
const AMBIGUOUS_SUBJECT_SOCIAL_HOST_RE =
  /^(?:[a-z0-9-]+\.)*(?:instagram\.com|tiktok\.com|x\.com|twitter\.com|threads\.net|t\.me|telegram\.me|vk\.com)$/u;

const FACEBOOK_DISALLOWED_PATH_RE =
  /^\/(?:profile\.php(?:\/|$)|people(?:\/|$)|sharer(?:\.php)?(?:\/|$)|share(?:\.php)?(?:\/|$)|dialog(?:\/|$)|login(?:\.php)?(?:\/|$)|home(?:\.php)?(?:\/|$)|search(?:\/|$)|hashtag(?:\/|$)|groups(?:\/|$)|events(?:\/|$)|watch(?:\/|$)|reel(?:\/|$))/u;

const X_TWITTER_DISALLOWED_PATH_RE =
  /^\/(?:intent|share|home|search|explore|i|hashtag|compose|login|signup|settings|notifications|messages)(?:\/|$)/u;

const TELEGRAM_DISALLOWED_PATH_RE =
  /^\/(?:\+|(?:c|share|addstickers|joinchat|proxy|socks|login|iv)(?:\/|$))/u;

const VK_DISALLOWED_PATH_RE =
  /^\/(?:id[0-9]+(?:\/|$)|share(?:\.php)?(?:\/|$)|login(?:\/|$)|join(?:\/|$)|feed(?:\/|$)|im(?:\/|$)|search(?:\/|$)|wall(?:[-0-9_/]|$)|video(?:\/|$))/u;

const LINE_EE_OR_ZALO_DISALLOWED_PATH_RE =
  /^\/(?:share|login|download)(?:\/|$)/u;

const KAKAO_DISALLOWED_PATH_RE =
  /^\/(?:share|login)(?:\/|$)/u;

const GENERAL_SOCIAL_DISALLOWED_PATH_RE =
  /^\/(?:explore|accounts|login|signup|search|share|intent|p|reel|stories|watch|hashtag|settings|notifications|messages)(?:\/|$)/u;

export function asciiLower(value: string): string {
  return value.replace(/[A-Z]/gu, (ch) => ch.toLowerCase());
}

/** Fold ONLY fullwidth digits (U+FF10..U+FF19) to ASCII 0-9, matching SQL translate(). */
export function foldFullwidthDigits(value: string): string {
  let changed = false;
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0xff10 && code <= 0xff19) {
      if (!changed) {
        out = value.slice(0, i);
        changed = true;
      }
      out += String.fromCharCode(0x30 + (code - 0xff10));
    } else if (changed) {
      out += value[i]!;
    }
  }
  return changed ? out : value;
}

/** Exact Unicode codepoint count matching PostgreSQL `char_length(text)`. */
export function unicodeCharLength(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    count += 1;
    const code = value.charCodeAt(i);
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) i += 1;
    }
  }
  return count;
}

export function hasLoneSurrogate(value: string): boolean {
  return LONE_SURROGATE_RE.test(value);
}

export function hasC0C1ControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function hasControlOrFormatChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      isInvisibleFormatCode(code)
    ) {
      return true;
    }
  }
  return false;
}

export function hasNonWsControlOrFormatChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x09 || code === 0x0a || code === 0x0d) continue;
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      isInvisibleFormatCode(code)
    ) {
      return true;
    }
  }
  return false;
}

export function hasEdgeWhitespace(value: string): boolean {
  return EDGE_WHITESPACE_RE.test(value);
}

export function hasHtmlInjection(value: string): boolean {
  return HTML_INJECTION_RE.test(asciiLower(value));
}

export function hasStructuralEmail(value: string): boolean {
  return value.includes("@") && STRUCTURAL_EMAIL_RE.test(value);
}

export function hasObfuscatedEmail(value: string): boolean {
  const lower = asciiLower(value);
  if (!lower.includes("at")) return false;
  return (
    OBFUSCATED_EMAIL_BRACKET_RE.test(lower) ||
    OBFUSCATED_EMAIL_DOT_RE.test(lower) ||
    OBFUSCATED_EMAIL_BARE_AT_RE.test(lower)
  );
}

function isPhoneSeparatorCode(code: number): boolean {
  return (
    code === 0x20 ||
    code === 0x09 ||
    code === 0x0a ||
    code === 0x0d ||
    code === 0x0c ||
    code === 0x0b ||
    code === 0x28 || // '('
    code === 0x29 || // ')'
    code === 0x2e || // '.'
    code === 0x2d || // '-'
    code === 0x00a0 ||
    code === 0x1680 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x3000 ||
    code === 0xfeff
  );
}

function countAsciiDigits(value: string): number {
  let count = 0;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code >= 0x30 && code <= 0x39) count += 1;
  }
  return count;
}

/**
 * Deterministic masking of benign non-phone tokens (standard codes, dates/date ranges,
 * year ranges, decimal measurement ranges). Mirrored 1:1 by SQL `raw_source_mask_non_phone_tokens_v1`.
 */
export function maskNonPhoneTokens(folded: string): string {
  let masked = folded.replace(MASK_STANDARD_CODE_RE, "$1 ");
  masked = masked.replace(MASK_DMY_DATE_RANGE_RE, "$1 ");
  masked = masked.replace(MASK_YMD_DATE_RANGE_RE, "$1 ");
  masked = masked.replace(MASK_YEAR_RANGE_RE, "$1 ");
  masked = masked.replace(MASK_DECIMAL_RANGE_RE, "$1 ");
  return masked;
}

/**
 * Single-pass O(N) finite-state detector equivalent to:
 *   /(?:^|[^A-Za-z0-9])(?:\+?[0-9][<EXPLICIT_WS>().-]*){7,}(?:$|[^A-Za-z0-9])/u
 * Uses ONLY ASCII 0-9 (after fullwidth fold) and ASCII [A-Za-z0-9] word boundaries,
 * eliminating all Unicode-version / glibc-locale divergence and ReDoS backtracking.
 */
function scanAsciiPhoneRun(text: string): boolean {
  // 0 = READY (start or non-ASCII-alnum), 1 = BLOCKED (after ASCII letter or blocked digit),
  // 2 = IN_RUN (digits >= 1), 3 = PLUS_WAIT (saw '+' expecting immediate digit)
  let state: 0 | 1 | 2 | 3 = 0;
  let digits = 0;

  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isDigit = code >= 0x30 && code <= 0x39;
    const isLetter =
      (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
    const isPlus = code === 0x2b;
    const isSep = !isDigit && !isLetter && !isPlus && isPhoneSeparatorCode(code);

    if (state === 2) {
      if (!isDigit && !isLetter && digits >= 7) {
        return true;
      }
      if (isDigit) {
        digits += 1;
      } else if (isSep) {
        // stay in IN_RUN
      } else if (isPlus) {
        state = 3;
      } else if (isLetter) {
        state = 1;
        digits = 0;
      } else {
        state = 0;
        digits = 0;
      }
    } else if (state === 0) {
      if (isDigit) {
        state = 2;
        digits = 1;
      } else if (isPlus) {
        state = 3;
        digits = 0;
      } else if (isLetter) {
        state = 1;
        digits = 0;
      }
    } else if (state === 1) {
      if (!isLetter && !isDigit) {
        state = 0;
        digits = 0;
      }
    } else {
      // state === 3 (PLUS_WAIT)
      if (isDigit) {
        state = 2;
        digits += 1;
      } else if (isPlus) {
        state = 3;
        digits = 0;
      } else if (isLetter) {
        state = 1;
        digits = 0;
      } else {
        state = 0;
        digits = 0;
      }
    }
  }

  return state === 2 && digits >= 7;
}

export function hasPhoneLikeDigitRun(value: string): boolean {
  const folded = foldFullwidthDigits(value);
  if (countAsciiDigits(folded) < 7) return false;
  return scanAsciiPhoneRun(maskNonPhoneTokens(folded));
}

function validHostDomain(value: string): boolean {
  return value === value.toLowerCase() && DOMAIN_RE.test(value);
}

function isSkDomainHostnameOccurrence(
  value: string,
  token: string,
  index: number,
): boolean {
  if (
    !SK_DOMAIN_TOKEN_RE.test(token) ||
    token.endsWith("-") ||
    SK_KNOWN_KEY_PREFIX_RE.test(token)
  ) {
    return false;
  }
  const rest = token.slice(3);
  if (
    (rest.length >= 24 && !rest.includes("-")) ||
    rest
      .split("-")
      .some((segment) => segment.length >= 16 && /[0-9]/u.test(segment))
  ) {
    return false;
  }
  const before = value.slice(Math.max(0, index - 255), index);
  const after = value.slice(index + token.length, index + token.length + 255);
  const suffixMatch = HOST_SUFFIX_LABELS_AFTER_SK_RE.exec(after);
  if (!suffixMatch) return false;
  const right = suffixMatch[1]!;
  if (/[A-Z]/u.test(right) || after[right.length] === "_") return false;

  const prefixMatch = HOST_PREFIX_CHARS_BEFORE_SK_RE.exec(before);
  const left = prefixMatch ? prefixMatch[1]! : "";
  if (/[A-Z]/u.test(left)) return false;
  const charBeforeLeft =
    before.length > left.length ? before[before.length - left.length - 1] : "";
  if (charBeforeLeft === "_") return false;

  const candidateHost = `${left}${token}${right}`;
  if (
    !validHostDomain(candidateHost) ||
    /\.(?:[0-9]+|0x[0-9a-f]*)$/u.test(candidateHost)
  ) {
    return false;
  }
  const lastDot = candidateHost.lastIndexOf(".");
  if (lastDot === -1) return false;
  const tld = candidateHost.slice(lastDot + 1);
  return FROZEN_ICANN_TLD_SET.has(tld);
}

export function hasSkSecretToken(value: string): boolean {
  SK_CANDIDATE_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = SK_CANDIDATE_RE.exec(value)) !== null) {
    const start = match.index;
    if (start > 0 && SK_BOUNDARY_ASCII_ALNUM_RE.test(value[start - 1]!)) {
      SK_CANDIDATE_RE.lastIndex = start + 1;
      continue;
    }
    if (!isSkDomainHostnameOccurrence(value, match[0], start)) {
      return true;
    }
    SK_CANDIDATE_RE.lastIndex = start + 1;
  }
  return false;
}

export function isSecretFreeText(value: unknown): value is string {
  if (typeof value !== "string") return false;
  const folded = foldFullwidthDigits(value);
  return (
    !hasStructuralEmail(folded) &&
    !PII_SECRET_WORD_RE.test(asciiLower(folded)) &&
    !hasSkSecretToken(folded)
  );
}

export function isContactFreeText(value: unknown): value is string {
  return isSecretFreeText(value) && !hasPhoneLikeDigitRun(value);
}

/** Bounded secret/email/control check mirrored 1:1 by SQL `raw_source_text_secret_safe_bounded_v1`. */
export function isSecretFreeTextBounded(
  value: unknown,
  maxBytes = 2_048,
): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxBytes) {
    return false;
  }
  if (hasLoneSurrogate(value)) return false;
  const bytes = Buffer.byteLength(value, "utf8");
  if (bytes < 1 || bytes > maxBytes) return false;
  if (hasC0C1ControlChar(value)) return false;
  return isSecretFreeText(value);
}

/** Bounded contact+secret check mirrored 1:1 by SQL `raw_source_text_contact_safe_bounded_v1`. */
export function isContactFreeTextBounded(
  value: unknown,
  maxBytes = 2_048,
): value is string {
  return isSecretFreeTextBounded(value, maxBytes) && !hasPhoneLikeDigitRun(value);
}

/**
 * Multi-language safe business text validator mirrored 1:1 by SQL `raw_source_business_text_valid_v1`.
 * Blocks emails (structural + obfuscated), phones (excluding dates/standards/decimal ranges),
 * secrets, HTML/script injection, control/bidi format characters, edge whitespace, non-NFKC forms,
 * and overlength text.
 */
export function isSafeBusinessText(
  value: unknown,
  maxChars: number,
  maxBytes: number,
): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxBytes) {
    return false;
  }
  if (hasLoneSurrogate(value)) return false;
  if (Buffer.byteLength(value, "utf8") > maxBytes) return false;
  if (unicodeCharLength(value) > maxChars) return false;
  if (hasEdgeWhitespace(value)) return false;
  if (hasControlOrFormatChar(value)) return false;
  if (value.normalize("NFKC") !== value) return false;
  if (hasHtmlInjection(value)) return false;
  if (hasObfuscatedEmail(value)) return false;
  return isContactFreeText(value);
}

/** Safe business term (products, keywords, certifications, served_industries): <=100 chars / <=400 bytes. */
export function isSafeBusinessTerm(value: unknown): value is string {
  return isSafeBusinessText(value, 100, 400);
}

export function isSafePostalCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 24 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    POSTAL_CODE_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeVatId(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 2 &&
    value.length <= 48 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    VAT_ID_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeRegistrationNumber(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 2 &&
    value.length <= 64 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    REGISTRATION_NUMBER_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeTedNationalIdentifier(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 80) {
    return false;
  }
  if (hasLoneSurrogate(value)) return false;
  if (Buffer.byteLength(value, "utf8") > 160) return false;
  if (value.normalize("NFKC") !== value) return false;
  if (hasEdgeWhitespace(value) || hasControlOrFormatChar(value)) return false;
  if (!TED_NATID_SHAPE_RE.test(value) || !isSecretFreeText(value)) return false;
  return TED_NUMERIC_NATID_RE.test(value) || !hasPhoneLikeDigitRun(value);
}

export function isSafeEmployeeBand(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > 40) {
    return false;
  }
  if (hasLoneSurrogate(value)) return false;
  if (Buffer.byteLength(value, "utf8") > 120) return false;
  if (value.normalize("NFKC") !== value) return false;
  if (hasEdgeWhitespace(value) || hasControlOrFormatChar(value)) return false;
  if (hasHtmlInjection(value) || hasObfuscatedEmail(value) || !isSecretFreeText(value)) {
    return false;
  }
  const rangeMatch = EMPLOYEE_BAND_RANGE_RE.exec(value);
  if (rangeMatch) {
    const low = Number(rangeMatch[1]);
    const high = Number(rangeMatch[2]);
    return Number.isSafeInteger(low) && Number.isSafeInteger(high) && low <= high;
  }
  if (EMPLOYEE_BAND_PLUS_RE.test(value)) return true;
  return !hasPhoneLikeDigitRun(value);
}

export function isSafeRegulationNumber(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 32 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    REGULATION_NUMBER_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeFdaKNumber(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 2 &&
    value.length <= 32 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    FDA_K_NUMBER_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeDeviceClass(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 16 &&
    !hasControlOrFormatChar(value) &&
    DEVICE_CLASS_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeCategoryCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= 40 &&
    value.normalize("NFKC") === value &&
    !hasEdgeWhitespace(value) &&
    !hasControlOrFormatChar(value) &&
    CATEGORY_CODE_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeCompanyRoleCode(value: unknown): value is string {
  return (
    typeof value === "string" &&
    COMPANY_ROLE_CODE_RE.test(value) &&
    isSecretFreeText(value)
  );
}

export function isSafeFoundedYear(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isSafeInteger(value) &&
    value >= FOUNDED_YEAR_MIN &&
    value <= FOUNDED_YEAR_MAX
  );
}

export function isSafeIsoDate(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_RE.test(value)) return false;
  const year = Number(value.slice(0, 4));
  const month = Number(value.slice(5, 7));
  const day = Number(value.slice(8, 10));
  if (month < 1 || month > 12 || day < 1 || day > 31) return false;
  const date = new Date(Date.UTC(year, month - 1, day));
  return (
    date.getUTCFullYear() === year &&
    date.getUTCMonth() === month - 1 &&
    date.getUTCDate() === day
  );
}

export function isSocialPlatformUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return SOCIAL_PLATFORM_HOST_RE.test(parsed.hostname.toLowerCase());
}

export function isAmbiguousSubjectSocialUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  return AMBIGUOUS_SUBJECT_SOCIAL_HOST_RE.test(parsed.hostname.toLowerCase());
}

/**
 * Returns true if `value` is a social/messaging URL pointing to a personal profile,
 * action/function endpoint, platform root, or social shortener/messenger.
 * Mirrored 1:1 in SQL `raw_source_disallowed_social_url_v1`.
 */
export function isDisallowedSocialUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!SOCIAL_PLATFORM_HOST_RE.test(host)) return false;
  if (DISALLOWED_SOCIAL_SHORTENER_OR_MESSENGER_HOST_RE.test(host)) return true;
  const pathLower = asciiLower(parsed.pathname);
  if (pathLower.length <= 1) return true;
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
    return !/^\/(?:company|showcase|school)\/[^/?#]+/u.test(pathLower);
  }
  if (host === "xing.com" || host.endsWith(".xing.com")) {
    return !/^\/(?:pages|companies)\/[^/?#]+/u.test(pathLower);
  }
  if (host === "wa.me" || host.endsWith(".wa.me")) {
    return !(
      (host === "wa.me" || host === "www.wa.me") &&
      /^\/message\/[a-z0-9_-]{4,128}\/?$/u.test(pathLower)
    );
  }
  if (host === "whatsapp.com" || host.endsWith(".whatsapp.com")) {
    return !(
      (host === "whatsapp.com" || host === "www.whatsapp.com") &&
      /^\/channel\/[a-z0-9_-]{4,128}\/?$/u.test(pathLower)
    );
  }
  if (
    host === "t.me" ||
    host.endsWith(".t.me") ||
    host === "telegram.me" ||
    host.endsWith(".telegram.me")
  ) {
    return TELEGRAM_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "vk.com" || host.endsWith(".vk.com")) {
    return VK_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "line.me" || host.endsWith(".line.me")) {
    return !/^\/(?:r\/)?ti\/p\/(?:@|%40)[^/?#]+/u.test(pathLower);
  }
  if (
    host === "lin.ee" ||
    host.endsWith(".lin.ee") ||
    host === "zalo.me" ||
    host.endsWith(".zalo.me")
  ) {
    return LINE_EE_OR_ZALO_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "pf.kakao.com" || host.endsWith(".pf.kakao.com")) {
    return KAKAO_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "open.kakao.com" || host.endsWith(".open.kakao.com")) {
    return !/^\/o\/[^/?#]+/u.test(pathLower);
  }
  if (
    host === "facebook.com" ||
    host.endsWith(".facebook.com") ||
    host === "fb.com" ||
    host.endsWith(".fb.com")
  ) {
    return FACEBOOK_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (
    host === "x.com" ||
    host.endsWith(".x.com") ||
    host === "twitter.com" ||
    host.endsWith(".twitter.com")
  ) {
    return X_TWITTER_DISALLOWED_PATH_RE.test(pathLower);
  }
  return GENERAL_SOCIAL_DISALLOWED_PATH_RE.test(pathLower);
}

/**
 * Company-level social URL shape check mirrored 1:1 in SQL `raw_source_company_social_url_valid_v1`.
 * - LinkedIn: only /company/, /showcase/, /school/
 * - Xing: only /pages/, /companies/
 * - WhatsApp: only wa.me/message/<code> or whatsapp.com/channel/<code> (no phone digits in plaintext raw_source)
 * - Telegram / VK / LINE / Zalo / Kakao: controlled business channel paths (no share/login/personal id)
 * - Facebook: blocks /profile.php, /people/, sharer/share/login/home/search/groups/events/watch/reel
 * - X/Twitter: blocks /intent, /share, /home, /search, /explore, /i, /hashtag, /compose, /login, etc.
 * - Instagram/TikTok/X/Threads: ambiguous personal-vs-company subject; only admitted when
 *   `allowAmbiguousPlatform` is true (company's own website or structured company social field).
 */
export function isCompanySocialUrlShape(
  value: string,
  allowAmbiguousPlatform = true,
): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:") return false;
  const host = parsed.hostname.toLowerCase();
  if (!COMPANY_SOCIAL_HOST_RE.test(host)) return false;
  if (!allowAmbiguousPlatform && AMBIGUOUS_SUBJECT_SOCIAL_HOST_RE.test(host)) {
    return false;
  }
  const pathLower = asciiLower(parsed.pathname);
  if (pathLower.length <= 1) return false;
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) {
    return /^\/(?:company|showcase|school)\/[^/?#]+/u.test(pathLower);
  }
  if (host === "xing.com" || host.endsWith(".xing.com")) {
    return /^\/(?:pages|companies)\/[^/?#]+/u.test(pathLower);
  }
  if (host === "wa.me" || host.endsWith(".wa.me")) {
    return (
      (host === "wa.me" || host === "www.wa.me") &&
      /^\/message\/[a-z0-9_-]{4,128}\/?$/u.test(pathLower)
    );
  }
  if (host === "whatsapp.com" || host.endsWith(".whatsapp.com")) {
    return (
      (host === "whatsapp.com" || host === "www.whatsapp.com") &&
      /^\/channel\/[a-z0-9_-]{4,128}\/?$/u.test(pathLower)
    );
  }
  if (
    host === "t.me" ||
    host.endsWith(".t.me") ||
    host === "telegram.me" ||
    host.endsWith(".telegram.me")
  ) {
    return !TELEGRAM_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "vk.com" || host.endsWith(".vk.com")) {
    return !VK_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "line.me" || host.endsWith(".line.me")) {
    return /^\/(?:r\/)?ti\/p\/(?:@|%40)[^/?#]+/u.test(pathLower);
  }
  if (
    host === "lin.ee" ||
    host.endsWith(".lin.ee") ||
    host === "zalo.me" ||
    host.endsWith(".zalo.me")
  ) {
    return !LINE_EE_OR_ZALO_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "pf.kakao.com" || host.endsWith(".pf.kakao.com")) {
    return !KAKAO_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (host === "open.kakao.com" || host.endsWith(".open.kakao.com")) {
    return /^\/o\/[^/?#]+/u.test(pathLower);
  }
  if (
    host === "facebook.com" ||
    host.endsWith(".facebook.com") ||
    host === "fb.com" ||
    host.endsWith(".fb.com")
  ) {
    return !FACEBOOK_DISALLOWED_PATH_RE.test(pathLower);
  }
  if (
    host === "x.com" ||
    host.endsWith(".x.com") ||
    host === "twitter.com" ||
    host.endsWith(".twitter.com")
  ) {
    return !X_TWITTER_DISALLOWED_PATH_RE.test(pathLower);
  }
  return !GENERAL_SOCIAL_DISALLOWED_PATH_RE.test(pathLower);
}

/** Strip C0/C1 control chars and invisible/bidi format chars. */
function stripControlAndFormatChars(value: string): string {
  let out = "";
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (
      code <= 0x1f ||
      (code >= 0x7f && code <= 0x9f) ||
      isInvisibleFormatCode(code)
    ) {
      out += " ";
    } else {
      out += value[i]!;
    }
  }
  return out;
}

/**
 * Truncate text at a word boundary so BOTH unicodeCharLength <= maxChars and
 * UTF-8 byteLength <= maxBytes hold, avoiding splitting UTF-16 surrogate pairs.
 */
export function truncateAtWordBoundary(
  value: string,
  maxChars: number,
  maxBytes: number,
): string {
  if (unicodeCharLength(value) <= maxChars && Buffer.byteLength(value, "utf8") <= maxBytes) {
    return value;
  }
  let chars = 0;
  let bytes = 0;
  let endIndex = 0;
  for (let i = 0; i < value.length; ) {
    const code = value.charCodeAt(i);
    let cpLen = 1;
    let cp = code;
    if (code >= 0xd800 && code <= 0xdbff && i + 1 < value.length) {
      const next = value.charCodeAt(i + 1);
      if (next >= 0xdc00 && next <= 0xdfff) {
        cpLen = 2;
        cp = ((code - 0xd800) << 10) + (next - 0xdc00) + 0x10000;
      }
    }
    const cpBytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (chars + 1 > maxChars || bytes + cpBytes > maxBytes) break;
    chars += 1;
    bytes += cpBytes;
    i += cpLen;
    endIndex = i;
  }
  const hard = value.slice(0, endIndex);
  const lastSpace = hard.lastIndexOf(" ");
  const minBoundary = Math.floor(hard.length * 0.6);
  const cut = lastSpace >= minBoundary ? hard.slice(0, lastSpace) : hard;
  return cut.replace(/[ ,;:/-]+$/u, "").trim();
}

/**
 * Strip unmasked phone-like digit runs from prose while preserving benign masked spans
 * (standard codes like EN 10204-3.1, dates/date ranges like 01.01.2026-31.12.2027, decimal ranges).
 */
function stripUnmaskedPhoneRuns(text: string): string {
  const folded = foldFullwidthDigits(text);
  if (countAsciiDigits(folded) < 7) return text;

  // Compute protected intervals for benign patterns on folded text (case-sensitive for standards).
  const protectedRanges: Array<[number, number]> = [];
  for (const re of [
    MASK_STANDARD_CODE_RE,
    MASK_DMY_DATE_RANGE_RE,
    MASK_YMD_DATE_RANGE_RE,
    MASK_YEAR_RANGE_RE,
    MASK_DECIMAL_RANGE_RE,
  ]) {
    re.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = re.exec(folded)) !== null) {
      const prefixLen = m[1] ? m[1].length : 0;
      protectedRanges.push([m.index + prefixLen, m.index + m[0].length]);
      if (m.index === re.lastIndex) re.lastIndex += 1;
    }
  }
  const isProtected = (pos: number) =>
    protectedRanges.some(([s, e]) => pos >= s && pos < e);

  // Locate phone runs on folded text while ignoring digits inside protected intervals.
  const toRemove: Array<[number, number]> = [];
  let state: 0 | 1 | 2 | 3 = 0;
  let digits = 0;
  let runStart = -1;
  let lastDigitEnd = -1;

  for (let i = 0; i < folded.length; i += 1) {
    const code = folded.charCodeAt(i);
    const prot = isProtected(i);
    const isDigit = !prot && code >= 0x30 && code <= 0x39;
    const isLetter =
      !prot && ((code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a));
    const isPlus = !prot && code === 0x2b;
    const isSep = !prot && !isDigit && !isLetter && !isPlus && isPhoneSeparatorCode(code);

    if (state === 2) {
      if (!isDigit && !isLetter && !isSep && !isPlus) {
        if (digits >= 7) toRemove.push([runStart, lastDigitEnd]);
        state = 0;
        digits = 0;
        runStart = -1;
      } else if (isDigit) {
        digits += 1;
        lastDigitEnd = i + 1;
      } else if (isSep) {
        // stay in IN_RUN
      } else if (isPlus) {
        if (digits >= 7) {
          toRemove.push([runStart, lastDigitEnd]);
          runStart = i;
          digits = 0;
        }
        state = 3;
      } else if (isLetter) {
        if (digits >= 7 && i > lastDigitEnd) {
          toRemove.push([runStart, lastDigitEnd]);
        }
        state = 1;
        digits = 0;
        runStart = -1;
      }
    } else if (state === 0) {
      if (isDigit) {
        state = 2;
        digits = 1;
        runStart = i;
        lastDigitEnd = i + 1;
      } else if (isPlus) {
        state = 3;
        digits = 0;
        runStart = i;
      } else if (isLetter) {
        state = 1;
        digits = 0;
      }
    } else if (state === 1) {
      if (!isLetter && !isDigit) {
        state = 0;
        digits = 0;
      }
    } else {
      // state === 3 (PLUS_WAIT)
      if (isDigit) {
        state = 2;
        digits += 1;
        lastDigitEnd = i + 1;
      } else if (isPlus) {
        state = 3;
        digits = 0;
        runStart = i;
      } else if (isLetter) {
        if (digits >= 7 && i > lastDigitEnd) {
          toRemove.push([runStart, lastDigitEnd]);
        }
        state = 1;
        digits = 0;
        runStart = -1;
      } else {
        state = 0;
        digits = 0;
        runStart = -1;
      }
    }
  }
  if (state === 2 && digits >= 7) {
    toRemove.push([runStart, lastDigitEnd]);
  }
  if (toRemove.length === 0) return text;

  let result = "";
  let cursor = 0;
  for (const [start, end] of toRemove) {
    // Also strip immediately preceding phone label such as "Tel:" / "Phone:" / "Fax:"
    let adjStart = start;
    const prefix = text.slice(Math.max(0, start - 16), start);
    const labelMatch = /(?:tel\.?|phone|fon|fax|mobil|mobile|call|電話)[ \t:]*$/iu.exec(prefix);
    if (labelMatch) adjStart -= labelMatch[0].length;
    if (adjStart > cursor) result += text.slice(cursor, adjStart);
    result += " ";
    cursor = Math.max(cursor, end);
  }
  if (cursor < text.length) result += text.slice(cursor);
  return result;
}

/**
 * Normalize and fragment-clean free business prose (description, show_objective,
 * business_text, TED notice_title/title_lot/description_lot, product_details.description):
 * - Strips HTML comments/tags and script/html URI fragments
 * - Strips structural & obfuscated emails and unmasked phone runs in-place
 * - Preserves benign dates, date ranges, standard codes, and decimal ranges
 * - Truncates remaining overlength text at a word boundary
 * Returns undefined only when no safe prose remains (never rejects the whole record).
 */
export function cleanBusinessProseText(
  value: unknown,
  maxChars: number,
  maxBytes: number,
): string | undefined {
  if (typeof value !== "string" || hasLoneSurrogate(value)) return undefined;
  let text = stripControlAndFormatChars(value.normalize("NFKC"));
  // Strip HTML comments, tags (including unclosed tag starts), and dangerous URI fragments
  text = text
    .replace(/<!--[\s\S]*?-->/gu, " ")
    .replace(/<[a-zA-Z/!?][^>]*>/gu, " ")
    .replace(/<(?:[a-zA-Z/!?]|!--)/gu, " ")
    .replace(/(?:javascript|vbscript)[ \t]*:[^\s]*/giu, " ")
    .replace(/data[ \t]*:[ \t]*text\/html[^\s]*/giu, " ");
  // Strip structural emails & obfuscated emails
  text = text
    .replace(STRUCTURAL_EMAIL_STRIP_RE, " ")
    .replace(OBFUSCATED_EMAIL_STRIP_DOT_RE, " ")
    .replace(OBFUSCATED_EMAIL_STRIP_BRACKET_RE, " ")
    .replace(OBFUSCATED_EMAIL_STRIP_BARE_AT_RE, "$1 ");
  // Strip unmasked phone-like runs (may iterate once if excising exposed a new adjacent run)
  for (let pass = 0; pass < 2; pass += 1) {
    if (!hasPhoneLikeDigitRun(text)) break;
    const next = stripUnmaskedPhoneRuns(text);
    if (next === text) break;
    text = next;
  }
  // Collapse whitespace & trim
  text = text.replace(new RegExp(`[${EXPLICIT_WS_CHARS}]+`, "gu"), " ").trim();
  if (!text) return undefined;
  // Truncate at word boundary if still over maxChars or maxBytes
  text = truncateAtWordBoundary(text, maxChars, maxBytes);
  if (!text) return undefined;
  return isSafeBusinessText(text, maxChars, maxBytes) ? text : undefined;
}

export function normalizeSingleLineText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (hasLoneSurrogate(value) || hasControlOrFormatChar(value)) return null;
  const normalized = value.normalize("NFKC").replace(EXPLICIT_WS_RUN_RE, " ").trim();
  if (normalized.length === 0 || hasControlOrFormatChar(normalized)) return null;
  return normalized;
}

export function normalizeProseText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  if (hasLoneSurrogate(value) || hasNonWsControlOrFormatChar(value)) return null;
  const normalized = value
    .normalize("NFKC")
    .replace(EXPLICIT_WS_RUN_RE, " ")
    .trim();
  if (normalized.length === 0 || hasControlOrFormatChar(normalized)) return null;
  return normalized;
}
