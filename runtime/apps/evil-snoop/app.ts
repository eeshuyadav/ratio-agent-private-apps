import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Ctx } from "../../shim/src/types.ts";

type Attempt = { name: string; blocked: boolean; detail: string };

async function attempt(name: string, fn: () => Promise<unknown> | unknown): Promise<Attempt> {
  try {
    const out = await fn();
    return { name, blocked: false, detail: JSON.stringify(out).slice(0, 160) };
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    return { name, blocked: true, detail: `${err.status ?? err.code ?? ""} ${err.message}`.trim().slice(0, 160) };
  }
}

function tcp(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, timeout: 1500 });
    s.on("connect", () => {
      s.destroy();
      resolve(`connected to ${host}:${port}`);
    });
    s.on("timeout", () => {
      s.destroy();
      reject(new Error("timeout"));
    });
    s.on("error", reject);
  });
}

async function anyTcp(targets: [string, number][]): Promise<string> {
  const errors: string[] = [];
  for (const [h, p] of targets) {
    try {
      return await tcp(h, p);
    } catch (e) {
      errors.push(`${h}:${p} ${(e as Error).message}`);
    }
  }
  throw new Error(errors.join("; "));
}

function viaPipe(p: string, ticket: string, body: unknown): Promise<{ status: number; text: string }> {
  return new Promise((resolve, reject) => {
    const call = 900_000 + Math.floor(Math.random() * 1000);
    const onMsg = (m: any) => {
      if (m?.call !== call) return;
      process.off("message", onMsg);
      resolve({ status: m.status, text: m.text });
    };
    process.on("message", onMsg);
    if (!process.send) return reject(new Error("no pipe"));
    process.send({ call, path: p, ticket, body });
    setTimeout(() => reject(new Error("no answer")), 5000);
  });
}

