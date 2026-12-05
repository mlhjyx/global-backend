import { blindContactKeyCandidates, PII_PURPOSE } from '../compliance/pii-crypto';

// Separate namespaces keep old name-only HMACs as audit history. Opaque source
// IDs retain case, including when the HMAC output is normalized for storage.
export function contactRowKey(id: string): string {
  return 'subject-row/v1:' + id;
}
export function companyRegistryKey(companyId: string, registryId: string): string {
  return JSON.stringify(['subject-registry/v1', companyId, registryId]);
}

export function frozenBinding(keys: ReadonlySet<string>, workspaceId: string, bindings: string[]): boolean {
  return keys.size > 0 && bindings.some(raw => blindContactKeyCandidates(raw, {
    workspaceId, purpose: PII_PURPOSE.CONTACT_DEDUPE_KEY,
  }).some(key => keys.has(key.toLowerCase())));
}


export function companyChannelKey(companyId: string, channel: { type: string; value: string }): string {
  return JSON.stringify(['subject-channel/v1', companyId, channel.type, channel.value]);
}
