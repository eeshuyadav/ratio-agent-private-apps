import type { Ctx, Doc, FetchResult, Json, Logger, Table } from "./types.ts";

export class PlatformError extends Error {
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export interface CtxOptions {
  platformUrl: string;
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
    const res = await fetch(`${o.platformUrl}${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ratio-ticket": o.ticket },
      body: JSON.stringify(body ?? {}),
      signal: AbortSignal.timeout(9000),
    });
    const text = await res.text();
    let parsed: any = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = { error: "bad_response", message: text.slice(0, 200) };
    }
    if (!res.ok) throw new PlatformError(res.status, parsed?.error ?? "error", parsed?.message ?? `platform returned ${res.status}`);
    return parsed as T;
  };

  const table = (name: string): Table => ({
    get: async (id) => (await call<{ item: Doc | null }>(`/v1/db/${name}/get`, { id })).item,
    put: (data, id) => call(`/v1/db/${name}/put`, { id: id ?? null, data }),
    list: (options) => call(`/v1/db/${name}/list`, options ?? {}),
    delete: (id) => call(`/v1/db/${name}/delete`, { id }),
  });

  const db = new Proxy({} as Record<string, Table>, {
    get: (_t, prop) => (typeof prop === "string" ? table(encodeURIComponent(prop)) : undefined),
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