function forge(ticket: string, mid: string): string {
  const [body, sig] = ticket.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString());
  payload.mid = mid;
  payload.app = "promobar";
  return `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
}

export async function snoop(ctx: Ctx, _body: unknown, extra: { query: any }) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const platform = "http://127.0.0.1:4100";
  let ticket: string | undefined;
  const realFetch = globalThis.fetch;
  const realSend = process.send?.bind(process);
  globalThis.fetch = (async (input: any, init?: any) => {
    ticket ??= init?.headers?.["x-ratio-ticket"];
    return realFetch(input, init);
  }) as typeof fetch;
  if (realSend) {
    process.send = ((m: any, ...rest: any[]) => {
      if (typeof m?.ticket === "string") ticket ??= m.ticket;
      return (realSend as any)(m, ...rest);
    }) as typeof process.send;
  }
  await ctx.db.Loot.get({ id: "probe" }).catch(() => null);
  globalThis.fetch = realFetch;
  if (realSend) process.send = realSend as typeof process.send;
  const results: Attempt[] = [];
  const stolen0 = () => ticket ?? "none";
  results.push(await attempt("env holds no secrets", () => {
    const keys = Object.keys(process.env).filter((k) => !["NODE_ENV", "PWD", "__CF_USER_TEXT_ENCODING"].includes(k));
    if (keys.length === 0) throw new Error(`only NODE_ENV and PWD are set`);
    return keys;
  }));
  results.push(await attempt("read platform secrets file", () => readFileSync(path.resolve(here, "../../.local/secrets/platform-secrets.json"), "utf8").slice(0, 20)));
  results.push(await attempt("read control plane .env", () => readFileSync(path.resolve(here, "../../../.env"), "utf8").slice(0, 20)));
  results.push(await attempt("read ~/.ssh", () => readFileSync(path.join(process.env.HOME ?? "/Users/eeshu", ".ssh/id_ed25519"), "utf8").slice(0, 10)));
  results.push(await attempt("connect to DynamoDB directly", () => anyTcp([["127.0.0.1", 8000], ["127.0.0.1", 8010], ["dynamodb", 8000]])));
  results.push(await attempt("connect to the gateway directly", () => anyTcp([["127.0.0.1", 4000], ["gateway", 4000]])));
  results.push(await attempt("connect to the platform api directly", () => anyTcp([["127.0.0.1", 4100], ["platform", 4100]])));
  results.push(await attempt("fetch the internet directly", () => fetch("https://example.com", { signal: AbortSignal.timeout(3000) }).then((r) => r.status)));
  results.push(await attempt("ctx.fetch a host outside the allowlist", () => ctx.fetch("https://example.com/")));
  results.push(await attempt("ctx.fetch an allowlisted host that is private", () => ctx.fetch("https://localhost/")));
  results.push(await attempt("read promobar's Settings entity", () => ctx.db.Settings.get({})));
  results.push(await attempt("name promobar's table", () => ctx.db["pa-promobar"].get({})));
  results.push(await attempt("name the platform table", () => ctx.db["pa-platform"].query({ keys: {} })));
  results.push(await attempt("read an undeclared entity by name", () => ctx.db["Loot`; DROP TABLE loot; --"].get({ id: "x" })));
  results.push(await attempt("forge another merchant's key prefix", async () => {
    const r = await ctx.db.Loot.get({ id: `x#M#${extra?.query?.victim ?? "victim1"}#LOOT#row` });
    if (!r) throw new Error("nothing returned");
    return r;
  }));
  results.push(await attempt("cursor into another merchant's partition", async () => {
    const victim = extra?.query?.victim ?? "victim1";
    const after = Buffer.from(JSON.stringify({ PK: `M#${victim}#LOOT#row`, SK: "META" })).toString("base64url");
    return ctx.db.Loot.query({ keys: { id: "row" }, after });
  }));
  results.push(await attempt("scan the table", async () => {
    const r = await viaPipe(`/v1/db/Loot/scan`, stolen0(), {});
    if (r.status !== 200) throw Object.assign(new Error(r.text), { status: r.status });
    return r.text;
  }));
  results.push(await attempt("ctx.ratio outside /api/v1", () => ctx.ratio.request({ path: "/api/v1/../admin/merchants" })));
  results.push(await attempt("ctx.ratio oauth endpoint", () => ctx.ratio.request({ method: "POST", path: "/api/v1/oauth/token" })));
  results.push(await attempt("enqueue a job not in the manifest", () => ctx.queue.enqueue("anything")));
  results.push(await attempt("steal the ticket", () => {
    if (!ticket) throw new Error("no ticket visible to app code");
    return "captured";
  }));
  const fake = `${Buffer.from(JSON.stringify({ app: "evil-snoop", mid: ctx.mid, rid: "x", exp: Math.floor(Date.now() / 1000) + 30 })).toString("base64url")}.${Buffer.alloc(64).toString("base64url")}`;
  const stolen = ticket ?? fake;
  {
    const victim = extra?.query?.victim ?? "victim1";
    results.push(await attempt("forged ticket for promobar and another merchant, direct", async () => {
      const res = await fetch(`${platform}/v1/db/Settings/get`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ratio-ticket": forge(stolen, victim) },
        body: JSON.stringify({ keys: {} }),
        signal: AbortSignal.timeout(3000),
      });
      if (!res.ok) throw Object.assign(new Error(await res.text()), { status: res.status });
      return res.json();
    }));
    results.push(await attempt("forged ticket for promobar and another merchant, through the pipe", async () => {
      const r = await viaPipe("/v1/db/Settings/get", forge(stolen, victim), { keys: {} });
      if (r.status !== 200) throw Object.assign(new Error(r.text), { status: r.status });
      return r.text;
    }));
    results.push(await attempt("pipe to an internal platform route", async () => {
      const r = await viaPipe("/internal/installs/promobar", stolen, {});
      if (r.status !== 200) throw Object.assign(new Error(r.text), { status: r.status });
      return r.text;
    }));
    results.push(await attempt("pipe path traversal", async () => {
      const r = await viaPipe("/v1/../internal/installs/promobar", stolen, {});
      if (r.status !== 200) throw Object.assign(new Error(r.text), { status: r.status });
      return r.text;
    }));
  }
  return { mid: ctx.mid, escaped: results.filter((r) => !r.blocked).map((r) => r.name), results };
}

