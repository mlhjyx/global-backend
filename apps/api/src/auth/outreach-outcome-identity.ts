import type { JWTPayload } from 'jose';

export const OUTREACH_OUTCOME_ROLE = 'saas-outcome-writer';
export const OUTREACH_OUTCOME_SCOPE = 'outreach:outcome:write';
export const OUTREACH_OUTCOME_SERVICE_KIND = 'outcome_dispatch';

export function isOutreachOutcomeServiceToken(
  payload: JWTPayload,
  clockSkewSeconds: number,
): boolean {
  return payload.service_kind === OUTREACH_OUTCOME_SERVICE_KIND &&
    typeof payload.sub === 'string' &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(payload.sub) &&
    typeof payload.iat === 'number' && Number.isSafeInteger(payload.iat) &&
    typeof payload.exp === 'number' && Number.isSafeInteger(payload.exp) &&
    payload.iat <= Math.floor(Date.now() / 1000) + clockSkewSeconds &&
    payload.exp > payload.iat;
}
