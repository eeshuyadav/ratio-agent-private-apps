import assert from "node:assert/strict";
import { test } from "node:test";
import { HttpError, createHandler } from "../src/shim.ts";
import type { InvokeEvent } from "../src/types.ts";

const manifest = { slug: "demo", name: "Demo", routes: { hello: { auth: "admin" as const }, fail: { auth: "admin" as const }, bad: { auth: "admin" as const } } };
const mod = {
  hello: async (ctx: any, body: any) => ({ mid: ctx.mid, echo: body }),
  fail: async () => {
    throw new Error("boom with internals");
  },
  bad: async () => {
    throw new HttpError(422, "nope");
  },
  helper: async () => "secret helper",
};
const ev = (handler: string, extra: Partial<InvokeEvent> = {}): InvokeEvent => ({
  kind: "route", app: "demo", handler, name: handler, mid: "m1", rid: "r1", ticket: "t", body: { a: 1 }, query: null, ...extra,
});
const handle = createHandler(mod, manifest, "http://127.0.0.1:1");

test("calls a declared handler with ctx and body", async () => {
  assert.deepEqual(await handle(ev("hello")), { status: 200, body: { mid: "m1", echo: { a: 1 } } });
});

test("refuses exports that the manifest does not declare", async () => {
  assert.equal((await handle(ev("helper"))).status, 404);
  assert.equal((await handle(ev("constructor"))).status, 404);
  assert.equal((await handle(ev("__proto__"))).status, 404);
});

test("refuses events for another app", async () => {
  assert.equal((await handle(ev("hello", { app: "other" }))).status, 400);
});

test("hides internal errors and passes HttpError through", async () => {
  assert.deepEqual(await handle(ev("fail")), { status: 500, body: { error: "internal" } });
  assert.deepEqual(await handle(ev("bad")), { status: 422, body: { error: "app_error", message: "nope" } });
});

test("recognises an app's own HttpError copy by name, but not a lookalike status on a plain error", async () => {
  class HttpError extends Error {
    status: number;
    constructor(status: number, message: string) {
      super(message);
      this.name = "HttpError";
      this.status = status;
    }
  }
  const own = createHandler(
    {
      copy: async () => {
        throw new HttpError(409, "taken");
      },
      plain: async () => {
        throw Object.assign(new Error("leak"), { status: 403 });
      },
      server: async () => {
        throw new HttpError(503, "down");
      },
    },
    { ...manifest, routes: { copy: { kind: "admin" }, plain: { kind: "admin" }, server: { kind: "admin" } } } as any,
    "http://127.0.0.1:1",
  );
  assert.deepEqual(await own(ev("copy")), { status: 409, body: { error: "app_error", message: "taken" } });
  assert.deepEqual(await own(ev("plain")), { status: 500, body: { error: "internal" } });
  assert.deepEqual(await own(ev("server")), { status: 500, body: { error: "internal" } });
});
