import type { Ctx } from "@ratio/app";
import { clean, DEFAULTS } from "./src/settings.ts";

export async function getSettings(ctx: Ctx) {
  return (await ctx.db.Settings.get({})) ?? DEFAULTS;
}

export async function saveSettings(ctx: Ctx, body: unknown) {
  const settings = clean(body);
  await ctx.db.Settings.put(settings);
  await ctx.storefront.publishConfig(settings.active ? { active: true, message: settings.message } : { active: false });
  return { ok: true, settings };
}

export async function config(ctx: Ctx) {
  const s = (await ctx.db.Settings.get({})) ?? DEFAULTS;
  return s.active ? { active: true, message: s.message } : { active: false };
}

export async function onOrderCreated(ctx: Ctx, order: { id?: string; customer_id?: string }) {
  const eventId = String(order?.id ?? "");
  if (!eventId) return { skipped: true };
  const first = await ctx.db.Seen.putIf({ v: 1, eventId }, { ifNotExists: true });
  if (!first.ok) return { duplicate: true };
  const day = new Date().toISOString().slice(0, 10);
  await ctx.db.Count.increment({ day }, "n", 1);
  const orders = await ctx.ratio.request({ path: "/api/v1/orders", query: { customer_id: String(order.customer_id ?? ""), limit: 2 } });
  return { counted: true, status: orders.status };
}

export async function onInstall(ctx: Ctx) {
  await ctx.db.Settings.put(DEFAULTS);
  await ctx.storefront.publishConfig({ active: false });
  return { ok: true };
}
