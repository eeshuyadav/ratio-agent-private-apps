export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

export interface Doc {
  [key: string]: Json;
}

export interface Table {
  get(id: string): Promise<Doc | null>;
  put(data: Doc, id?: string): Promise<{ id: string }>;
  list(options?: { limit?: number; after?: string }): Promise<{ items: { id: string; data: Doc }[]; next: string | null }>;
  delete(id: string): Promise<{ deleted: boolean }>;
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
  db: Record<string, Table>;
  storefront: { publishConfig(config: Json): Promise<{ ok: boolean; path: string }> };
  queue: { enqueue(job: string, data?: Json): Promise<{ queued: boolean }> };
  fetch(url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }): Promise<FetchResult>;
  ratio: { request(req: RatioRequest): Promise<{ status: number; body: Json }> };
  log: Logger;
}

export interface Manifest {
  slug: string;
  name: string;
  tables?: string[];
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
