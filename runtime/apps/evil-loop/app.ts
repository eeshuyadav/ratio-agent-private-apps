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
