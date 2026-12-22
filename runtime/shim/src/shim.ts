import { PlatformError, type Transport, createCtx, httpTransport } from "./ctx.ts";
export { latestVersion, type Upgrade, upgrade, validateData } from "./data.ts";
import type { Handler, InvokeEvent, InvokeReply, Json, Manifest } from "./types.ts";

export class HttpError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export function clientStatus(err: unknown): number | null {
  if (!(err instanceof Error)) return null;
  const named = err instanceof HttpError || err.name === "HttpError" || err.constructor?.name === "HttpError";
  const status = (err as { status?: unknown }).status;
  if (!named || typeof status !== "number" || !Number.isInteger(status) || status < 400 || status > 499) return null;
  return status;
}

export function allowedHandlers(m: Manifest): Set<string> {
  return new Set([
    ...Object.keys(m.routes ?? {}),
    ...Object.values(m.webhooks ?? {}),
    ...Object.values(m.jobs ?? {}),
    ...Object.values(m.cron ?? {}).map((c) => c.handler),
    ...(m.onInstall ? [m.onInstall] : []),
  ]);
}

export function createHandler(mod: Record<string, unknown>, manifest: Manifest, platform: string | Transport) {
  const transport = typeof platform === "string" ? httpTransport(platform) : platform;
  const allowed = allowedHandlers(manifest);
  return async (event: InvokeEvent): Promise<InvokeReply> => {
    const started = Date.now();
    const base = { app: manifest.slug, mid: event.mid, rid: event.rid, handler: event.handler, kind: event.kind };
    if (event.app !== manifest.slug) return { status: 400, body: { error: "wrong_app" } };
    const fn = Object.hasOwn(mod, event.handler) ? mod[event.handler] : undefined;
    if (!allowed.has(event.handler) || typeof fn !== "function") {
      return { status: 404, body: { error: "unknown_handler", message: event.handler } };
    }
    const ctx = createCtx({ transport, app: manifest.slug, mid: event.mid, requestId: event.rid, ticket: event.ticket });
    try {
      const out = await (fn as Handler)(ctx, event.body, { name: event.name, query: event.query, kind: event.kind });
      console.log(JSON.stringify({ level: "info", msg: "handled", ...base, ms: Date.now() - started }));
      return { status: 200, body: (out ?? null) as Json };
    } catch (err) {
      const status = clientStatus(err);
      if (status) return { status, body: { error: "app_error", message: (err as Error).message } };
      const e = err as Error;
      console.log(JSON.stringify({ level: "error", msg: "handler failed", ...base, error: e?.message, stack: e?.stack?.split("\n").slice(0, 5) }));
      if (err instanceof PlatformError && err.status === 429) return { status: 429, body: { error: "rate_limited" } };
      return { status: 500, body: { error: "internal" } };
    }
  };
}
