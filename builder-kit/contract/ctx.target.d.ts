declare module "@ratio/app" {
  export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

  export interface Item {
    v: number;
    [field: string]: Json;
  }

  export type Keys = Record<string, string | number>;

  export interface QueryOptions {
    keys?: Keys;
    index?: "GSI1" | "GSI2" | "GSI3" | "GSI4" | "GSI5";
    skPrefix?: string;
    skBetween?: [string, string];
    limit?: number;
    after?: string;
    desc?: boolean;
  }

  export interface Entity<T extends Item = Item> {
    get(keys: Keys): Promise<T | null>;
    put(item: T): Promise<{ ok: true }>;
    putIf(item: T, condition: { ifNotExists: true } | { ifVersion: number }): Promise<{ ok: boolean }>;
    query(options: QueryOptions): Promise<{ items: T[]; next: string | null }>;
    delete(keys: Keys): Promise<{ deleted: boolean }>;
    increment(keys: Keys, field: string, by?: number): Promise<{ value: number }>;
  }

  export interface FetchResult {
    status: number;
    contentType: string;
    body: string;
  }

  export interface Ctx {
    app: string;
    mid: string;
    requestId: string;
    db: Record<string, Entity>;
    storefront: { publishConfig(config: Json): Promise<{ ok: boolean; path: string }> };
    queue: { enqueue(job: string, data?: Json): Promise<{ queued: boolean }> };
    fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResult>;
    ratio: {
      request(req: { method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE"; path: string; query?: Record<string, string | number | boolean>; body?: Json }): Promise<{ status: number; body: Json }>;
    };
    log: {
      info(msg: string, data?: Record<string, unknown>): void;
      warn(msg: string, data?: Record<string, unknown>): void;
      error(msg: string, data?: Record<string, unknown>): void;
    };
  }

  export class HttpError extends Error {
    readonly status: number;
    constructor(status: number, message: string);
  }
}
