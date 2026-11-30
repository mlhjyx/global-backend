import { describe, expect, it } from 'vitest';
import { personalCleanupObjectKey, workspaceCleanupPrivacy } from './artifact-cleanup-key';

const ws = 'e03abddd-1307-47cb-a731-7e7a786615a0';
const otherWs = 'cc959e3f-e45e-4c25-9b07-dc03481fa17b';
const sha256 = 'ab'.repeat(32);
const suffix = `sha256/ab/${sha256}`;
const v1 = 'generic-operation-results/v1/final';
const v2 = `ws/${ws}/generic-operation-results/v2/final`;

describe('historical artifact cleanup keys', () => {
  it.each([
    ['legacy_global', `${v1}/personal-data/${suffix}`],
    ['legacy_workspace', `${v1}/personal-data/ws/${ws}/${suffix}`],
    ['workspace', `${v2}/personal-data/${suffix}`],
  ] as const)('derives and recognizes the exact %s erasure key', (scope, key) => {
    expect(personalCleanupObjectKey(ws, sha256, scope)).toBe(key);
    expect(workspaceCleanupPrivacy(ws, sha256, key)).toBe('PERSONAL_DATA');
  });

  it.each([
    ['public-organization', 'PUBLIC_ORGANIZATION'],
    ['confidential-tenant', 'CONFIDENTIAL_TENANT'],
    ['personal-data', 'PERSONAL_DATA'],
  ] as const)('recognizes exact v1 shared and v2 tenant %s paths', (path, privacy) => {
    expect(workspaceCleanupPrivacy(ws, sha256, `${v1}/${path}/${suffix}`)).toBe(privacy);
    expect(workspaceCleanupPrivacy(ws, sha256, `${v2}/${path}/${suffix}`)).toBe(privacy);
  });

  it.each([
    `${v2}/personal-data/${suffix}/extra`,
    `${v2}/personal-data/${suffix.replace('/ab/', '/cd/')}`,
    `${v2}/personal-data/${suffix.replace(sha256, 'cd'.repeat(32))}`,
    `${v2.replace(ws, otherWs)}/personal-data/${suffix}`,
    `${v1}/personal-data/ws/${otherWs}/${suffix}`,
    `${v1}/confidential-tenant/ws/${ws}/${suffix}`,
    `platform/generic-operation-results/v2/final/public-organization/${suffix}`,
    `ws/${ws}/generic-operation-results/v2/staging/${otherWs}`,
  ])('rejects a different or out-of-scope key %s', (key) => {
    expect(workspaceCleanupPrivacy(ws, sha256, key)).toBeNull();
  });

  it('rejects malformed input identity', () => {
    expect(workspaceCleanupPrivacy('not-a-workspace', sha256, `${v1}/personal-data/${suffix}`)).toBeNull();
    expect(workspaceCleanupPrivacy(ws, sha256.toUpperCase(), `${v1}/personal-data/${suffix}`)).toBeNull();
  });
});
