import assert from "node:assert/strict";
import { test } from "node:test";
import { envReads } from "../../scripts/env-check.ts";
import { createCtx, httpTransport } from "../src/ctx.ts";
import { createHandler } from "../src/shim.ts";

const FAKE = {
  AWS_ACCESS_KEY_ID: "AKIAFAKEFAKEFAKE0001",
  AWS_SECRET_ACCESS_KEY: "fake-secret-access-key-value-0001",
  AWS_SESSION_TOKEN: "fake-session-token-value-0001",
  RATIO_TEST_SECRET: "fake-other-secret-0001",
};

function collect(value: unknown, seen = new Set<unknown>(), out: string[] = []): string[] {
  if (value === null || value === undefined) return out;
  if (typeof value === "string") {
    out.push(value);
    return out;
  }
  if (typeof value !== "object" && typeof value !== "function") return out;
  if (seen.has(value)) return out;
  seen.add(value);
  if (typeof value === "function") {
    out.push(value.toString());
    return out;
  }
  for (const key of Reflect.ownKeys(value as object)) {
    out.push(String(key));
    const d = Object.getOwnPropertyDescriptor(value, key);
    if (d && "value" in d) collect(d.value, seen, out);
  }
  return out;
}

test("ctx carries no environment values or credentials", async () => {
  const saved = { ...process.env };
  Object.assign(process.env, FAKE);
  try {
    let seenCtx: any;
    const handle = createHandler({ grab: async (ctx: any) => ((seenCtx = ctx), "ok") }, { slug: "demo", name: "Demo", routes: { grab: { auth: "admin" } } }, "http://127.0.0.1:1");
    const reply = await handle({ kind: "route", app: "demo", handler: "grab", name: "grab", mid: "m1", rid: "r1", ticket: "tkt", body: null, query: null });
    assert.equal(reply.status, 200);
    assert.deepEqual(Object.keys(seenCtx).sort(), ["app", "db", "fetch", "log", "mid", "queue", "ratio", "requestId", "storefront"]);
    const strings = collect(seenCtx).join("\n");
    for (const [k, v] of Object.entries(FAKE)) {
      assert.ok(!strings.includes(v), `${k} value leaked into ctx`);
      assert.ok(!strings.includes(k), `${k} name appears in ctx`);
    }
    assert.ok(!/process\.env/.test(strings), "ctx functions do not read process.env");
    assert.ok(!strings.includes("tkt"), "ticket is not a readable ctx property");
  } finally {
    for (const k of Object.keys(FAKE)) if (!(k in saved)) delete process.env[k];
  }
});

test("ctx sends only the ticket header to the platform", async () => {
  const realFetch = globalThis.fetch;
  const calls: { url: string; headers: Record<string, string>; body: string }[] = [];
  Object.assign(process.env, FAKE);
  globalThis.fetch = (async (url: any, init: any) => {
    calls.push({ url: String(url), headers: init.headers, body: init.body });
    return new Response(JSON.stringify({ item: null }), { status: 200 });
  }) as typeof fetch;
  try {
    const ctx = createCtx({ transport: httpTransport("http://platform"), app: "demo", mid: "m1", requestId: "r1", ticket: "tkt" });
    await ctx.db.T.get({ id: "x" });
    await ctx.fetch("https://example.com", { headers: { a: "b" } });
    for (const c of calls) {
      assert.deepEqual(Object.keys(c.headers).sort(), ["content-type", "x-ratio-ticket"]);
      for (const v of Object.values(FAKE)) assert.ok(!c.body.includes(v) && !c.url.includes(v));
    }
  } finally {
    globalThis.fetch = realFetch;
    for (const k of Object.keys(FAKE)) delete process.env[k];
  }
});

test("bundle env check allows NODE_ENV only", () => {
  assert.deepEqual(envReads(`if (process.env.NODE_ENV === "production") {}`), []);
  assert.deepEqual(envReads(`const m = process.env["NODE_ENV"];`), []);
  assert.deepEqual(envReads(`const pid = process.pid;`), []);
  for (const bad of [
    "process.env.AWS_SECRET_ACCESS_KEY",
    "Object.keys(process.env)",
    "process.env.NODE_ENVX",
    "process?.env?.X",
    "process['env'].X",
    "process[k]",
    "const { env } = process;",
    "const { env: e } = globalThis.process;",
    "globalThis.process.env",
    "globalThis['process']",
  ]) {
    assert.ok(envReads(bad).length > 0, bad);
  }
});
