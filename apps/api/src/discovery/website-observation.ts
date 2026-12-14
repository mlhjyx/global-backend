import { createHash } from 'node:crypto';
import type { ProviderContactRecord } from './provider-contract';

/** Local consistency check, not an identity key. Bind each value and extension to the
 * original statement so a later enrichment cannot silently inherit its evidence. */
export function websiteObservationDigest(
  p: Pick<
    ProviderContactRecord,
    | 'fullName'
    | 'title'
    | 'email'
    | 'additionalEmails'
    | 'phone'
    | 'phoneExt'
    | 'additionalPhones'
    | 'whatsapp'
    | 'linkedin'
    | 'xing'
    | 'additionalPoints'
    | 'pageBinding'
  >,
): string {
  return createHash('sha256')
    .update(
      JSON.stringify([
        p.pageBinding?.digest,
        p.pageBinding?.block,
        p.pageBinding?.status,
        p.fullName,
        p.title,
        p.email,
        p.additionalEmails ?? [],
        p.phone,
        p.phoneExt,
        p.additionalPhones?.map((a) => [a.value, a.phoneExt]) ?? [],
        p.whatsapp,
        p.linkedin,
        p.xing,
        p.additionalPoints?.map((a) => [a.type, a.value]) ?? [],
      ]),
    )
    .digest('hex');
}
