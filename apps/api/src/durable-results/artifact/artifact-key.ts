import {
  invalidGenericOperationArtifact,
  isCanonicalArtifactSha256,
  isCanonicalArtifactUuid,
} from './artifact.types';
import type { ArtifactPrivacyClass } from './artifact.types';

export type ArtifactObjectScope =
  | {
      readonly scopeKind: 'workspace';
      readonly workspaceId: string;
    }
  | {
      readonly scopeKind: 'platform';
      readonly workspaceId: null;
    };

export const ARTIFACT_LAYOUT = 'generic-operation-results/v2';
export const ARTIFACT_READINESS_PREFIX = 'generic-operation-results/v1/readiness/';

export const ARTIFACT_PRIVACY_PATH: Readonly<Record<ArtifactPrivacyClass, string>> = Object.freeze({
  PUBLIC_ORGANIZATION: 'public-organization',
  CONFIDENTIAL_TENANT: 'confidential-tenant',
  PERSONAL_DATA: 'personal-data',
});

export function artifactScopePrefix(scope: ArtifactObjectScope | undefined): string {
  if (scope?.scopeKind === 'workspace' && isCanonicalArtifactUuid(scope.workspaceId)) {
    return `ws/${scope.workspaceId}/${ARTIFACT_LAYOUT}`;
  }
  if (scope?.scopeKind === 'platform' && scope.workspaceId === null) {
    return `platform/${ARTIFACT_LAYOUT}`;
  }
  return invalidGenericOperationArtifact();
}

export function assertArtifactScopePrivacy(
  scope: ArtifactObjectScope | undefined,
  privacyClass: ArtifactPrivacyClass,
): void {
  artifactScopePrefix(scope);
  if (!Object.hasOwn(ARTIFACT_PRIVACY_PATH, privacyClass) ||
      (scope?.scopeKind === 'platform' && privacyClass !== 'PUBLIC_ORGANIZATION')) {
    invalidGenericOperationArtifact();
  }
}

/** The final key is derived only when preparing a new, authority-bound write. */
export function contentAddressedObjectKey(
  sha256: string,
  privacyClass: ArtifactPrivacyClass,
  scope: ArtifactObjectScope,
): string {
  assertArtifactScopePrivacy(scope, privacyClass);
  if (!isCanonicalArtifactSha256(sha256)) invalidGenericOperationArtifact();
  return `${artifactScopePrefix(scope)}/final/${ARTIFACT_PRIVACY_PATH[privacyClass]}/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

export function stagingObjectKey(artifactId: string, scope: ArtifactObjectScope): string {
  if (!isCanonicalArtifactUuid(artifactId)) invalidGenericOperationArtifact();
  return `${artifactScopePrefix(scope)}/staging/${artifactId}`;
}

export function resolveArtifactObjectKey(
  sha256: string,
  privacyClass: ArtifactPrivacyClass,
  options?: Readonly<{ scope?: ArtifactObjectScope; objectKey?: string }>,
): string {
  if (!options?.scope || !options.objectKey ||
      options.objectKey !== contentAddressedObjectKey(sha256, privacyClass, options.scope)) {
    invalidGenericOperationArtifact();
  }
  return options.objectKey;
}
