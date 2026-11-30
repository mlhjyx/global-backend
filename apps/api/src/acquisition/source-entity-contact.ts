import { Prisma } from '@prisma/client';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import {
  blindPlatformKey,
  blindPlatformKeyCandidates,
  decryptPlatformPii,
  encryptPlatformPii,
  PII_PURPOSE,
} from '../compliance/pii-crypto';
import { normalizePlatformPhone, platformContactKeyCommitment, platformContactKeys } from '../compliance/platform-contact-erasure';
import type { CleanedEntity } from './clean';

const scope = 'source_entity';
const encryption = (entityId: string) => ({
  scope,
  purpose: `${PII_PURPOSE.SOURCE_ENTITY_CONTACT}.${entityId}`,
  deterministic: false,
  allowLegacyPlaintext: false,
} as const);
const comparison = { scope, purpose: PII_PURPOSE.SOURCE_ENTITY_CONTACT_FINGERPRINT, includeLegacyV1: false } as const;

export function protectSourceContact(entityId: string, contact: CleanedEntity['contact']) {
  const email = contact.email ? canonicalizeSuppressionValue('email', contact.email) : null;
  const phone = contact.phone ? normalizePlatformPhone(contact.phone) : null;
  const name = contact.name || null;
  const erasureKeys = platformContactKeys({
    emails: email ? [email] : [], phones: phone ? [phone] : [], names: name ? [name] : [],
  });
  if (!erasureKeys.length) return null;
  const material = JSON.stringify({ email, phone, name, title: contact.title || null });
  const bound = JSON.stringify([entityId, material]);
  return {
    ciphertext: encryptPlatformPii(material, encryption(entityId)),
    fingerprint: blindPlatformKey(bound, comparison),
    comparisonCandidates: blindPlatformKeyCandidates(bound, comparison),
    erasureKeys,
  };
}

export function decryptSourceContact(entityId: string, ciphertext: string): CleanedEntity['contact'] {
  return JSON.parse(decryptPlatformPii(ciphertext, encryption(entityId)));
}

export async function putSourceContact(
  tx: Pick<Prisma.TransactionClient, '$queryRaw'>,
  entityId: string,
  contact: NonNullable<ReturnType<typeof protectSourceContact>>,
  observedAt: Date,
  expiresAt: Date,
): Promise<boolean> {
  const result = await tx.$queryRaw<{ written: boolean }[]>`
    SELECT public.put_source_entity_contact_v1(
      ${entityId}::uuid, ${contact.ciphertext}, ${contact.fingerprint},
      ${contact.erasureKeys}::text[], ${observedAt}::timestamptz,
      ${expiresAt}::timestamptz, ${platformContactKeyCommitment()}
    ) AS written
  `;
  return result[0]?.written === true;
}
