import assert from "node:assert/strict";
import { test } from "node:test";
import { createCtx } from "../src/ctx.ts";
import { latestVersion, upgrade, validateData } from "../src/data.ts";

function recorder(reply: unknown = {}) {
  const calls: { path: string; body: any }[] = [];
  const ctx = createCtx({
    transport: async (path, _ticket, body) => {
      calls.push({ path, body });
      return { status: 200, text: JSON.stringify(reply) };
    },
    app: "demo",
    mid: "m1",
    requestId: "r1",
    ticket: "t",
  });
  return { ctx, calls };
}

test("ctx.db entity calls map to /v1/db/<Entity>/<op>", async () => {
  const { ctx, calls } = recorder({ ok: true });
  await ctx.db.Rule.get({ ruleId: "r1" });
  await ctx.db.Rule.put({ ruleId: "r1", v: 2 });
  await ctx.db.Rule.put({ ruleId: "r1" }, { ifVersion: 2 });
  await ctx.db.Rule.putIf({ ruleId: "r1" }, { ifNotExists: true });
  await ctx.db.Rule.query({ keys: { ruleId: "r1" }, skPrefix: "HIT#", limit: 10, desc: true });
  await ctx.db.Rule.delete({ ruleId: "r1" });
  await ctx.db.Rule.increment({ ruleId: "r1" }, "hits");
  await ctx.db.Settings.get();
  assert.deepEqual(calls, [
    { path: "/v1/db/Rule/get", body: { keys: { ruleId: "r1" } } },
    { path: "/v1/db/Rule/put", body: { item: { ruleId: "r1", v: 2 }, if: null } },
    { path: "/v1/db/Rule/put", body: { item: { ruleId: "r1" }, if: { ifVersion: 2 } } },
    { path: "/v1/db/Rule/put", body: { item: { ruleId: "r1" }, if: { ifNotExists: true } } },
    { path: "/v1/db/Rule/query", body: { keys: { ruleId: "r1" }, skPrefix: "HIT#", limit: 10, desc: true } },
    { path: "/v1/db/Rule/delete", body: { keys: { ruleId: "r1" } } },
    { path: "/v1/db/Rule/increment", body: { keys: { ruleId: "r1" }, field: "hits", by: 1 } },
    { path: "/v1/db/Settings/get", body: { keys: {} } },
  ]);
});

test("entity names are URL-encoded so they cannot change the path", async () => {
  const { ctx, calls } = recorder({ item: null });
  await ctx.db["../internal/x"].get({});
  assert.equal(calls[0].path, "/v1/db/..%2Finternal%2Fx/get");
});

test("platform errors surface with status and code", async () => {
  const ctx = createCtx({
    transport: async () => ({ status: 507, text: JSON.stringify({ error: "quota_exceeded", message: "full" }) }),
    app: "demo",
    mid: "m1",
    requestId: "r1",
    ticket: "t",
  });
  await assert.rejects(ctx.db.Rule.put({ ruleId: "r1" }), (e: any) => e.status === 507 && e.code === "quota_exceeded");
});

test("validateData mirrors the Rust manifest rules", () => {
  assert.deepEqual(validateData(undefined), []);
  assert.deepEqual(validateData({ entities: { Rule: { pk: "RULE#{ruleId}", sk: "META", gsi1pk: "RULES", gsi1sk: "{createdAt}", ttlDays: 30 } } }), []);
  assert.ok(validateData({ entities: { rule: { pk: "A", sk: "B" } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "A", sk: "B", gsi1pk: "X" } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "A B", sk: "B" } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "{a}{b}", sk: "B" } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "{v}", sk: "B" } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "A", sk: "B", ttlDays: 0 } } }).length);
  assert.ok(validateData({ entities: { Rule: { pk: "A", sk: "B", table: "pa-x" } } }).length);
  assert.ok(validateData({ tables: ["x"] }).length);
});

test("upgrade runs every step from the item's v to the latest", () => {
  const steps = [(i: any) => ({ ...i, v: 2, pages: i.pages ?? ["product"] }), (i: any) => ({ ...i, v: 3, label: String(i.label ?? "") })];
  assert.equal(latestVersion(steps), 3);
  assert.deepEqual(upgrade({ v: 1, id: "a" }, steps), { v: 3, id: "a", pages: ["product"], label: "" });
  assert.deepEqual(upgrade({ v: 2, id: "a", pages: [] }, steps), { v: 3, id: "a", pages: [], label: "" });
  assert.deepEqual(upgrade({ v: 3, id: "a" }, steps), { v: 3, id: "a" });
  assert.throws(() => upgrade({ v: 1 }, [(i: any) => i]));
});
