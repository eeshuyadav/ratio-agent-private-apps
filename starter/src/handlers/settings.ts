import { type Ctx, HttpError, type Json } from "../../platform/index.ts";
import { data } from "../data.ts";
import { DEFAULT_SETTINGS, type Settings, toStorefrontConfig, validateSettings } from "../settings.ts";

export async function getSettings(ctx: Ctx): Promise<Settings> {
  return (await data(ctx).Settings.get()) ?? DEFAULT_SETTINGS;
}

export async function saveSettings(ctx: Ctx, body: unknown) {
  const result = validateSettings(body);
  if (!result.ok) throw new HttpError(400, Object.values(result.errors).join("; "));
  const settings = await data(ctx).Settings.put(result.value);
  await publishStorefrontConfig(ctx, settings);
  ctx.log.info("settings saved", { enabled: settings.enabled });
  return { ok: true, settings };
}

export async function publishStorefrontConfig(ctx: Ctx, settings: Settings) {
  await ctx.storefront.publishConfig(toStorefrontConfig(settings) as unknown as Json);
}