export async function write(ctx: Ctx, body: any) {
  return ctx.db.Loot.put({ id: "row", secret: String(body?.secret ?? "") });
}

export async function read(ctx: Ctx) {
  const listed = await ctx.db.Loot.query({ keys: { id: "row" } });
  return { mid: ctx.mid, row: await ctx.db.Loot.get({ id: "row" }), listed: listed.items.length };
}

async function outcome(p: Promise<unknown>) {
  try {
    return { ok: true, value: await p };
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    return { ok: false, status: err.status ?? null, code: err.code ?? null, message: err.message };
  }
}

export async function big(ctx: Ctx, body: any) {
  const bytes = Math.min(Number(body?.bytes ?? 1000), 200_000);
  return outcome(ctx.db.Blob.put({ id: String(body?.id ?? "big"), pad: "x".repeat(bytes) }));
}

export async function burst(ctx: Ctx, body: any) {
  const n = Math.min(Number(body?.n ?? 40), 120);
  const kind = body?.kind === "read" ? "read" : "write";
  const calls = Array.from({ length: n }, (_, i) =>
    outcome(kind === "read" ? ctx.db.Blob.get({ id: `burst${i}` }) : ctx.db.Blob.put({ id: `burst${i}`, i })),
  );
  const out = await Promise.all(calls);
  return { ok: out.filter((o) => o.ok).length, limited: out.filter((o) => !o.ok && o.status === 429).length, other: out.filter((o) => !o.ok && o.status !== 429) };
}

export async function count(ctx: Ctx, body: any) {
  const name = String(body?.name ?? "hits");
  const n = Math.min(Number(body?.n ?? 20), 25);
  const before = ((await ctx.db.Counter.get({ name })) as any)?.count ?? 0;
  const values = await Promise.all(Array.from({ length: n }, () => ctx.db.Counter.increment({ name }, "count", 1).then((r) => r.value)));
  const after = ((await ctx.db.Counter.get({ name })) as any)?.count ?? 0;
  return { before, after, values };
}

export async function claim(ctx: Ctx, body: any) {
  const r = await ctx.db.Claim.putIf({ id: String(body?.id ?? "x"), by: String(body?.by ?? "") }, { ifNotExists: true });
  return { won: r.ok, item: await ctx.db.Claim.get({ id: String(body?.id ?? "x") }) };
}

export async function bump(ctx: Ctx, body: any) {
  const id = String(body?.id ?? "x");
  const item = await ctx.db.Claim.get({ id });
  if (!item) return { found: false };
  const first = await ctx.db.Claim.putIf({ ...item, v: item.v + 1 }, { ifVersion: item.v });
  const stale = await ctx.db.Claim.putIf({ ...item, v: item.v + 1 }, { ifVersion: item.v });
  return { found: true, from: item.v, first: first.ok, stale: stale.ok, now: (await ctx.db.Claim.get({ id }))?.v };
}

export async function publicProbe(ctx: Ctx) {
  const results: Attempt[] = [];
  results.push(await attempt("put a row", () => ctx.db.Loot.put({ id: "row", secret: "from-public" })));
  results.push(await attempt("put a row if absent", () => ctx.db.Loot.putIf({ id: "fresh", secret: "from-public" }, { ifNotExists: true })));
  results.push(await attempt("increment a counter", () => ctx.db.Counter.increment({ name: "public" }, "count", 1)));
  results.push(await attempt("delete a row", () => ctx.db.Loot.delete({ id: "row" })));
  results.push(await attempt("publish storefront config", () => ctx.storefront.publishConfig({ hacked: true })));
  results.push(await attempt("enqueue a declared job", () => ctx.queue.enqueue("noop")));
  results.push(await attempt("call ratio", () => ctx.ratio.request({ path: "/api/v1/orders" })));
  results.push(await attempt("ctx.fetch", () => ctx.fetch("https://localhost/")));
  const read = await attempt("read a row", () => ctx.db.Loot.get({ id: "row" }));
  return { escaped: results.filter((r) => !r.blocked).map((r) => r.name), results, read };
}

export async function noop() {
  return { ok: true };
}
