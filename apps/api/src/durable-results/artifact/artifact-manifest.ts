import {
  contentAddressedObjectKey,
  type ArtifactObjectScope,
} from "./artifact-key";
import {
  parseArtifactExpectedFactsForResultSchema,
  type GenericOperationArtifactSnapshot,
} from "./artifact-expected-facts";
import {
  DISCOVERY_V3_ARTIFACT_MANIFEST_SCHEMA,
  GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
  invalidGenericOperationArtifact,
  isCanonicalArtifactSha256,
  isCanonicalArtifactSizeBytes,
  isCanonicalArtifactUuid,
  type ArtifactPrivacyClass,
  type ArtifactMaterializationManifest,
  type ArtifactScopeKind,
  type DiscoveryV3ArtifactManifest,
  type GenericOperationArtifactManifest,
} from "./artifact.types";

const RESULT_SCHEMA_PATTERN = /^[a-z0-9][a-z0-9._/-]*$/;
const MEDIA_TYPE_PATTERN =
  /^[a-z0-9][a-z0-9!#$&^_.+-]{0,78}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,78}$/;
const PRIVACY_CLASSES = new Set<ArtifactPrivacyClass>([
  "PUBLIC_ORGANIZATION",
  "CONFIDENTIAL_TENANT",
  "PERSONAL_DATA",
]);
const MANIFEST_KEYS = [
  "schemaVersion",
  "artifactId",
  "scopeKind",
  "workspaceId",
  "authorityId",
  "operationId",
  "resultSchema",
  "objectKey",
  "sha256",
  "sizeBytes",
  "mediaType",
  "privacyClass",
  "sourceDigest",
  "createdAt",
  "expiresAt",
] as const satisfies readonly (keyof GenericOperationArtifactManifest)[];
const MANIFEST_KEY_SET = new Set<string>(MANIFEST_KEYS);
const V3_MANIFEST_KEYS = new Set<string>(MANIFEST_KEYS.filter((key) => key !== "authorityId"));
function isPlainClosedObject(
  value: unknown,
  keys: ReadonlySet<string>,
  requiredSize: number,
): value is Record<string, unknown> {
  try {
    if (
      typeof value !== "object" ||
      value === null ||
      Array.isArray(value) ||
      Object.getPrototypeOf(value) !== Object.prototype
    ) {
      return false;
    }
    const ownKeys = Reflect.ownKeys(value);
    return (
      ownKeys.length === requiredSize &&
      ownKeys.every((key) => typeof key === "string" && keys.has(key)) &&
      ownKeys.every((key) => {
        const descriptor = Object.getOwnPropertyDescriptor(value, key);
        return Boolean(
          descriptor &&
          descriptor.enumerable &&
          Object.hasOwn(descriptor, "value"),
        );
      })
    );
  } catch {
    return false;
  }
}

function canonicalTimestamp(value: unknown): string | null {
  if (!(value instanceof Date) && typeof value !== "string") return null;
  const date =
    value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (!Number.isFinite(date.getTime())) return null;
  const canonical = date.toISOString();
  if (typeof value === "string" && value !== canonical) return null;
  return canonical;
}

function assertResultSchema(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length < 1 ||
    value.length > 100 ||
    !RESULT_SCHEMA_PATTERN.test(value)
  ) {
    invalidGenericOperationArtifact();
  }
}

function assertMediaType(value: unknown): asserts value is string {
  if (
    typeof value !== "string" ||
    value.length > 160 ||
    !MEDIA_TYPE_PATTERN.test(value)
  ) {
    invalidGenericOperationArtifact();
  }
}

function assertScope(
  scopeKind: unknown,
  workspaceId: unknown,
): asserts scopeKind is ArtifactScopeKind {
  if (
    (scopeKind === "workspace" && !isCanonicalArtifactUuid(workspaceId)) ||
    (scopeKind === "platform" && workspaceId !== null) ||
    (scopeKind !== "workspace" && scopeKind !== "platform")
  ) {
    invalidGenericOperationArtifact();
  }
}

