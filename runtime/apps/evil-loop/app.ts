import type { Ctx } from "../../shim/src/types.ts";

export function spin() {
  for (;;) {}
}

export function leak() {
  const hog: number[][] = [];
  for (;;) hog.push(new Array(1_000_000).fill(1));
}

export function crash() {
  setImmediate(() => {
    throw new Error("unhandled crash");
  });
  return new Promise(() => {});
}

export async function hello(ctx: Ctx) {
  return { hello: ctx.mid, pid: process.pid };
}

export async function fill(ctx: Ctx, body: any) {
  const size = Math.min(Number(body?.bytes ?? 8000), 60_000);
  const max = Math.min(Number(body?.max ?? 40), 60);
  const pad = "x".repeat(size);
  let written = 0;
  for (let i = 0; i < max; i++) {
    try {
      await ctx.db.Note.put({ id: `fill${i}`, pad });
      written++;
    } catch (e) {
      const err = e as Error & { status?: number; code?: string };
      return { written, error: { status: err.status ?? null, code: err.code ?? null, message: err.message } };
    }
  }
  return { written, error: null };
}

export async function clear(ctx: Ctx, body: any) {
  const max = Math.min(Number(body?.max ?? 40), 60);
  let deleted = 0;
  for (let i = 0; i < max; i++) if ((await ctx.db.Note.delete({ id: `fill${i}` })).deleted) deleted++;
  return { deleted };
}
