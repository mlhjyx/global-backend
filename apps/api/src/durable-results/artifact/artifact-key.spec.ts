import { describe, expect, it } from 'vitest';
import {
  contentAddressedObjectKey,
  resolveArtifactObjectKey,
  stagingObjectKey,
} from './artifact-key';

const DIGEST = 'ab'.padEnd(64, '0');
const ARTIFACT_ID = '42c863b9-7c7e-4d28-8678-60ef9a20219b';
const WORKSPACE_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const PLATFORM = { scopeKind: 'platform', workspaceId: null } as const;
const WORKSPACE_SCOPE = { scopeKind: 'workspace', workspaceId: WORKSPACE_A } as const;
const WORKSPACE_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';

describe('artifact object keys', () => {
  it.each([
    [
      'PUBLIC_ORGANIZATION',
      PLATFORM,
      `platform/generic-operation-results/v2/final/public-organization/sha256/ab/${DIGEST}`,
    ],
    [
      'CONFIDENTIAL_TENANT',
      WORKSPACE_SCOPE,
      `ws/${WORKSPACE_A}/generic-operation-results/v2/final/confidential-tenant/sha256/ab/${DIGEST}`,
    ],
    [
      'PERSONAL_DATA',
      { scopeKind: 'workspace' as const, workspaceId: WORKSPACE_A },
      `ws/${WORKSPACE_A}/generic-operation-results/v2/final/personal-data/sha256/ab/${DIGEST}`,
    ],
  ])('derives a physically isolated %s object key', (privacyClass, scope, expected) => {
    expect(contentAddressedObjectKey(DIGEST, privacyClass, scope)).toBe(expected);
  });

  it('never aliases one digest across privacy-class prefixes or across PERSONAL_DATA workspaces', () => {
    expect(
      new Set([
        contentAddressedObjectKey(DIGEST, 'PUBLIC_ORGANIZATION', PLATFORM),
        contentAddressedObjectKey(DIGEST, 'CONFIDENTIAL_TENANT', WORKSPACE_SCOPE),
        contentAddressedObjectKey(DIGEST, 'PERSONAL_DATA', {
          scopeKind: 'workspace',
          workspaceId: WORKSPACE_A,
        }),
        contentAddressedObjectKey(DIGEST, 'PERSONAL_DATA', {
          scopeKind: 'workspace',
          workspaceId: WORKSPACE_B,
        }),
      ]).size,
    ).toBe(4);
  });

  it.each(['PUBLIC_ORGANIZATION', 'CONFIDENTIAL_TENANT', 'PERSONAL_DATA'] as const)(
    'separates identical %s content at each workspace root',
    (privacy) => {
      const a = contentAddressedObjectKey(DIGEST, privacy, { scopeKind: 'workspace', workspaceId: WORKSPACE_A });
      const b = contentAddressedObjectKey(DIGEST, privacy, { scopeKind: 'workspace', workspaceId: WORKSPACE_B });
      expect(a).toContain(`ws/${WORKSPACE_A}/generic-operation-results/v2/final/`);
      expect(b).toContain(`ws/${WORKSPACE_B}/generic-operation-results/v2/final/`);
      expect(a).not.toBe(b);
    },
  );

  it('rejects confidential content in the platform scope', () => {
    expect(() => contentAddressedObjectKey(DIGEST, 'CONFIDENTIAL_TENANT', {
      scopeKind: 'platform', workspaceId: null,
    })).toThrow('GENERIC_OPERATION_ARTIFACT_INVALID');
  });

  it('requires a canonical workspace scope for PERSONAL_DATA and rejects platform/missing scope', () => {
    expect(() =>
      contentAddressedObjectKey(DIGEST, 'PERSONAL_DATA', undefined as never),
    ).toThrow('GENERIC_OPERATION_ARTIFACT_INVALID');
    expect(() =>
      contentAddressedObjectKey(DIGEST, 'PERSONAL_DATA', {
        scopeKind: 'platform',
        workspaceId: null,
      }),
    ).toThrow('GENERIC_OPERATION_ARTIFACT_INVALID');
    expect(() =>
      contentAddressedObjectKey(DIGEST, 'PERSONAL_DATA', {
        scopeKind: 'workspace',
        workspaceId: WORKSPACE_A.toUpperCase(),
      }),
    ).toThrow('GENERIC_OPERATION_ARTIFACT_INVALID');
  });

  it.each([
    `generic-operation-results/v1/final/personal-data/sha256/ab/${DIGEST}`,
    `generic-operation-results/v1/final/personal-data/ws/${WORKSPACE_A}/sha256/ab/${DIGEST}`,
    `ws/${WORKSPACE_B}/generic-operation-results/v2/final/personal-data/sha256/ab/${DIGEST}`,
  ])('rejects a nonmatching persisted key %s', (objectKey) => {
    expect(() => resolveArtifactObjectKey(DIGEST, 'PERSONAL_DATA', {
      scope: WORKSPACE_SCOPE, objectKey,
    })).toThrow('GENERIC_OPERATION_ARTIFACT_INVALID');
  });

  it.each([
    ['an uppercase digest', DIGEST.toUpperCase()],
    ['a shortened digest', DIGEST.slice(0, -1)],
    ['a digest with a prefix', `sha256:${DIGEST}`],
  ])('rejects %s rather than accepting a caller-controlled final key', (_label, digest) => {
    expect(() =>
      contentAddressedObjectKey(digest, 'PERSONAL_DATA', {
        scopeKind: 'workspace',
        workspaceId: WORKSPACE_A,
      }),
    ).toThrow(
      'GENERIC_OPERATION_ARTIFACT_INVALID',
    );
  });

  it('rejects an unknown privacy-class path selector', () => {
    expect(() => contentAddressedObjectKey(DIGEST, 'UNKNOWN' as never, WORKSPACE_SCOPE)).toThrow(
      'GENERIC_OPERATION_ARTIFACT_INVALID',
    );
  });

  it('derives a staging key only from a canonical artifact UUID', () => {
    expect(stagingObjectKey(ARTIFACT_ID, WORKSPACE_SCOPE)).toBe(
      `ws/${WORKSPACE_A}/generic-operation-results/v2/staging/${ARTIFACT_ID}`,
    );
  });

  it.each([
    ['a non-UUID staging id', 'staging-name'],
    ['an uppercase staging id', ARTIFACT_ID.toUpperCase()],
  ])('rejects %s', (_label, artifactId) => {
    expect(() => stagingObjectKey(artifactId, WORKSPACE_SCOPE)).toThrow(
      'GENERIC_OPERATION_ARTIFACT_INVALID',
    );
  });
});
