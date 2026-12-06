import { isSecretFreeText } from './raw-source-provider-normalizer';

/**
 * Full member address read from a directory card (S6 ⑧). Same contract as the SQL
 * functions directory_address_shape_valid_v1 / directory_address_sanitized_v1:
 * optional parts are omitted, never null; only `raw` keeps line breaks.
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
/** C0/C1 control characters (U+0000–U+001F, U+007F–U+009F); `raw` may keep line feeds. */
function hasControlCharacter(value: string, allowLineFeed: boolean): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index);
    if (allowLineFeed && code === 0x0a) continue;
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) return true;
  }
  return false;
}

function addressText(value: unknown, maximumBytes: number, allowLineFeed: boolean): value is string {
  return typeof value === 'string'
    && value.length > 0
    && Buffer.byteLength(value, 'utf8') <= maximumBytes
    && value.trim() === value
    && value.normalize('NFKC') === value
    && !hasControlCharacter(value, allowLineFeed)
    && isSecretFreeText(value);
}

/** Returns a fresh address object, or undefined when any part breaks the contract. */
export function readDirectoryAddress(value: unknown): DirectoryAddress | undefined {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const input = value as Record<string, unknown>;
  if (Object.keys(input).some((key) => !ALLOWED_KEYS.has(key))) return undefined;
  if (!addressText(input.raw, 1_000, true)) return undefined;
  const address: DirectoryAddress = { raw: input.raw };
  for (const key of PART_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(input, key)) continue;
    const part = input[key];
    if (!addressText(part, 300, false)) return undefined;
    address[key] = part;
  }
  if (address.country !== undefined && !/^[A-Z]{2}$/u.test(address.country)) return undefined;
  if (address.postalCode !== undefined && !/^[A-Za-z0-9][A-Za-z0-9 -]{0,15}$/u.test(address.postalCode)) return undefined;
  // Same bound as octet_length(jsonb::text) in SQL: jsonb text adds one space after each ':' and ','.
  const jsonbTextBytes = Buffer.byteLength(JSON.stringify(address), 'utf8') + 2 * Object.keys(address).length - 1;
  return jsonbTextBytes <= 4_096 ? address : undefined;
}
