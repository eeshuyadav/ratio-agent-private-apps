import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { PreconditionFailed } from './errors.ts';
import { assertRelativePath } from './keys.ts';
import type { MemoryStorage, StoredObject, WriteCondition } from './storage.ts';

export type S3StorageOptions = {
  bucket: string;
  region?: string;
  endpoint?: string;
  accessKeyId?: string;
  secretAccessKey?: string;
  createBucket?: boolean;
  client?: S3Client;
};

type S3Err = { name?: string; Code?: string; $metadata?: { httpStatusCode?: number } };

const isMissing = (e: S3Err) => e.name === 'NoSuchKey' || e.name === 'NotFound' || e.$metadata?.httpStatusCode === 404;
const isPrecondition = (e: S3Err) =>
  e.name === 'PreconditionFailed' ||
  e.name === 'ConditionalRequestConflict' ||
  e.$metadata?.httpStatusCode === 412 ||
  e.$metadata?.httpStatusCode === 409;

export class S3Storage implements MemoryStorage {
  readonly kind = 's3' as const;
  readonly bucket: string;
  private readonly client: S3Client;
  private readonly createBucket: boolean;
  private bucketReady: Promise<void> | null = null;

  constructor(o: S3StorageOptions) {
    this.bucket = o.bucket;
    this.createBucket = o.createBucket ?? false;
    this.client =
      o.client ??
      new S3Client({
        region: o.region ?? 'us-east-1',
        endpoint: o.endpoint,
        forcePathStyle: Boolean(o.endpoint),
        credentials: o.accessKeyId && o.secretAccessKey ? { accessKeyId: o.accessKeyId, secretAccessKey: o.secretAccessKey } : undefined,
      });
  }

  private ready(): Promise<void> {
    if (!this.createBucket) return Promise.resolve();
    this.bucketReady ??= (async () => {
      try {
        await this.client.send(new HeadBucketCommand({ Bucket: this.bucket }));
      } catch {
        await this.client.send(new CreateBucketCommand({ Bucket: this.bucket }));
      }
    })().catch((e) => {
      this.bucketReady = null;
      throw e;
    });
    return this.bucketReady;
  }

  async get(key: string): Promise<StoredObject | null> {
    assertRelativePath(key);
    await this.ready();
    try {
      const r = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
      const body = r.Body ? await r.Body.transformToString('utf-8') : '';
      return { body, etag: r.ETag ?? '' };
    } catch (e) {
      if (isMissing(e as S3Err)) return null;
      throw e;
    }
  }

  async put(key: string, body: string, cond: WriteCondition, contentType = 'text/plain; charset=utf-8'): Promise<string> {
    assertRelativePath(key);
    await this.ready();
    try {
      const r = await this.client.send(
        new PutObjectCommand({
          Bucket: this.bucket,
          Key: key,
          Body: body,
          ContentType: contentType,
          IfMatch: 'ifMatch' in cond ? cond.ifMatch : undefined,
          IfNoneMatch: 'ifNoneMatch' in cond ? cond.ifNoneMatch : undefined,
        }),
      );
      return r.ETag ?? '';
    } catch (e) {
      if (isPrecondition(e as S3Err)) throw new PreconditionFailed(key);
      throw e;
    }
  }

  async list(prefix: string, limit = 5000): Promise<string[]> {
    assertRelativePath(prefix.replace(/\/$/, ''));
    await this.ready();
    const out: string[] = [];
    let token: string | undefined;
    do {
      const r = await this.client.send(
        new ListObjectsV2Command({ Bucket: this.bucket, Prefix: prefix, ContinuationToken: token, MaxKeys: Math.min(1000, limit - out.length) }),
      );
      for (const o of r.Contents ?? []) if (o.Key && !o.Key.endsWith('/')) out.push(o.Key);
      token = r.IsTruncated && out.length < limit ? r.NextContinuationToken : undefined;
    } while (token);
    return out.sort();
  }
}
