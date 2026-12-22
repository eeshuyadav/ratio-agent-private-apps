export type StoredObject = { body: string; etag: string };

export type WriteCondition = { ifMatch: string } | { ifNoneMatch: '*' } | Record<string, never>;

export interface MemoryStorage {
  readonly kind: 'local' | 's3';
  get(key: string): Promise<StoredObject | null>;
  put(key: string, body: string, cond: WriteCondition, contentType?: string): Promise<string>;
  list(prefix: string, limit?: number): Promise<string[]>;
}