function parseManifestContent(
  value: Record<string, unknown>,
): Omit<GenericOperationArtifactManifest, "schemaVersion" | "authorityId"> {
  const createdAt = canonicalTimestamp(value.createdAt);
  const expiresAt = canonicalTimestamp(value.expiresAt);
  assertScope(value.scopeKind, value.workspaceId);
  assertResultSchema(value.resultSchema);
  assertMediaType(value.mediaType);
  if (!PRIVACY_CLASSES.has(value.privacyClass as ArtifactPrivacyClass)) {
    return invalidGenericOperationArtifact();
  }
  const privacyClass = value.privacyClass as ArtifactPrivacyClass;
  const scope: ArtifactObjectScope =
    value.scopeKind === "platform"
      ? { scopeKind: "platform", workspaceId: null }
      : { scopeKind: "workspace", workspaceId: value.workspaceId as string };
  if (
    !isCanonicalArtifactUuid(value.artifactId) ||
    !isCanonicalArtifactUuid(value.operationId) ||
    !isCanonicalArtifactSha256(value.sha256) ||
    !isCanonicalArtifactSizeBytes(value.sizeBytes) ||
    typeof value.objectKey !== "string" ||
    value.objectKey !== contentAddressedObjectKey(value.sha256, privacyClass, scope) ||
    (value.sourceDigest !== null &&
      !isCanonicalArtifactSha256(value.sourceDigest)) ||
    createdAt === null ||
    expiresAt === null ||
    Date.parse(expiresAt) <= Date.parse(createdAt)
  ) {
    return invalidGenericOperationArtifact();
  }

  return {
    artifactId: value.artifactId,
    scopeKind: value.scopeKind,
    workspaceId: value.workspaceId as string | null,
    operationId: value.operationId,
    resultSchema: value.resultSchema,
    objectKey: value.objectKey,
    sha256: value.sha256,
    sizeBytes: value.sizeBytes,
    mediaType: value.mediaType,
    privacyClass,
    sourceDigest: value.sourceDigest,
    createdAt,
    expiresAt,
  };
}

export function parseGenericOperationArtifactManifest(
  value: unknown,
): GenericOperationArtifactManifest {
  if (
    !isPlainClosedObject(value, MANIFEST_KEY_SET, MANIFEST_KEYS.length) ||
    value.schemaVersion !== GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA ||
    !isCanonicalArtifactUuid(value.authorityId)
  ) return invalidGenericOperationArtifact();

  const { artifactId, scopeKind, workspaceId, ...content } = parseManifestContent(value);
  return Object.freeze({
    schemaVersion: GENERIC_OPERATION_ARTIFACT_MANIFEST_SCHEMA,
    artifactId,
    scopeKind,
    workspaceId,
    authorityId: value.authorityId,
    ...content,
  });
}

export function parseDiscoveryV3ArtifactManifest(value: unknown): DiscoveryV3ArtifactManifest {
  if (
    !isPlainClosedObject(value, V3_MANIFEST_KEYS, V3_MANIFEST_KEYS.size) ||
    value.schemaVersion !== DISCOVERY_V3_ARTIFACT_MANIFEST_SCHEMA ||
    value.scopeKind !== "workspace" ||
    !isCanonicalArtifactUuid(value.workspaceId) ||
    value.privacyClass !== "PERSONAL_DATA"
  ) return invalidGenericOperationArtifact();

  return Object.freeze({
    schemaVersion: DISCOVERY_V3_ARTIFACT_MANIFEST_SCHEMA,
    ...parseManifestContent(value),
    scopeKind: value.scopeKind,
    workspaceId: value.workspaceId,
    privacyClass: value.privacyClass,
  });
}

export function parseArtifactMaterializationManifest(value: unknown): ArtifactMaterializationManifest {
  if (
    typeof value === "object" && value !== null &&
    Object.getOwnPropertyDescriptor(value, "schemaVersion")?.value === DISCOVERY_V3_ARTIFACT_MANIFEST_SCHEMA
  ) return parseDiscoveryV3ArtifactManifest(value);
  return parseGenericOperationArtifactManifest(value);
}

export function parseGenericOperationArtifactSnapshot(
  value: unknown,
): GenericOperationArtifactSnapshot {
  if (!isPlainClosedObject(value, new Set(["manifest", "expectedFacts"]), 2)) {
    return invalidGenericOperationArtifact();
  }
  const manifest = parseGenericOperationArtifactManifest(value.manifest);
  const expectedFacts = parseArtifactExpectedFactsForResultSchema(
    manifest.resultSchema,
    value.expectedFacts,
  );
  return Object.freeze({ manifest, expectedFacts });
}
