import type { JWTPayload } from 'jose';

export const DISCOVERY_RECONCILER_ROLE = 'saas-discovery-reconciler';
export const DISCOVERY_ADMISSION_READ_SCOPE = 'acquisition:admission:read';

export function isDiscoveryReconcilerToken(
  payload: JWTPayload,
  signingAlgorithm: string | undefined,
  clockSkewSeconds: number,
): boolean {
  const { sub, iat, exp } = payload;
  return signingAlgorithm === 'RS256' &&
    sub === DISCOVERY_RECONCILER_ROLE &&
    typeof iat === 'number' && Number.isSafeInteger(iat) &&
    typeof exp === 'number' && Number.isSafeInteger(exp) &&
    iat <= Math.floor(Date.now() / 1000) + clockSkewSeconds &&
    exp > iat && exp - iat <= 60;
}
