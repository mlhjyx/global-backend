import { Prisma } from '@prisma/client';
import { canonicalDomain } from '../discovery/canonical-domain';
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

export function protectSourceContact(
  entityId: string,
  contact: CleanedEntity['contact'],
  companyDomain: string | null | undefined,
) {
  const email = contact.email ? canonicalizeSuppressionValue('email', contact.email) : null;
  const phone = contact.phone ? normalizePlatformPhone(contact.phone) : null;
  const domain = canonicalDomain(companyDomain);
  const nameKeys = domain && contact.name ? platformContactKeys({ names: [contact.name], companyDomain: domain }) : [];
  const erasureKeys = [
    ...nameKeys,
    ...platformContactKeys({ emails: email ? [email] : [], phones: phone ? [phone] : [] }),
  ];
  if (!erasureKeys.length) return null;
  const material = JSON.stringify({
    email,
    phone,
    name: nameKeys.length ? contact.name : null,
    title: domain ? contact.title || null : null,
  });
  return protectSourceContactMaterial(entityId, material, erasureKeys);
}

export function reencryptSourceContact(entityId: string, ciphertext: string, erasureKeys: string[]) {
  // Rotation preserves the identity of the observation even if the company snapshot has since changed.
  const material = decryptPlatformPii(ciphertext, encryption(entityId));
  return protectSourceContactMaterial(entityId, material, erasureKeys);
}

function protectSourceContactMaterial(entityId: string, material: string, erasureKeys: string[]) {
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
