import { HttpError } from "../../shim/src/shim.ts";
import type { Ctx } from "../../shim/src/types.ts";

interface Settings {
  [key: string]: string | boolean;
  text: string;
  code: string;
  color: string;
  active: boolean;
}

const DEFAULTS: Settings = { text: "Free shipping on orders above 999", code: "", color: "#111827", active: false };

function clean(body: any): Settings {
  if (!body || typeof body !== "object") throw new HttpError(400, "settings must be an object");
  const text = String(body.text ?? "").trim();
  const code = String(body.code ?? "").trim().toUpperCase();
  const color = String(body.color ?? DEFAULTS.color);
  if (!text || text.length > 120) throw new HttpError(400, "text must be 1 to 120 characters");
  if (code && !/^[A-Z0-9_-]{2,30}$/.test(code)) throw new HttpError(400, "code must be 2 to 30 letters or digits");
  if (!/^#[0-9a-fA-F]{6}$/.test(color)) throw new HttpError(400, "color must look like #1a2b3c");
  return { text, code, color, active: body.active === true };
}

export async function saveSettings(ctx: Ctx, body: unknown) {
  const settings = clean(body);
  await ctx.db.promo_settings.put(settings, "main");
  await ctx.storefront.publishConfig(settings);
  ctx.log.info("settings saved", { active: settings.active });
  return { ok: true, settings };
}

export async function getSettings(ctx: Ctx) {
  return (await ctx.db.promo_settings.get("main")) ?? DEFAULTS;
}

export async function config(ctx: Ctx) {
  const s = (await ctx.db.promo_settings.get("main")) ?? DEFAULTS;
  return s.active ? s : { active: false };
}

export async function stats(ctx: Ctx) {
  return (await ctx.db.promo_stats.get("orders")) ?? { withCode: 0, total: 0 };
}

export async function onOrderCreated(ctx: Ctx, order: any) {
  const settings = (await ctx.db.promo_settings.get("main")) ?? DEFAULTS;
  const codes: string[] = (order?.discount_codes ?? order?.data?.discount_codes ?? []).map((d: any) => String(d?.code ?? d).toUpperCase());
  const current = ((await ctx.db.promo_stats.get("orders")) as { withCode: number; total: number } | null) ?? { withCode: 0, total: 0 };
  const used = Boolean(settings.code) && codes.includes(String(settings.code));
  await ctx.db.promo_stats.put({ withCode: current.withCode + (used ? 1 : 0), total: current.total + 1 }, "orders");
  return { counted: true, used };
}

export async function onInstall(ctx: Ctx) {
  await ctx.db.promo_settings.put(DEFAULTS, "main");
  await ctx.storefront.publishConfig({ active: false });
  return { ok: true };
}

export async function requestReport(ctx: Ctx) {
  return ctx.queue.enqueue("report", { by: "admin" });
}

export async function onReport(ctx: Ctx, data: any) {
  const s = await stats(ctx);
  ctx.log.info("report", { requestedBy: data?.by ?? null, ...s });
  return s;
}

export async function onDaily(ctx: Ctx) {
  ctx.log.info("daily run");
  return { ok: true };
}
