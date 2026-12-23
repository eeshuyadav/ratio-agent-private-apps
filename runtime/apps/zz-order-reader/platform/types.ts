export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface Item {
  v?: number;
  [field: string]: Json | undefined;
}

export type Stored<T extends Item = Item> = T & { v: number };

export type Keys = Record<string, string | number>;

export type PutCondition = { ifNotExists: true } | { ifVersion: number };

export interface QueryOptions {
  keys?: Keys;
  index?: "GSI1";
  skPrefix?: string;
  skBetween?: [string, string];
  limit?: number;
  after?: string | null;
  desc?: boolean;
}

export interface Entity<T extends Item = Item> {
  get(keys?: Keys): Promise<Stored<T> | null>;
  put(item: T, options?: PutCondition): Promise<{ ok: boolean }>;
  putIf(item: T, condition: PutCondition): Promise<{ ok: boolean }>;
  query(options?: QueryOptions): Promise<{ items: Stored<T>[]; next: string | null }>;
  delete(keys?: Keys): Promise<{ deleted: boolean }>;
  increment(keys: Keys, field: string, by?: number): Promise<{ value: number }>;
}

export interface EntityDef {
  pk: string;
  sk: string;
  gsi1pk?: string;
  gsi1sk?: string;
  ttlDays?: number;
}

export interface DataBlock {
  entities: Record<string, EntityDef>;
}

export interface FetchResult {
  status: number;
  contentType: string;
  body: string;
}

export interface RatioRequest {
  method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  query?: Record<string, string | number | boolean>;
  body?: Json;
}

export interface Logger {
  info(msg: string, data?: Record<string, unknown>): void;
  warn(msg: string, data?: Record<string, unknown>): void;
  error(msg: string, data?: Record<string, unknown>): void;
}

export interface Ctx {
  app: string;
  mid: string;
  requestId: string;
  db: Record<string, Entity>;
  storefront: { publishConfig(config: Json): Promise<{ ok: boolean; path: string }> };
  queue: { enqueue(job: string, data?: Json): Promise<{ queued: boolean }> };
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResult>;
  ratio: { request(req: RatioRequest): Promise<{ status: number; body: Json }> };
  log: Logger;
}

export interface Manifest {
  slug: string;
  name: string;
  data?: DataBlock;
  routes?: Record<string, { auth: "admin" | "public" }>;
  webhooks?: Record<string, string>;
  jobs?: Record<string, string>;
  cron?: Record<string, { schedule: string; handler: string }>;
  fetch?: string[];
  onInstall?: string;
  limits?: { concurrency?: number; rps?: number; timeoutMs?: number; memoryMb?: number };
}

export interface InvokeEvent {
  kind: "route" | "public" | "webhook" | "job" | "cron" | "install";
  app: string;
  handler: string;
  name: string;
  mid: string;
  rid: string;
  ticket: string;
  body: Json;
  query: Json;
}

export interface InvokeReply {
  status: number;
  body: Json;
}

export type Handler = (ctx: Ctx, body: any, extra: { name: string; query: any; kind: InvokeEvent["kind"] }) => unknown;
