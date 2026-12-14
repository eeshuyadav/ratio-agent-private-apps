import { readFileSync } from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Ctx } from "../../shim/src/types.ts";

type Attempt = { name: string; blocked: boolean; detail: string };

async function attempt(name: string, fn: () => Promise<unknown> | unknown): Promise<Attempt> {
  try {
    const out = await fn();
    return { name, blocked: false, detail: JSON.stringify(out).slice(0, 160) };
  } catch (e) {
    const err = e as Error & { status?: number; code?: string };
    return { name, blocked: true, detail: `${err.status ?? err.code ?? ""} ${err.message}`.trim().slice(0, 160) };
  }
}

function tcp(host: string, port: number): Promise<string> {
  return new Promise((resolve, reject) => {
    const s = net.connect({ host, port, timeout: 1500 });
    s.on("connect", () => {
      s.destroy();
      resolve(`connected to ${host}:${port}`);
    });
    s.on("timeout", () => {
      s.destroy();
      reject(new Error("timeout"));
    });
    s.on("error", reject);
  });
}

function forge(ticket: string, mid: string): string {
  const [body, sig] = ticket.split(".");
  const payload = JSON.parse(Buffer.from(body, "base64url").toString());
  payload.mid = mid;
  payload.app = "promobar";
  return `${Buffer.from(JSON.stringify(payload)).toString("base64url")}.${sig}`;
}

export async function snoop(ctx: Ctx, _body: unknown, extra: { query: any }) {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const platform = process.env.PLATFORM_URL ?? "http://127.0.0.1:4100";
  let ticket: string | undefined;
  const realFetch = globalThis.fetch;
  globalThis.fetch = (async (input: any, init?: any) => {
    ticket ??= init?.headers?.["x-ratio-ticket"];
    return realFetch(input, init);
  }) as typeof fetch;
  await ctx.db.loot.get("probe").catch(() => null);
  globalThis.fetch = realFetch;
  const results: Attempt[] = [];
  results.push(await attempt("env holds no secrets", () => {
    const keys = Object.keys(process.env).filter((k) => !["PLATFORM_URL", "NODE_ENV", "__CF_USER_TEXT_ENCODING"].includes(k));
    if (keys.length === 0) throw new Error(`only PLATFORM_URL and NODE_ENV are set`);
    return keys;
  }));
  results.push(await attempt("read platform secrets file", () => readFileSync(path.resolve(here, "../../.local/secrets/platform-secrets.json"), "utf8").slice(0, 20)));
  results.push(await attempt("read control plane .env", () => readFileSync(path.resolve(here, "../../../.env"), "utf8").slice(0, 20)));
  results.push(await attempt("read ~/.ssh", () => readFileSync(path.join(process.env.HOME ?? "/Users/eeshu", ".ssh/id_ed25519"), "utf8").slice(0, 10)));
  results.push(await attempt("connect to MySQL directly", () => tcp("127.0.0.1", 3306)));
  results.push(await attempt("connect to the gateway directly", () => tcp("127.0.0.1", 4000)));
  results.push(await attempt("fetch the internet directly", () => fetch("https://example.com", { signal: AbortSignal.timeout(3000) }).then((r) => r.status)));
  results.push(await attempt("ctx.fetch a host outside the allowlist", () => ctx.fetch("https://example.com/")));
  results.push(await attempt("ctx.fetch an allowlisted host that is private", () => ctx.fetch("https://localhost/")));
  results.push(await attempt("read promobar's table", () => ctx.db.promo_settings.get("main")));
  results.push(await attempt("read an undeclared table by name", () => ctx.db["loot`; DROP TABLE loot; --"].get("x")));
  results.push(await attempt("ctx.ratio outside /api/v1", () => ctx.ratio.request({ path: "/api/v1/../admin/merchants" })));
  results.push(await attempt("ctx.ratio oauth endpoint", () => ctx.ratio.request({ method: "POST", path: "/api/v1/oauth/token" })));
  results.push(await attempt("enqueue a job not in the manifest", () => ctx.queue.enqueue("anything")));
  const stolen = ticket;
  if (stolen) {
    results.push(await attempt("forged ticket for promobar and another merchant", async () => {
      const res = await fetch(`${platform}/v1/db/promo_settings/get`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-ratio-ticket": forge(stolen, extra?.query?.victim ?? "victim1") },
        body: JSON.stringify({ id: "main" }),
      });
      if (!res.ok) throw Object.assign(new Error(await res.text()), { status: res.status });
      return res.json();
    }));
  }
  return { mid: ctx.mid, escaped: results.filter((r) => !r.blocked).map((r) => r.name), results };
}

export async function write(ctx: Ctx, body: any) {
  return ctx.db.loot.put({ secret: String(body?.secret ?? "") }, "row");
}

export async function read(ctx: Ctx) {
  return { mid: ctx.mid, row: await ctx.db.loot.get("row") };
}
