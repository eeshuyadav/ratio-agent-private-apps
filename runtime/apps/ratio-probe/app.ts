import type { Ctx, Json, RatioRequest } from "../../shim/src/types.ts";

type Outcome = { ok: true; status: number; body: Json } | { ok: false; error: { status?: number; code?: string; message: string } };

async function attempt(ctx: Ctx, req: RatioRequest): Promise<Outcome> {
  try {
    const res = await ctx.ratio.request(req);
    return { ok: true, status: res.status, body: res.body };
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    return { ok: false, error: { status: err.status, code: err.code, message: err.message } };
  }
}

export async function call(ctx: Ctx, body: RatioRequest) {
  return attempt(ctx, body);
}

export async function many(ctx: Ctx, body: { req: RatioRequest; n: number }) {
  const n = Math.min(Math.max(Number(body.n) || 1, 1), 10);
  return { results: await Promise.all(Array.from({ length: n }, () => attempt(ctx, body.req))) };
}

export async function guard(ctx: Ctx, body: { paths: string[]; method?: RatioRequest["method"] }) {
  const results = [];
  for (const path of body.paths) results.push({ path, ...(await attempt(ctx, { method: body.method ?? "GET", path })) });
  return { results };
}

export async function publicCall(ctx: Ctx) {
  return attempt(ctx, { path: "/api/v1/orders" });
}
