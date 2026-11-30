import { createHmac } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { foldedPersonNameKey } from '../discovery/person-name';
import { decodeSecret32 } from './pii-crypto';

export interface PlatformContactIdentity {
  names?: readonly string[];
  companyDomain?: string | null;
  emails?: readonly string[];
  phones?: readonly string[];
}

export function normalizePlatformPhone(value: string): string | null {
  const e164 = canonicalizeSuppressionValue('phone', value);
  if (e164) return e164;
  // Public directories sometimes omit the calling code. Keep the exact local
  // digits instead of guessing a country; callers can supply normalized E.164.
  if (!/^[\d\s().-]{6,32}$/u.test(value)) return null;
  const digits = value.replace(/\D/gu, '');
  return digits.length >= 6 && digits.length <= 15 ? digits : null;
}

export function platformContactKeys(identity: PlatformContactIdentity): string[] {
  const domain = identity.companyDomain
    ? canonicalizeSuppressionValue('domain', identity.companyDomain)
    : null;
  const nameKeys = domain
    ? (identity.names ?? [])
        .map(foldedPersonNameKey)
        .filter(Boolean)
        .map((name) => platformPrivateDigest('contact-name-domain', JSON.stringify([name, domain])))
    : [];
  const emails = (identity.emails ?? []).map((value) => canonicalizeSuppressionValue('email', value));
  const phones = (identity.phones ?? []).map(normalizePlatformPhone);
  return [...new Set([
    ...nameKeys,
    ...emails.flatMap((value) => value ? [platformPrivateDigest('contact-email', value)] : []),
    ...phones.flatMap((value) => value ? [platformPrivateDigest('contact-phone', value)] : []),
  ])];
}

/** Long-lived erasure key, independent of the rotatable PII encryption keyring. */
export function platformPrivateDigest(purpose: string, value: string): string {
  const label = 'PLATFORM_CONTACT_ERASURE_KEY';
  const secret = decodeSecret32(process.env[label], label);
  if (!secret) throw new Error('PLATFORM_CONTACT_ERASURE_KEY_REQUIRED');
  return 'bi:v2:platform-contact:' + createHmac('sha256', secret)
    .update(JSON.stringify(['platform-contact/v1', purpose, value]))
    .digest('hex');
}

export function platformContactKeyCommitment(): string {
  return platformPrivateDigest('key-commitment', '');
}

export async function lockPlatformContactErasure(tx: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<void> {
  await tx.$queryRaw`SELECT public.lock_platform_contact_erasure_v1()::text`;
}

/** Only call inside the tenant DSR transaction. Never return a match count. */
export async function erasePlatformContacts(
  tx: Prisma.TransactionClient,
  identities: readonly PlatformContactIdentity[],
): Promise<void> {
  const keys = [...new Set(identities.flatMap(platformContactKeys))];
  if (!keys.length) return;
  const proof = platformContactKeyCommitment();
  for (let offset = 0; offset < keys.length; offset += 256) {
    const batch = keys.slice(offset, offset + 256);
    await tx.$queryRaw(Prisma.sql`SELECT public.erase_platform_contacts_v1(${batch}::text[], ${proof})::text`);
  }
}
