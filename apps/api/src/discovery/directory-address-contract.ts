import { hasSkSecretToken } from './raw-source-provider-normalizer';

/**
 * Full member address read from a directory card (S6 ⑧). Same contract as the SQL
 * functions directory_address_shape_valid_v1 / directory_address_sanitized_v1:
 * optional parts are omitted (an `undefined` part counts as omitted, `null` is refused);
 * only `raw` keeps line breaks. The guard only keeps secrets, tokens and plain e-mail
 * addresses out of the address text; it never trims or drops address content.
 */
export interface DirectoryAddress {
  raw: string;
  street?: string;
  streetNumber?: string;
  postalCode?: string;
  city?: string;
  region?: string;
  country?: string;
}

const PART_KEYS = ['street', 'streetNumber', 'postalCode', 'city', 'region', 'country'] as const;
const ALLOWED_KEYS = new Set<string>(['raw', ...PART_KEYS]);

// Mirrors raw_source_text_secret_safe_v2 (PostgreSQL, UTF-8): [[:alnum:]] ≈ \p{L}\p{Nd}, case-insensitive.
// Deliberately separate from isSecretFreeText so that no other caller changes behaviour.
const SQL_EMAIL = /[\p{L}\p{Nd}._%+-]+@[\p{L}\p{Nd}.-]+\.\p{L}{2,}/iu;
const SQL_SECRET_WORD = new RegExp(
  '(?:^|[^\\p{L}\\p{Nd}])(?:bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd' +
    '|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe' +
    '|john smith|alice van smith)(?:$|[^\\p{L}\\p{Nd}])',
  'iu',
);
// btrim(value, E' \t\n\r') in SQL: only ASCII blanks count as surrounding whitespace.
const EDGE_BLANK = /^[ \t\n\r]|[ \t\n\r]$/u;
// An unpaired UTF-16 surrogate cannot be stored as jsonb text.
const LONE_SURROGATE = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?:^|[^\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** C0/C1 control characters (U+0000–U+001F, U+007F–U+009F); `raw` may keep line feeds. */
function hasControlCharacter(value: string, allowLineFeed: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (allowLineFeed && code === 0x0a) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function secretSafe(value: string): boolean {
  const text = value.replaceAll('\n', ' ');
  return !(text.includes('@') && SQL_EMAIL.test(text)) && !SQL_SECRET_WORD.test(text) && !hasSkSecretToken(text);
}

function addressText(value: unknown, maximumBytes: number, allowLineFeed: boolean): value is string {
  return typeof value === 'string'
    && value.length > 0
    && !LONE_SURROGATE.test(value)
    && Buffer.byteLength(value, 'utf8') <= maximumBytes
    && !EDGE_BLANK.test(value)
    && value.normalize('NFKC') === value
    && !hasControlCharacter(value, allowLineFeed)
    && secretSafe(value);
}

/** Returns a fresh address object, or undefined when any part breaks the contract. */
export function readDirectoryAddress(value: unknown): DirectoryAddress | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => input[key] !== undefined && !ALLOWED_KEYS.has(key))) return undefined;
  if (!addressText(input.raw, 1_000, true)) return undefined;
  const address: DirectoryAddress = { raw: input.raw };
  for (const key of PART_KEYS) {
    const part = input[key];
    if (part === undefined) continue;
    if (!addressText(part, 300, false)) return undefined;
    address[key] = part;
  }
  if (address.country !== undefined && !/^[A-Z]{2}$/u.test(address.country)) return undefined;
  if (address.postalCode !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 -]{0,15}$/u.test(address.postalCode)) return undefined;
  // Same bound as octet_length(jsonb::text) in SQL: jsonb text adds one space after each ':' and ','.
  const jsonbTextBytes = Buffer.byteLength(JSON.stringify(address), 'utf8') + 2 * Object.keys(address).length - 1;
  return jsonbTextBytes <= 4_096 ? address : undefined;
}
