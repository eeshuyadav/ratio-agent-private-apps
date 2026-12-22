import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import * as app from "../app.ts";
import { HttpError } from "../platform/index.ts";
import { DEFAULT_SETTINGS } from "../src/settings.ts";
import { fakeCtx, rowKey } from "./fake-ctx.ts";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
const good = { enabled: true, message: "Diwali sale", backgroundColor: "#ff9900", textColor: "#000000" };

test("every handler in manifest.json is a function exported from app.ts", () => {
  const names = [
    ...Object.keys(manifest.routes ?? {}),
    ...Object.values(manifest.webhooks ?? {}),
    ...Object.values(manifest.jobs ?? {}),
    ...Object.values(manifest.cron ?? {}).map((c: any) => c.handler),
    manifest.onInstall,
  ].filter(Boolean) as string[];
  for (const name of names) assert.equal(typeof (app as Record<string, unknown>)[name], "function", name);
});

test("getSettings returns defaults before anything is saved", async () => {
  assert.deepEqual(await app.getSettings(fakeCtx()), DEFAULT_SETTINGS);
});

test("saveSettings stores the settings and publishes the storefront config", async () => {
  const ctx = fakeCtx();
  const out = await app.saveSettings(ctx, good);
  assert.equal(out.ok, true);
  assert.deepEqual(await app.getSettings(ctx), { ...good, v: 1 });
  assert.deepEqual(ctx.published, [{ ...good, v: 1 }]);
});

test("saveSettings rejects bad input with a 400 and changes nothing", async () => {
  const ctx = fakeCtx();
  await assert.rejects(app.saveSettings(ctx, { ...good, backgroundColor: "red" }), (e) => e instanceof HttpError && e.status === 400 && /colour/.test(e.message));
  assert.deepEqual(ctx.published, []);
  assert.deepEqual(await app.getSettings(ctx), DEFAULT_SETTINGS);
});

test("onInstall writes defaults and publishes them; a reinstall keeps saved settings", async () => {
  const ctx = fakeCtx();
  assert.deepEqual(await app.onInstall(ctx), { ok: true, kept: false });
  assert.deepEqual(ctx.rows.get("Settings")?.get(rowKey("SETTINGS", "MAIN")), DEFAULT_SETTINGS);
  assert.equal((ctx.published[0] as { enabled: boolean }).enabled, false);
  await app.saveSettings(ctx, good);
  assert.deepEqual(await app.onInstall(ctx), { ok: true, kept: true });
  assert.equal((await app.getSettings(ctx)).message, "Diwali sale");
  assert.equal((ctx.published.at(-1) as { message: string }).message, "Diwali sale");
});

test("example webhook counts each order once and skips orders without an id", async () => {
  const ctx = fakeCtx();
  assert.deepEqual(await app.exampleOrderWebhook(ctx, { event_type: "orders/create", merchant_id: "testmid", id: 1001 }), { counted: true, orders: 1 });
  assert.deepEqual(await app.exampleOrderWebhook(ctx, { eventType: "orders/create", storeId: "testmid", data: { id: 1001 } }), { duplicate: true });
  assert.deepEqual(await app.exampleOrderWebhook(ctx, { eventType: "orders/create", storeId: "testmid", data: { id: "1002" } }), { counted: true, orders: 2 });
  assert.deepEqual(await app.exampleOrderWebhook(ctx, { id: "../../x" }), { skipped: true });
  assert.deepEqual(await app.exampleOrderWebhook(ctx, null), { skipped: true });
  assert.equal((await app.getStats(ctx)).orders, 2);
});

test("startExampleJob queues a declared job; the job and the cron record their runs", async () => {
  const ctx = fakeCtx();
  assert.deepEqual(await app.startExampleJob(ctx), { queued: true });
  assert.equal(ctx.enqueued[0].job, "example");
  assert.ok(manifest.jobs[ctx.enqueued[0].job]);
  assert.equal((await app.getStats(ctx)).lastJobAt, null);
  await app.exampleJob(ctx, ctx.enqueued[0].data);
  await app.exampleDailyCron(ctx);
  const stats = await app.getStats(ctx);
  assert.ok(stats.lastJobAt && stats.lastCronAt);
});
