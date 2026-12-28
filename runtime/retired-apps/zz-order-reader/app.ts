import type { Ctx } from "./platform/index.ts";

type J = Record<string, unknown>;
const obj = (v: unknown): J => (v && typeof v === "object" && !Array.isArray(v) ? (v as J) : {});
const pick = (o: J, keys: string[]) => Object.fromEntries(keys.filter((k) => o[k] !== undefined && typeof o[k] !== "object").map((k) => [k, o[k]]));
const listOf = (b: unknown): J[] => {
  const d = obj(b).data ?? b;
  const l = Array.isArray(d) ? d : (obj(d).orders ?? obj(d).products ?? obj(d).items ?? obj(d).data);
  return Array.isArray(l) ? (l as J[]) : [];
};
const ORDER = ["id", "name", "orderNumber", "status", "financialStatus", "fulfillmentStatus", "paymentStatus", "totalPrice", "currency", "createdAt"];
const PRODUCT = ["id", "title", "status", "handle", "createdAt"];

export async function onInstall(ctx: Ctx) {
  await ctx.db.Settings.put({ installedAt: new Date().toISOString() });
  return { ok: true };
}

export async function readStore(ctx: Ctx, body: unknown) {
  const orderId = typeof obj(body).orderId === "string" ? (obj(body).orderId as string) : null;
  const one = orderId ? await ctx.ratio.request({ path: `/api/v1/orders/${orderId}` }) : null;
  const list = await ctx.ratio.request({ path: "/api/v1/orders", query: { limit: 3 } });
  const products = await ctx.ratio.request({ path: "/api/v1/v1/products", query: { limit: 2, platform: "openstore" } });
  const oneBody = one ? obj(obj(one.body).data ?? one.body) : {};
  return {
    order: one ? { status: one.status, fields: pick(obj(oneBody.order ?? oneBody), ORDER), lineItems: Array.isArray(obj(oneBody.order ?? oneBody).lineItems) ? (obj(oneBody.order ?? oneBody).lineItems as unknown[]).length : undefined, error: one.status >= 400 ? obj(one.body).message : undefined } : null,
    orders: { status: list.status, count: listOf(list.body).length, items: listOf(list.body).map((o) => pick(o, ORDER)), error: list.status >= 400 ? obj(list.body).message : undefined },
    products: { status: products.status, count: listOf(products.body).length, items: listOf(products.body).map((p) => pick(p, PRODUCT)), error: products.status >= 400 ? obj(products.body).message : undefined },
  };
}
