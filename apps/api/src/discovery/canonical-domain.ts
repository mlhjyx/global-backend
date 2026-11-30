import { isIP } from 'node:net';
import { domainToASCII } from 'node:url';
import { normalizeDomain } from './identity';

const MAX_DOMAIN_INPUT_LENGTH = 2048;
const MAX_DOMAIN_LENGTH = 253;

/** Parse a company domain or website into a valid ASCII DNS hostname. */
export function canonicalDomain(raw?: string | null): string | null {
  if (!raw || raw.length > MAX_DOMAIN_INPUT_LENGTH || /[@\s\\\p{Cc}]/u.test(raw.trim())) return null;
  const normalized = normalizeDomain(raw);
  if (!normalized || /[%:_]/u.test(normalized)) return null;
  const ascii = domainToASCII(normalized).toLowerCase().replace(/^(?:www\.)+/u, '').replace(/\.+$/u, '');
  if (!ascii || ascii.length > MAX_DOMAIN_LENGTH || !ascii.includes('.') || isIP(ascii) !== 0) return null;
  const labels = ascii.split('.');
  if (labels.some((label) =>
    !label || label.length > 63 || !/^[a-z0-9](?:[a-z0-9-]*[a-z0-9])?$/.test(label))) return null;
  return ascii;
}
