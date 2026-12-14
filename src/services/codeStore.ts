import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  CreateBucketCommand,
  GetObjectCommand,
  HeadBucketCommand,
  ListObjectsV2Command,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { cfg, paths } from '../config.ts';

export type BundleInfo = { version: number; bytes: number; at: number };

interface CodeStore {
  put(projectId: string, data: Uint8Array): Promise<number>;
  read(projectId: string, version?: number): Promise<Buffer | null>;
  list(projectId: string): Promise<BundleInfo[]>;
}

const name = (v: number) => `${String(v).padStart(6, '0')}.bundle`;
const versionOf = (key: string) => Number(key.split('/').pop()?.replace('.bundle', ''));

const localStore: CodeStore = {
  async put(projectId, data) {
    const dir = join(paths.bundles, projectId);
    mkdirSync(dir, { recursive: true });
    const version = ((await this.list(projectId)).at(-1)?.version ?? 0) + 1;
    writeFileSync(join(dir, name(version)), data);
    return version;
  },
  async read(projectId, version) {
    const v = version ?? (await this.list(projectId)).at(-1)?.version;
    if (!v) return null;
    const p = join(paths.bundles, projectId, name(v));
    return existsSync(p) ? readFileSync(p) : null;
  },
  async list(projectId) {
    const dir = join(paths.bundles, projectId);
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .filter((f) => f.endsWith('.bundle'))
      .map((f) => {
        const s = statSync(join(dir, f));
        return { version: versionOf(f), bytes: s.size, at: s.mtimeMs };
      })
      .sort((a, b) => a.version - b.version);
  },
};

let client: S3Client | null = null;
let bucketReady: Promise<void> | null = null;

function s3(): S3Client {
  if (!client) {
    client = new S3Client({
      region: cfg.s3Region,
      endpoint: cfg.s3Endpoint,
      forcePathStyle: Boolean(cfg.s3Endpoint),
      credentials:
        cfg.s3AccessKey && cfg.s3SecretKey ? { accessKeyId: cfg.s3AccessKey, secretAccessKey: cfg.s3SecretKey } : undefined,
    });
  }
  return client;
}

function ensureBucket(): Promise<void> {
  bucketReady ??= (async () => {
    try {
      await s3().send(new HeadBucketCommand({ Bucket: cfg.s3Bucket }));
    } catch {
      await s3().send(new CreateBucketCommand({ Bucket: cfg.s3Bucket }));
    }
  })().catch((e) => {
    bucketReady = null;
    throw e;
  });
  return bucketReady;
}

const s3Store: CodeStore = {
  async put(projectId, data) {
    await ensureBucket();
    const version = ((await this.list(projectId)).at(-1)?.version ?? 0) + 1;
    await s3().send(
      new PutObjectCommand({
        Bucket: cfg.s3Bucket,
        Key: `projects/${projectId}/${name(version)}`,
        Body: Buffer.from(data),
        ContentType: 'application/x-git-bundle',
      }),
    );
    return version;
  },
  async read(projectId, version) {
    await ensureBucket();
    const v = version ?? (await this.list(projectId)).at(-1)?.version;
    if (!v) return null;
    try {
      const r = await s3().send(new GetObjectCommand({ Bucket: cfg.s3Bucket, Key: `projects/${projectId}/${name(v)}` }));
      return Buffer.from(await (r.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());
    } catch {
      return null;
    }
  },
  async list(projectId) {
    await ensureBucket();
    const out: BundleInfo[] = [];
    let token: string | undefined;
    do {
      const r = await s3().send(
        new ListObjectsV2Command({ Bucket: cfg.s3Bucket, Prefix: `projects/${projectId}/`, ContinuationToken: token }),
      );
      for (const o of r.Contents ?? []) {
        if (o.Key?.endsWith('.bundle')) out.push({ version: versionOf(o.Key), bytes: o.Size ?? 0, at: o.LastModified?.getTime() ?? 0 });
      }
      token = r.IsTruncated ? r.NextContinuationToken : undefined;
    } while (token);
    return out.sort((a, b) => a.version - b.version);
  },
};

const releaseKey = (projectId: string, n: number) => `projects/${projectId}/releases/${String(n).padStart(4, '0')}-admin.zip`;

export async function putReleaseZip(projectId: string, n: number, data: Uint8Array): Promise<void> {
  if (cfg.codeStore !== 's3') {
    const p = join(paths.bundles, releaseKey(projectId, n).replace(/^projects\//, ''));
    mkdirSync(join(p, '..'), { recursive: true });
    writeFileSync(p, data);
    return;
  }
  await ensureBucket();
  await s3().send(
    new PutObjectCommand({ Bucket: cfg.s3Bucket, Key: releaseKey(projectId, n), Body: Buffer.from(data), ContentType: 'application/zip' }),
  );
}

export async function readReleaseZip(projectId: string, n: number): Promise<Buffer | null> {
  if (cfg.codeStore !== 's3') {
    const p = join(paths.bundles, releaseKey(projectId, n).replace(/^projects\//, ''));
    return existsSync(p) ? readFileSync(p) : null;
  }
  try {
    const r = await s3().send(new GetObjectCommand({ Bucket: cfg.s3Bucket, Key: releaseKey(projectId, n) }));
    return Buffer.from(await (r.Body as { transformToByteArray(): Promise<Uint8Array> }).transformToByteArray());
  } catch {
    return null;
  }
}

const store = (): CodeStore => (cfg.codeStore === 's3' ? s3Store : localStore);

export const putBundle = (projectId: string, data: Uint8Array) => store().put(projectId, data);
export const readBundle = (projectId: string, version?: number) => store().read(projectId, version);
export const listBundles = (projectId: string) => store().list(projectId);
