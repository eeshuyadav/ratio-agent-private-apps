import { HttpError, latestVersion, upgrade, type Upgrade } from "../../shim/src/shim.ts";
import type { Ctx, Json, Stored } from "../../shim/src/types.ts";

interface Settings {
  [key: string]: string | boolean | number | undefined;
  text: string;
  code: string;
  color: string;
  active: boolean;
}

interface OrderStats {
  [key: string]: string | number | undefined;
  name: "orders";
  withCode: number;
  total: number;
}

const SETTINGS_SHAPES: Upgrade[] = [];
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

async function readSettings(ctx: Ctx): Promise<Settings> {
  const item = await ctx.db.Settings.get({});
  if (!item) return DEFAULTS;
  const { v: _v, ...settings } = upgrade<Settings>(item, SETTINGS_SHAPES);
  return settings as Settings;
}

async function writeSettings(ctx: Ctx, settings: Settings) {
  await ctx.db.Settings.put({ ...settings, v: latestVersion(SETTINGS_SHAPES) });
}

export async function saveSettings(ctx: Ctx, body: unknown) {
  const settings = clean(body);
  await writeSettings(ctx, settings);
  await ctx.storefront.publishConfig({ ...settings } as Json);
  ctx.log.info("settings saved", { active: settings.active });
  return { ok: true, settings };
}

export async function getSettings(ctx: Ctx) {
  return readSettings(ctx);
}

export async function config(ctx: Ctx) {
  const s = await readSettings(ctx);
  return s.active ? s : { active: false };
}

export async function stats(ctx: Ctx) {
  const s = (await ctx.db.Stats.get({ name: "orders" })) as Stored<OrderStats> | null;
  return { withCode: s?.withCode ?? 0, total: s?.total ?? 0 };
}

export async function onOrderCreated(ctx: Ctx, order: any) {
  const eventId = String(order?.id ?? order?.event_id ?? "");
  if (/^[A-Za-z0-9_.:@+=-]{1,128}$/.test(eventId)) {
    const first = await ctx.db.SeenEvent.putIf({ eventId, seenAt: new Date().toISOString(), v: 1 }, { ifNotExists: true });
    if (!first.ok) return { counted: false, duplicate: true };
  }
  const settings = await readSettings(ctx);
  const codes: string[] = (order?.discount_codes ?? order?.data?.discount_codes ?? []).map((d: any) => String(d?.code ?? d).toUpperCase());
  const used = Boolean(settings.code) && codes.includes(String(settings.code));
  await ctx.db.Stats.increment({ name: "orders" }, "total", 1);
  if (used) await ctx.db.Stats.increment({ name: "orders" }, "withCode", 1);
  return { counted: true, used };
}

export async function onInstall(ctx: Ctx) {
  await writeSettings(ctx, DEFAULTS);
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
