import type { Ctx, Entity, FetchResult, Item, Json, Logger, Stored } from "./types.ts";

export class PlatformError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export type Transport = (path: string, ticket: string, body: unknown) => Promise<{ status: number; text: string }>;

export function httpTransport(platformUrl: string): Transport {
  return async (path, ticket, body) => {
    const res = await fetch(`${platformUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ratio-ticket": ticket },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(9000),
    });
    return { status: res.status, text: await res.text() };
  };
}

export interface CtxOptions {
  transport: Transport;
  app: string;
  mid: string;
  requestId: string;
  ticket: string;
}

function logger(app: string, mid: string, rid: string): Logger {
  const write = (level: string) => (msg: string, data?: Record<string, unknown>) =>
    console.log(JSON.stringify({ level, msg, app, mid, rid, ...(data ?? {}) }));
  return { info: write("info"), warn: write("warn"), error: write("error") };
}

export function createCtx(o: CtxOptions): Ctx {
  const call = async <T>(path: string, body: unknown): Promise<T> => {
    const res = await o.transport(path, o.ticket, body);
    const text = res.text;
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: "bad_response", message: text.slice(0, 200) };
    }
    if (res.status < 200 || res.status >= 300) throw new PlatformError(res.status, parsed?.error ?? "error", parsed?.message ?? `platform returned ${res.status}`);
    return parsed as T;
  };

  const entity = (name: string): Entity => ({
    get: async (keys) => (await call<{ item: Stored<Item> | null }>(`/v1/db/${name}/get`, { keys: keys ?? {} })).item,
    put: (item, options) => call(`/v1/db/${name}/put`, { item, if: options ?? null }),
    putIf: (item, condition) => call(`/v1/db/${name}/put`, { item, if: condition }),
    query: (options) => call(`/v1/db/${name}/query`, options ?? {}),
    delete: (keys) => call(`/v1/db/${name}/delete`, { keys: keys ?? {} }),
    increment: (keys, field, by = 1) => call(`/v1/db/${name}/increment`, { keys, field, by }),
  });

  const db = new Proxy({} as Record<string, Entity>, {
    get: (_t, prop) => (typeof prop === "string" ? entity(encodeURIComponent(prop)) : undefined),
  });

  return {
    app: o.app,
    mid: o.mid,
    requestId: o.requestId,
    db,
    storefront: { publishConfig: (config: Json) => call("/v1/storefront/config", { config }) },
    queue: { enqueue: (job: string, data?: Json) => call("/v1/queue/enqueue", { job, data: data ?? null }) },
    fetch: (url, init) => call<FetchResult>("/v1/fetch", { url, method: init?.method ?? "GET", headers: init?.headers ?? {}, body: init?.body ?? null }),
    ratio: { request: (req) => call("/v1/ratio", req) },
    log: logger(o.app, o.mid, o.requestId),
  };
}
