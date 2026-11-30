import { ListMultipartUploadsCommand, ListObjectVersionsCommand } from '@aws-sdk/client-s3';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { artifactCutoverExitCode, inventoryArtifactCutover } from './check-artifact-v2-cutover.mjs';

const readiness = 'generic-operation-results/v1/readiness/c01579bb-8dad-40c9-a31b-c00c0075bee3';
const emptyLedger = {
  unexpiredNonV2Manifests: 0n, unknownLayoutKeys: 0n, activeBudgetOperations: 0n,
  activeDiscoveryOperations: 0n, activeWorkspacePurges: 0n,
  nonV2ResultUnknown: 0n, nonV2UnfinishedPromotions: 0n,
  nonV2UnfinishedCleanupCommands: 0n, nonV2WorkspacePurgeTargets: 0n,
  legacyUnqueuedTombstones: 0n,
};
const send = vi.fn();
const readLedger = vi.fn();

beforeEach(() => {
  send.mockReset().mockResolvedValue({});
  readLedger.mockReset().mockResolvedValue(emptyLedger);
});

describe('artifact cutover inventory', () => {
  async function run() {
    return artifactCutoverExitCode(() => inventoryArtifactCutover({ send }, 'test-bucket', readLedger));
  }

  it('passes an empty snapshot and ignores canonical readiness key versions, markers and uploads', async () => {
    send.mockResolvedValue({
      Versions: [{ Key: readiness }], DeleteMarkers: [{ Key: readiness }], Uploads: [{ Key: readiness }],
    });
    await expect(run()).resolves.toBe(0);
  });

  it.each(Object.keys(emptyLedger))('blocks a nonzero %s count on its own', async (field) => {
    readLedger.mockResolvedValue({ ...emptyLedger, [field]: 1n });
    await expect(run()).resolves.toBe(1);
  });

  it.each([
    ['Versions', 'generic-operation-results/v1/final/public-organization/sha256/ab/object'],
    ['DeleteMarkers', 'generic-operation-results/v1/staging/old'],
    ['Uploads', 'unrecognized/prefix'],
    ['Versions', 'generic-operation-results/v1/readiness/not-a-uuid'],
  ])('blocks a non-readiness entry in %s', async (field, Key) => {
    send.mockResolvedValue({ [field]: [{ Key }] });
    await expect(run()).resolves.toBe(1);
  });

  it('continues both listings with the correct pair of markers', async () => {
    send
      .mockResolvedValueOnce({ IsTruncated: true, NextKeyMarker: readiness, NextVersionIdMarker: 'v1' })
      .mockResolvedValueOnce({ Versions: [{ Key: 'unknown/final' }] })
      .mockResolvedValueOnce({ IsTruncated: true, NextKeyMarker: readiness, NextUploadIdMarker: 'u1' })
      .mockResolvedValueOnce({ Uploads: [{ Key: 'unknown/staging' }] });
    const counts = await inventoryArtifactCutover({ send }, 'test-bucket', readLedger);
    expect(counts).toMatchObject({ objectVersions: 1, incompleteMultipartUploads: 1 });
    expect(send.mock.calls[1][0]).toBeInstanceOf(ListObjectVersionsCommand);
    expect(send.mock.calls[1][0].input).toMatchObject({ KeyMarker: readiness, VersionIdMarker: 'v1' });
    expect(send.mock.calls[3][0]).toBeInstanceOf(ListMultipartUploadsCommand);
    expect(send.mock.calls[3][0].input).toMatchObject({ KeyMarker: readiness, UploadIdMarker: 'u1' });
  });

  it('fails closed when S3 or PostgreSQL denies access or a page cannot be continued', async () => {
    send.mockRejectedValueOnce(new Error('AccessDenied'));
    await expect(run()).resolves.toBe(2);
    readLedger.mockRejectedValueOnce(new Error('query would be affected by row-level security'));
    await expect(run()).resolves.toBe(2);
    send.mockResolvedValueOnce({ IsTruncated: true });
    await expect(run()).resolves.toBe(2);
  });
});
