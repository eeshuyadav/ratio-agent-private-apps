import type { Ctx } from "./platform/index.ts";
import * as examples from "./src/handlers/examples.ts";
import * as install from "./src/handlers/install.ts";
import * as settings from "./src/handlers/settings.ts";

export async function getSettings(ctx: Ctx) {
  return settings.getSettings(ctx);
}

export async function saveSettings(ctx: Ctx, body: unknown) {
  return settings.saveSettings(ctx, body);
}

export async function onInstall(ctx: Ctx) {
  return install.onInstall(ctx);
}

export async function getStats(ctx: Ctx) {
  return examples.getStats(ctx);
}

export async function startExampleJob(ctx: Ctx) {
  return examples.startExampleJob(ctx);
}

export async function exampleOrderWebhook(ctx: Ctx, body: unknown) {
  return examples.exampleOrderWebhook(ctx, body);
}

export async function exampleJob(ctx: Ctx, body: unknown) {
  return examples.exampleJob(ctx, body);
}

export async function exampleDailyCron(ctx: Ctx) {
  return examples.exampleDailyCron(ctx);
}
