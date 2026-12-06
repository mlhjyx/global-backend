import { createHmac } from 'node:crypto';
import { decodeSecret32 } from './pii-crypto';

/** Long-lived keyed digest used for platform web-watch page digests and legacy blind keys. */
export function platformPrivateDigest(purpose: string, value: string): string {
  const label = 'PLATFORM_CONTACT_ERASURE_KEY';
  const secret = decodeSecret32(process.env[label], label);
  if (!secret) throw new Error('PLATFORM_CONTACT_ERASURE_KEY_REQUIRED');
  return 'bi:v2:platform-contact:' + createHmac('sha256', secret)
    .update(JSON.stringify(['platform-contact/v1', purpose, value]))
    .digest('hex');
}
