import {
  DeleteObjectsCommand,
  ListObjectsV2Command,
  S3Client,
  S3ServiceException,
} from '@aws-sdk/client-s3';

/** Erases objects retained from the previous website product during workspace purge. */
export class LegacyWorkspaceObjectStorage {
  private readonly bucket: string;
  private readonly client: S3Client;
  private readonly credentialConfigured: boolean;

  constructor(env: NodeJS.ProcessEnv = process.env) {
    const { S3_ACCESS_KEY, S3_SECRET_KEY } = env;
    this.credentialConfigured = Boolean(S3_ACCESS_KEY && S3_SECRET_KEY);
    this.bucket = env.S3_BUCKET ?? 'global-site-builder';
    this.client = new S3Client({
      endpoint: env.S3_ENDPOINT ?? 'http://localhost:9000',
      region: env.S3_REGION ?? 'us-east-1',
      forcePathStyle: (env.S3_FORCE_PATH_STYLE ?? 'true') === 'true',
      credentials: {
        accessKeyId: S3_ACCESS_KEY ?? '',
        secretAccessKey: S3_SECRET_KEY ?? '',
      },
    });
  }

  async prepareForWorkspacePurge(allowMissingBucket: boolean): Promise<boolean> {
    if (!this.credentialConfigured) throw new Error('OBJECT_STORAGE_CREDENTIALS_REQUIRED');
    try {
      await this.client.send(new ListObjectsV2Command({ Bucket: this.bucket, MaxKeys: 1 }));
      return true;
    } catch (error) {
      if (
        allowMissingBucket &&
        error instanceof S3ServiceException &&
        error.name === 'NoSuchBucket' &&
        error.$metadata.httpStatusCode === 404
      ) {
        return false;
      }
      throw new Error('OBJECT_STORAGE_VALIDATION_UNAVAILABLE', { cause: error });
    }
  }

  async deletePrefix(prefix: string, signal?: AbortSignal): Promise<number> {
    if (!prefix.endsWith('/') || prefix.includes('..')) {
      throw new Error('invalid object deletion prefix');
    }
    let deleted = 0;
    for (let page = 0; page < 10_000; page += 1) {
      const listed = await this.client.send(
        new ListObjectsV2Command({
          Bucket: this.bucket,
          Prefix: prefix,
          MaxKeys: 1000,
        }),
        signal ? { abortSignal: signal } : undefined,
      );
      const objects = (listed.Contents ?? [])
        .map(({ Key }) => Key)
        .filter((key): key is string => Boolean(key));
      if (objects.length === 0) return deleted;
      if (objects.length > 0) {
        const result = await this.client.send(
          new DeleteObjectsCommand({
            Bucket: this.bucket,
            Delete: {
              Objects: objects.map((Key) => ({ Key })),
              Quiet: true,
            },
          }),
          signal ? { abortSignal: signal } : undefined,
        );
        if ((result.Errors?.length ?? 0) > 0) {
          throw new Error('Legacy workspace prefix deletion returned object errors');
        }
        deleted += objects.length;
      }
    }
    throw new Error('Legacy workspace prefix deletion exceeded page safety bound');
  }
}
