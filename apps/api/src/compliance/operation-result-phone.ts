import { normalizeContactPhoneExt } from '../discovery/contact-channel-types';
import {
  parsePhoneWithMetadata,
  splitPhoneAndExtension,
} from '../discovery/shared-contact-channel-extractor';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';

export interface OperationPhone {
  readonly value: string;
  readonly phoneExt?: string;
}

export function operationPhoneKey(phone: OperationPhone): string {
  return phone.phoneExt ? `${phone.value};ext=${phone.phoneExt}` : phone.value;
}

export function operationPhoneFromKey(key: string): OperationPhone {
  const [value, phoneExt] = key.split(';ext=');
  return { value: value!, phoneExt };
}

function normalizeBase(raw: string, countryHint?: string): string | null {
  if (!/^[+0-9(][+0-9\s()./–—-]*$/u.test(raw)) return null;
  const parsed = parsePhoneWithMetadata(raw, { countryHint });
  if (parsed?.isValid) return parsed.e164;
  // The suppression API accepts explicit international numbers even when the
  // numbering metadata does not recognize the range. Local numbers need context.
  return canonicalizeSuppressionValue('phone', raw);
}

export function operationPhone(raw: unknown, phoneExt?: unknown, countryHint?: string): OperationPhone | null {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 160) return null;
  const trimmed = raw.trim();
  if (/^https?:\/\//iu.test(trimmed)) {
    try {
      const url = new URL(trimmed);
      if (url.username || url.password || url.port) return null;
      const digits = /^(?:www\.)?wa\.me$/iu.test(url.hostname)
        ? /^\/(\+?[0-9]{7,15})\/?$/u.exec(url.pathname)?.[1]
        : /^(?:api|web)\.whatsapp\.com$/iu.test(url.hostname) && url.pathname === '/send'
          ? url.searchParams.get('phone') : undefined;
      if (!digits || !/^\+?[1-9][0-9]{6,14}$/u.test(digits)) return null;
      return { value: `+${digits.replace(/^\+/u, '')}` };
    } catch {
      return null;
    }
  }
  const split = splitPhoneAndExtension(trimmed);
  const explicit = typeof phoneExt === 'string' ? normalizeContactPhoneExt(phoneExt) : undefined;
  if (explicit && split.phoneExt && explicit !== split.phoneExt) return null;
  const value = normalizeBase(split.base, countryHint);
  return value ? { value, phoneExt: explicit ?? split.phoneExt } : null;
}

/** A DACH dashed direct-dial may denote a stored switchboard and extension.
 * Treat this as a candidate for an exact, independently bound extension only.
 */
export function inlineOperationPhone(
  raw: unknown, phoneExt?: unknown, countryHint?: string,
): OperationPhone | null {
  if (typeof raw !== 'string' || phoneExt || splitPhoneAndExtension(raw).phoneExt) return null;
  const match = /^([+0-9(][+0-9\s()./–—-]{6,})[-–—]\s*(\d{1,6})$/u.exec(raw.trim());
  if (!match) return null;
  const base = operationPhone(match[1], match[2], countryHint);
  return base && /^(?:\+49|\+43|\+41)/u.test(base.value) && base.phoneExt ? base : null;
}
