import type { Ctx } from "../../platform/index.ts";
import { data } from "../data.ts";

const EVENT_ID = /^[A-Za-z0-9_.:-]{1,50}$/;

function orderId(body: unknown): string | null {
  const order = (body ?? {}) as { id?: unknown; data?: { id?: unknown } };
  const id = String(order.id ?? order.data?.id ?? "");
  return EVENT_ID.test(id) ? id : null;
}

export async function getStats(ctx: Ctx) {
  return data(ctx).Stats.get();
}

export async function exampleOrderWebhook(ctx: Ctx, body: unknown) {
  const id = orderId(body);
  if (!id) {
    ctx.log.warn("order webhook without a usable id");
    return { skipped: true };
  }
  if (!(await data(ctx).SeenEvent.firstTime(`order:${id}`))) return { duplicate: true };
  const orders = await data(ctx).Stats.countOrder(new Date().toISOString());
  return { counted: true, orders };
}

export async function startExampleJob(ctx: Ctx) {
  return ctx.queue.enqueue("example", { requestedAt: new Date().toISOString() });
}

export async function exampleJob(ctx: Ctx, body: unknown) {
  const at = new Date().toISOString();
  await data(ctx).Stats.markRun("lastJobAt", at);
  ctx.log.info("example job ran", { requestedAt: (body as { requestedAt?: string } | null)?.requestedAt ?? null });
  return { ok: true, at };
}

export async function exampleDailyCron(ctx: Ctx) {
  const at = new Date().toISOString();
  await data(ctx).Stats.markRun("lastCronAt", at);
  return { ok: true, at };
}
