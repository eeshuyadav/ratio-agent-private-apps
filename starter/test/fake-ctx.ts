import { readFileSync } from "node:fs";
import type { Ctx, Entity, EntityDef, FetchResult, Item, Json, Keys, QueryOptions, RatioRequest, Stored } from "../platform/index.ts";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as {
  data?: { entities?: Record<string, EntityDef> };
  jobs?: Record<string, string>;
  fetch?: string[];
};

const KEY_VALUE = /^[A-Za-z0-9_.:@+=-]{1,128}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;

export class FakePlatformError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export interface FakeCtx extends Ctx {
  rows: Map<string, Map<string, Stored>>;
  published: Json[];
  enqueued: { job: string; data: Json }[];
  logs: { level: string; msg: string; data?: Record<string, unknown> }[];
}

export interface FakeOptions {
  mid?: string;
  fetch?: (url: string) => FetchResult;
  ratio?: (req: RatioRequest) => { status: number; body: Json };
}

function render(template: string, values: Record<string, unknown>, where: string): string {
  return template.replace(/\{([^}]*)\}/g, (_m, name: string) => {
    const v = values[name];
    const s = typeof v === "number" && Number.isInteger(v) ? String(v) : typeof v === "string" ? v : "";
    if (!KEY_VALUE.test(s)) throw new FakePlatformError(400, `${where}: field ${name} must be a string or integer of 1 to 128 letters, digits or _-.:@+=`);
    return s;
  });
}

export const rowKey = (pk: string, sk: string) => `${pk}/${sk}`;

export function fakeCtx(options: FakeOptions = {}): FakeCtx {
  const rows = new Map<string, Map<string, Stored>>();
  const published: Json[] = [];
  const enqueued: { job: string; data: Json }[] = [];
  const logs: FakeCtx["logs"] = [];
  const entities = manifest.data?.entities ?? {};

  const entity = (name: string): Entity => {
    const def = entities[name];
    if (!def) throw new FakePlatformError(404, `entity ${name} is not declared in manifest data.entities`);
    const items = rows.get(name) ?? new Map<string, Stored>();
    rows.set(name, items);
    const keyOf = (values: Record<string, unknown>) => rowKey(render(def.pk, values, `${name}.pk`), render(def.sk, values, `${name}.sk`));
    const put = async (item: Item, cond?: { ifNotExists: true } | { ifVersion: number }) => {
      if (!item || typeof item !== "object" || Array.isArray(item)) throw new FakePlatformError(400, "item must be a JSON object");
      const v = item.v ?? 1;
      if (!Number.isInteger(v) || v < 0) throw new FakePlatformError(400, "v must be an integer from 0");
      if (JSON.stringify(item).length > 64 * 1024) throw new FakePlatformError(413, "item above 64 KB");
      const key = keyOf(item);
      const existing = items.get(key);
      if (cond && "ifNotExists" in cond && existing) return { ok: false };
      if (cond && "ifVersion" in cond && existing?.v !== cond.ifVersion) return { ok: false };
      items.set(key, structuredClone({ ...item, v }) as Stored);
      return { ok: true };
    };
    return {
      get: async (keys: Keys = {}) => {
        const found = items.get(keyOf(keys));
        return found ? structuredClone(found) : null;
      },
      put,
      putIf: (item, cond) => put(item, cond),
      query: async (q: QueryOptions = {}) => {
        const index = q.index === "GSI1";
        if (index && !def.gsi1pk) throw new FakePlatformError(400, `${name} has no GSI1`);
        const pkT = index ? (def.gsi1pk as string) : def.pk;
        const skT = index ? (def.gsi1sk as string) : def.sk;
        const pk = render(pkT, q.keys ?? {}, `${name}.pk`);
        const limit = Math.min(Math.max(q.limit ?? 50, 1), 100);
        const matched = [...items.values()]
          .map((item) => ({ item, pk: render(pkT, item, name), sk: render(skT, item, name) }))
          .filter((r) => r.pk === pk)
          .filter((r) => (q.skPrefix ? r.sk.startsWith(q.skPrefix) : true))
          .filter((r) => (q.skBetween ? r.sk >= q.skBetween[0] && r.sk <= q.skBetween[1] : true))
          .sort((a, b) => (a.sk < b.sk ? -1 : a.sk > b.sk ? 1 : 0));
        if (q.desc) matched.reverse();
        const start = q.after ? matched.findIndex((r) => r.sk === q.after) + 1 : 0;
        const page = matched.slice(start, start + limit);
        const next = start + limit < matched.length ? (page.at(-1)?.sk ?? null) : null;
        return { items: page.map((r) => structuredClone(r.item)), next };
      },
      delete: async (keys: Keys = {}) => ({ deleted: items.delete(keyOf(keys)) }),
      increment: async (keys: Keys, field: string, by = 1) => {
        if (!FIELD.test(field) || field === "v") throw new FakePlatformError(400, `invalid field ${field}`);
        const key = keyOf(keys);
        const current = items.get(key) ?? ({ ...keys, v: 1 } as Stored);
        const before = current[field] ?? 0;
        if (typeof before !== "number") throw new FakePlatformError(400, `${field} is not a number on this item`);
        const value = before + by;
        items.set(key, { ...current, [field]: value });
        return { value };
      },
    };
  };

  const log = (level: string) => (msg: string, data?: Record<string, unknown>) => {
    logs.push({ level, msg, data });
  };

  return {
    app: "test",
    mid: options.mid ?? "testmid",
    requestId: "test-request",
    db: new Proxy({} as Record<string, Entity>, { get: (_t, prop) => (typeof prop === "string" ? entity(prop) : undefined) }),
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
