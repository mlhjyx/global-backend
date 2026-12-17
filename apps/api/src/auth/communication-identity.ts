export const COMMUNICATION_ROLE = 'saas-communication';
export const COMMUNICATION_SCOPE = 'communication:infer';
export const COMMUNICATION_ROUTE = Symbol('communication-inference-only');

export function communicationIsolated(): boolean {
  return process.env.NODE_ENV === 'test' && process.env.COMMUNICATION_MODE === 'stub';
}
