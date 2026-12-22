import type { Ctx } from "../../platform/index.ts";
import { data } from "../data.ts";
import { DEFAULT_SETTINGS } from "../settings.ts";
import { publishStorefrontConfig } from "./settings.ts";

export async function onInstall(ctx: Ctx) {
  const existing = await data(ctx).Settings.get();
  const settings = existing ?? (await data(ctx).Settings.put(DEFAULT_SETTINGS));
  await publishStorefrontConfig(ctx, settings);
  ctx.log.info("installed", { kept: existing !== null });
  return { ok: true, kept: existing !== null };
}
