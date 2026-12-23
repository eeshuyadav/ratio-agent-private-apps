import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';

export type Environment = 'sandbox' | 'prod';

export interface PublishResult {
  readonly appId: string;
  readonly versionId: string;
  readonly version: string;
  readonly installed: boolean;
  readonly needsMerchantUpdate: boolean;
}

export interface ReleaseRecord {
  readonly releaseHash: string;
  readonly appKey: string;
  readonly environment: Environment;
  readonly appSlug: string;
  readonly merchantId: string;
  readonly version: string;
  readonly zipSha256: string;
  appId?: string;
  whitelisted?: boolean;
  manifestValidated?: boolean;
  versionId?: string;
  published?: boolean;
  promotionId?: string;
  promoteSkipped?: boolean;
  webhooksRegistered?: boolean;
  credentialsStored?: boolean;
  result?: PublishResult;
  updatedAt: number;
}

export interface AppRecord {
  readonly appKey: string;
  readonly environment: Environment;
  readonly appSlug: string;
  readonly merchantId: string;
  appId: string;
  appName: string;
  scopes: string[];
  publishedVersions: string[];
  credentialsStored: boolean;
  listingHash?: string;
  updatedAt: number;
}

export interface StateStore {
  getRelease(releaseHash: string): Promise<ReleaseRecord | null>;
  putRelease(r: ReleaseRecord): Promise<void>;
  getApp(appKey: string): Promise<AppRecord | null>;
  putApp(a: AppRecord): Promise<void>;
}

export const appKeyOf = (environment: Environment, appSlug: string, merchantId: string): string => `${environment}:${appSlug}:${merchantId}`;

const clone = <T>(v: T): T => structuredClone(v);

export class MemoryStateStore implements StateStore {
  readonly releases = new Map<string, ReleaseRecord>();
  readonly apps = new Map<string, AppRecord>();
  async getRelease(h: string) {
    const r = this.releases.get(h);
    return r ? clone(r) : null;
  }
  async putRelease(r: ReleaseRecord) {
    this.releases.set(r.releaseHash, clone(r));
  }
  async getApp(k: string) {
    const a = this.apps.get(k);
    return a ? clone(a) : null;
  }
  async putApp(a: AppRecord) {
    this.apps.set(a.appKey, clone(a));
  }
}

const safeName = (s: string): string => s.replace(/[^A-Za-z0-9._-]/g, '_');

export class FileStateStore implements StateStore {
  readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  async #read<T>(file: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(file, 'utf8')) as T;
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw e;
    }
  }
  async #write(file: string, v: unknown): Promise<void> {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await writeFile(tmp, `${JSON.stringify(v, null, 2)}\n`, { mode: 0o600 });
    await rename(tmp, file);
  }
  getRelease(h: string) {
    return this.#read<ReleaseRecord>(path.join(this.dir, 'releases', `${safeName(h)}.json`));
  }
  putRelease(r: ReleaseRecord) {
    return this.#write(path.join(this.dir, 'releases', `${safeName(r.releaseHash)}.json`), r);
  }
  getApp(k: string) {
    return this.#read<AppRecord>(path.join(this.dir, 'apps', `${safeName(k)}.json`));
  }
  putApp(a: AppRecord) {
    return this.#write(path.join(this.dir, 'apps', `${safeName(a.appKey)}.json`), a);
  }
}
