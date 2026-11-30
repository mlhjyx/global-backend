import { ARTIFACT_PRIVACY_PATH, contentAddressedObjectKey } from './artifact-key';
import { isCanonicalArtifactSha256, isCanonicalArtifactUuid, type ArtifactPrivacyClass } from './artifact.types';
import type { PersonalArtifactObjectScope } from './personal-artifact-cleanup.contract';

const LEGACY_ROOT = 'generic-operation-results/v1';

export function legacyPersonalDataObjectKey(sha256: string): string {
  return `${LEGACY_ROOT}/final/personal-data/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

export function personalCleanupObjectKey(
  workspaceId: string,
  sha256: string,
  layout: PersonalArtifactObjectScope,
): string {
  if (layout === 'legacy_global') return legacyPersonalDataObjectKey(sha256);
  if (layout === 'legacy_workspace') {
    return `${LEGACY_ROOT}/final/personal-data/ws/${workspaceId}/sha256/${sha256.slice(0, 2)}/${sha256}`;
  }
  return contentAddressedObjectKey(sha256, 'PERSONAL_DATA', { scopeKind: 'workspace', workspaceId });
}

/** Validate the exact key from the purge receipt before the privileged S3 operation. */
export function workspaceCleanupPrivacy(
  workspaceId: string,
  sha256: string,
  key: string,
): ArtifactPrivacyClass | null {
  if (!isCanonicalArtifactSha256(sha256) || !isCanonicalArtifactUuid(workspaceId)) return null;
  const suffix = `sha256/${sha256.slice(0, 2)}/${sha256}`;
  for (const privacy of Object.keys(ARTIFACT_PRIVACY_PATH) as ArtifactPrivacyClass[]) {
    if (key === contentAddressedObjectKey(sha256, privacy, { scopeKind: 'workspace', workspaceId }) ||
        key === `${LEGACY_ROOT}/final/${ARTIFACT_PRIVACY_PATH[privacy]}/${suffix}`) return privacy;
  }
  return key === personalCleanupObjectKey(workspaceId, sha256, 'legacy_workspace') ? 'PERSONAL_DATA' : null;
}
