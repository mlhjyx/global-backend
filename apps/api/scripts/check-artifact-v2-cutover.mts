import { pathToFileURL } from 'node:url';
import { ListMultipartUploadsCommand, ListObjectVersionsCommand, S3Client } from '@aws-sdk/client-s3';
import { PrismaClient } from '@prisma/client';
import { ARTIFACT_READINESS_PREFIX } from '../src/durable-results/artifact/artifact-key';
import { isCanonicalArtifactUuid } from '../src/durable-results/artifact/artifact.types';
import { genericArtifactStorageConfig } from '../src/durable-results/artifact/generic-operation-artifact.storage-config';
import { readArtifactCutoverLedger } from './artifact-cutover-ledger.mjs';

export { readArtifactCutoverLedger };

function isReadinessKey(key: string | undefined): boolean {
  if (!key) throw new Error('ARTIFACT_INVENTORY_KEY_MISSING');
  return key.startsWith(ARTIFACT_READINESS_PREFIX) &&
    isCanonicalArtifactUuid(key.slice(ARTIFACT_READINESS_PREFIX.length));
}

export async function inventoryArtifactCutover(
  s3: Pick<S3Client, 'send'>,
  bucket: string,
  readLedger: () => Promise<Record<string, bigint>>,
): Promise<Record<string, number | bigint>> {
  let objectVersions = 0;
  let deleteMarkers = 0;
  let incompleteMultipartUploads = 0;
  let versionMarker: { KeyMarker?: string; VersionIdMarker?: string } = {};
  for (;;) {
    const page = await s3.send(new ListObjectVersionsCommand({ Bucket: bucket, ...versionMarker }));
    objectVersions += (page.Versions ?? []).filter((entry) => !isReadinessKey(entry.Key)).length;
    deleteMarkers += (page.DeleteMarkers ?? []).filter((entry) => !isReadinessKey(entry.Key)).length;
    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker || (page.NextKeyMarker === versionMarker.KeyMarker &&
        page.NextVersionIdMarker === versionMarker.VersionIdMarker)) {
      throw new Error('ARTIFACT_INVENTORY_PAGE_INCOMPLETE');
    }
    versionMarker = { KeyMarker: page.NextKeyMarker, VersionIdMarker: page.NextVersionIdMarker };
  }
  let uploadMarker: { KeyMarker?: string; UploadIdMarker?: string } = {};
  for (;;) {
    const page = await s3.send(new ListMultipartUploadsCommand({ Bucket: bucket, ...uploadMarker }));
    incompleteMultipartUploads += (page.Uploads ?? []).filter((entry) => !isReadinessKey(entry.Key)).length;
    if (!page.IsTruncated) break;
    if (!page.NextKeyMarker || (page.NextKeyMarker === uploadMarker.KeyMarker &&
        page.NextUploadIdMarker === uploadMarker.UploadIdMarker)) {
      throw new Error('ARTIFACT_INVENTORY_PAGE_INCOMPLETE');
    }
    uploadMarker = { KeyMarker: page.NextKeyMarker, UploadIdMarker: page.NextUploadIdMarker };
  }
  const ledger = await readLedger();
  return { objectVersions, deleteMarkers, incompleteMultipartUploads, ...ledger };
}

export async function artifactCutoverExitCode(
  inventory: () => Promise<Record<string, number | bigint>>,
): Promise<number> {
  try {
    const counts = await inventory();
    console.log(JSON.stringify(counts, (_key, value: unknown) =>
      typeof value === 'bigint' ? value.toString() : value));
    return Object.values(counts).some((count) => count !== 0 && count !== 0n) ? 1 : 0;
  } catch {
    console.error('ARTIFACT_V2_CUTOVER_INVENTORY_UNAVAILABLE');
    return 2;
  }
}

async function readConfiguredInventory(): Promise<Record<string, number | bigint>> {
  const databaseUrl = process.env.ARTIFACT_CUTOVER_DATABASE_URL;
  if (!databaseUrl) throw new Error('ARTIFACT_CUTOVER_DATABASE_URL_REQUIRED');
  const config = genericArtifactStorageConfig({
    ...process.env,
    GENERIC_OPERATION_ARTIFACT_S3_ACCESS_KEY: process.env.ARTIFACT_CUTOVER_S3_ACCESS_KEY,
    GENERIC_OPERATION_ARTIFACT_S3_SECRET_KEY: process.env.ARTIFACT_CUTOVER_S3_SECRET_KEY,
  });
  const db = new PrismaClient({ datasourceUrl: databaseUrl });
  const s3 = new S3Client({
    endpoint: config.endpoint,
    region: config.region,
    forcePathStyle: config.forcePathStyle,
    credentials: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
    requestHandler: { connectionTimeout: 3_000, requestTimeout: 30_000 },
  });
  try {
    return await inventoryArtifactCutover(s3, config.bucket, () => readArtifactCutoverLedger(db));
  } finally {
    s3.destroy();
    await db.$disconnect();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await artifactCutoverExitCode(readConfiguredInventory);
}
