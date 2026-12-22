import assert from "node:assert/strict";
import { test } from "node:test";
import { data } from "../src/data.ts";
import { SHAPES, latestVersion, upgrade } from "../src/shapes.ts";
import { fakeCtx } from "./fake-ctx.ts";

test("items without v are read as v1", () => {
  assert.deepEqual(upgrade("Stats", { orders: 3 }), { orders: 3, v: 1 });
});

test("reads run every upgrade step and writes stamp the latest version", async () => {
  SHAPES.Settings.push((i) => ({ ...i, position: i.position ?? "top" }));
  try {
    assert.equal(latestVersion("Settings"), 2);
    const ctx = fakeCtx();
    await ctx.db.settings.put({ v: 1, enabled: true, message: "hi", backgroundColor: "#000000", textColor: "#ffffff" }, "MAIN");
    const read = (await data(ctx).Settings.get()) as unknown as Record<string, unknown>;
    assert.equal(read.v, 2);
    assert.equal(read.position, "top");
    assert.equal(ctx.rows.get("settings")?.get("MAIN")?.v, 1);
    await data(ctx).Settings.put(read as never);
    assert.equal(ctx.rows.get("settings")?.get("MAIN")?.v, 2);
  } finally {
    SHAPES.Settings.pop();
  }
});

test("stats are one item per counter or timestamp, folded on read", async () => {
  const ctx = fakeCtx();
  assert.equal(await data(ctx).Stats.countOrder("2026-01-01T00:00:00.000Z"), 1);
  assert.equal(await data(ctx).Stats.countOrder("2026-01-02T00:00:00.000Z"), 2);
  await data(ctx).Stats.markRun("lastCronAt", "2026-01-03T00:00:00.000Z");
  assert.deepEqual(await data(ctx).Stats.get(), { orders: 2, lastOrderAt: "2026-01-02T00:00:00.000Z", lastJobAt: null, lastCronAt: "2026-01-03T00:00:00.000Z" });
  assert.deepEqual([...(ctx.rows.get("stats")?.keys() ?? [])].sort(), ["lastCronAt", "lastOrderAt", "orders"]);
});

test("SeenEvent.firstTime is true once per id", async () => {
  const ctx = fakeCtx();
  assert.equal(await data(ctx).SeenEvent.firstTime("order:1"), true);
  assert.equal(await data(ctx).SeenEvent.firstTime("order:1"), false);
  assert.equal(await data(ctx).SeenEvent.firstTime("order:2"), true);
});

test("the fake ctx refuses tables the manifest does not declare", () => {
  assert.throws(() => fakeCtx().db.nope, /not declared/);
});
