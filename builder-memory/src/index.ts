import { memoryCfg } from './config.ts';
import { FsStorage } from './fsStorage.ts';
import { BuilderMemory, type BuilderMemoryOptions } from './memory.ts';
import { S3Storage } from './s3Storage.ts';
import type { MemoryStorage } from './storage.ts';

export { buildPromptBlock, DEFAULT_BUDGET_CHARS, type MemorySnapshot, type PromptBlock, type TrimRecord } from './context.ts';
export { MemoryError, type MemoryErrorCode, PreconditionFailed } from './errors.ts';
export { FsStorage } from './fsStorage.ts';
export { assertAppId, assertTurnId, MEMORY_FILES, memoryKey } from './keys.ts';
export { BuilderMemory, type BuilderMemoryOptions, type Caps, type ContextBundle, DEFAULT_CAPS, type TurnResult, type TurnUpdates } from './memory.ts';
export { S3Storage, type S3StorageOptions } from './s3Storage.ts';
export * from './schema.ts';
export { containsSecret, REDACTED, redactSecrets } from './secrets.ts';
export type { MemoryStorage, StoredObject, WriteCondition } from './storage.ts';

export function storageFromEnv(): MemoryStorage {
  if (memoryCfg.store === 's3') {
    return new S3Storage({
      bucket: memoryCfg.s3Bucket,
      region: memoryCfg.s3Region,
      endpoint: memoryCfg.s3Endpoint,
      accessKeyId: memoryCfg.s3AccessKey,
      secretAccessKey: memoryCfg.s3SecretKey,
      createBucket: Boolean(memoryCfg.s3Endpoint),
    });
  }
  return new FsStorage(memoryCfg.localDir);
}

export function memoryFromEnv(o: Omit<BuilderMemoryOptions, 'storage'> = {}): BuilderMemory {
  return new BuilderMemory({ ...o, storage: storageFromEnv() });
}
