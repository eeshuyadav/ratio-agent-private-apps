import { readFileSync } from "node:fs";
import type { Ctx, Doc, FetchResult, Json, RatioRequest, Table } from "../platform/index.ts";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as {
  tables?: string[];
  jobs?: Record<string, string>;
  fetch?: string[];
};

const ID = /^[A-Za-z0-9_.:-]{1,64}$/;

export class FakePlatformError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface FakeCtx extends Ctx {
  rows: Map<string, Map<string, Doc>>;
  published: Json[];
  enqueued: { job: string; data: Json }[];
  logs: { level: string; msg: string; data?: Record<string, unknown> }[];
}

export interface FakeOptions {
  mid?: string;
  fetch?: (url: string) => FetchResult;
  ratio?: (req: RatioRequest) => { status: number; body: Json };
}

export function fakeCtx(options: FakeOptions = {}): FakeCtx {
  const rows = new Map<string, Map<string, Doc>>();
  const published: Json[] = [];
  const enqueued: { job: string; data: Json }[] = [];
  const logs: FakeCtx["logs"] = [];
  const declared = new Set(manifest.tables ?? []);

  const table = (name: string): Table => {
    if (!declared.has(name)) throw new FakePlatformError(404, `table ${name} is not declared in manifest.tables`);
    const docs = rows.get(name) ?? new Map<string, Doc>();
    rows.set(name, docs);
    const checkId = (id: string) => {
      if (!ID.test(id)) throw new FakePlatformError(400, "id must be 1 to 64 letters, digits or -_.:");
    };
    return {
      get: async (id) => {
        checkId(id);
        const doc = docs.get(id);
        return doc ? structuredClone(doc) : null;
      },
      put: async (data, id) => {
        const key = id ?? crypto.randomUUID();
        checkId(key);
        if (!data || typeof data !== "object" || Array.isArray(data)) throw new FakePlatformError(400, "data must be a JSON object");
        if (JSON.stringify(data).length > 64 * 1024) throw new FakePlatformError(400, "document above 64 KB");
        docs.set(key, structuredClone(data));
        return { id: key };
      },
      list: async (opts) => {
        const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 100);
        const ids = [...docs.keys()].sort().filter((k) => k > (opts?.after ?? ""));
        const page = ids.slice(0, limit);
        return { items: page.map((id) => ({ id, data: structuredClone(docs.get(id) as Doc) })), next: ids.length > limit ? (page.at(-1) ?? null) : null };
      },
      delete: async (id) => ({ deleted: docs.delete(id) }),
    };
  };

  const log = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    logs.push({ level, msg, data });
  };

  return {
    app: "test",
    mid: options.mid ?? "testmid",
    requestId: "test-request",
    db: new Proxy({} as Record<string, Table>, { get: (_t, prop) => (typeof prop === "string" ? table(prop) : undefined) }),
    storefront: {
      publishConfig: async (config: Json) => {
        published.push(structuredClone(config));
        return { ok: true, path: "test/config.json" };
      },
    },
    queue: {
      enqueue: async (job: string, data?: Json) => {
        if (!manifest.jobs?.[job]) throw new FakePlatformError(404, `job ${job} is not declared in manifest.jobs`);
        enqueued.push({ job, data: data ?? null });
        return { queued: true };
      },
    },
    fetch: async (url) => {
      const host = new URL(url).hostname;
      if (!(manifest.fetch ?? []).includes(host)) throw new FakePlatformError(403, `host ${host} is not in manifest.fetch`);
      if (!options.fetch) throw new Error("fakeCtx: pass options.fetch to stub ctx.fetch");
      return options.fetch(url);
    },
    ratio: {
      request: async (req) => {
        if (!options.ratio) throw new Error("fakeCtx: pass options.ratio to stub ctx.ratio.request");
        return options.ratio(req);
      },
    },
    log: { info: log("info"), warn: log("warn"), error: log("error") },
    rows,
    published,
    enqueued,
    logs,
  };
}
