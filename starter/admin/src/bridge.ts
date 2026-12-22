export const BRIDGE_TYPE = "APP_BRIDGE";
export const BRIDGE_VERSION = "1.0";

export const ACTIONS = {
  ping: "APP::PING",
  ready: "APP::READY",
  init: "APP::INIT",
  initAck: "APP::INIT::ACK",
  contextUpdate: "CONTEXT::UPDATE",
  tokenRequest: "SESSION_TOKEN::REQUEST",
  tokenResponse: "SESSION_TOKEN::RESPONSE",
  tokenError: "SESSION_TOKEN::ERROR",
} as const;

export type TokenErrorReason = "signed_out" | "no_access" | "not_installed" | "unavailable" | "timeout";
const REASONS: readonly string[] = ["signed_out", "no_access", "not_installed", "unavailable"];

export interface BridgeEnvelope {
  type: typeof BRIDGE_TYPE;
  version: string;
  source: "host" | "client";
  action: string;
  requestId: string;
  payload?: unknown;
}

export interface BridgeMessage {
  origin: string;
  source: unknown;
  data: unknown;
}

export interface BridgeWindow {
  addEventListener(type: "message", listener: (ev: BridgeMessage) => void): void;
  removeEventListener(type: "message", listener: (ev: BridgeMessage) => void): void;
}

export interface BridgePeer {
  postMessage(message: unknown, targetOrigin: string): void;
}

export interface HostContext {
  merchantId: string;
  merchantName: string;
  storeId: string;
  platform: string;
}

export type BridgeState =
  | { status: "waiting"; context: HostContext | null }
  | { status: "ready"; context: HostContext | null }
  | { status: "error"; reason: TokenErrorReason; context: HostContext | null };

export class BridgeError extends Error {
  readonly reason: TokenErrorReason;
  constructor(reason: TokenErrorReason) {
    super(`session token refused: ${reason}`);
    this.name = "BridgeError";
    this.reason = reason;
  }
}

export interface BridgeOptions {
  self: BridgeWindow;
  parent: BridgePeer;
  origins: readonly string[];
  referrer?: string;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (handle: unknown) => void;
  newId?: () => string;
  requestTimeoutMs?: number;
  refreshLeadMs?: number;
}

export interface BridgeClient {
  start(): void;
  stop(): void;
  getToken(): string | null;
  ensureToken(): Promise<string>;
  refresh(): Promise<string>;
  context(): HostContext | null;
  hostOrigin(): string | null;
  onChange(listener: (state: BridgeState) => void): () => void;
}

export function parseOrigins(raw: string | undefined): string[] {
  const out: string[] = [];
  for (const part of (raw ?? "").split(",")) {
    const value = part.trim();
    if (!value) continue;
    try {
      const url = new URL(value);
      if (url.protocol !== "https:" && !(url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname))) continue;
      if (url.origin === value.replace(/\/$/, "")) out.push(url.origin);
    } catch {}
  }
  return [...new Set(out)];
}

export function readMerchantId(search: string): string | null {
  const value = new URLSearchParams(search).get("merchant-id");
  return value && /^[A-Za-z0-9_-]{1,64}$/.test(value) ? value : null;
}

function isEnvelope(data: unknown): data is BridgeEnvelope {
  if (!data || typeof data !== "object") return false;
  const d = data as Record<string, unknown>;
  return d.type === BRIDGE_TYPE && d.source === "host" && typeof d.action === "string";
}

function str(v: unknown): string {
  return typeof v === "string" ? v : "";
}

function contextOf(payload: unknown): HostContext | null {
  if (!payload || typeof payload !== "object") return null;
  const p = payload as Record<string, unknown>;
  const merchantId = str(p.merchantId) || str(p.storeId);
  if (!merchantId) return null;
  return { merchantId, merchantName: str(p.merchantName), storeId: str(p.storeId) || merchantId, platform: str(p.platform) };
}

function expiryMs(payload: Record<string, unknown>, now: number): number | null {
  const at = payload.expiresAt;
  if (typeof at === "number" && Number.isFinite(at) && at > 0) return at < 1e12 ? at * 1000 : at;
  const inSec = payload.expiresIn;
  if (typeof inSec === "number" && Number.isFinite(inSec) && inSec > 0) return now + inSec * 1000;
  return null;
}

let counter = 0;
function defaultId(): string {
  counter += 1;
  return `req-${Date.now().toString(36)}-${counter}`;
}

interface Pending {
  requestId: string;
  promise: Promise<string>;
  resolve: (token: string) => void;
  reject: (error: BridgeError) => void;
  timer: unknown;
}

export function createBridgeClient(opts: BridgeOptions): BridgeClient {
  const now = opts.now ?? (() => Date.now());
  const setTimer = opts.setTimer ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
  const clearTimer = opts.clearTimer ?? ((h: unknown) => clearTimeout(h as ReturnType<typeof setTimeout>));
  const newId = opts.newId ?? defaultId;
  const timeoutMs = opts.requestTimeoutMs ?? 10_000;
  const leadMs = opts.refreshLeadMs ?? 10_000;
  const origins = [...opts.origins];

  let host: string | null = null;
  let ctx: HostContext | null = null;
  let token: string | null = null;
  let expiresAt = 0;
  let refreshTimer: unknown = null;
  let pending: Pending | null = null;
  let initialised = false;
  let started = false;
  let state: BridgeState = { status: "waiting", context: null };
  const listeners = new Set<(s: BridgeState) => void>();

  if (opts.referrer) {
    try {
      const ref = new URL(opts.referrer).origin;
      if (origins.includes(ref)) host = ref;
    } catch {}
  }

  const emit = (next: BridgeState) => {
    state = next;
    for (const l of listeners) l(next);
  };

  const post = (action: string, requestId: string, payload?: unknown) => {
    const msg: BridgeEnvelope = { type: BRIDGE_TYPE, version: BRIDGE_VERSION, source: "client", action, requestId };
    if (payload !== undefined) msg.payload = payload;
    for (const target of host ? [host] : origins) opts.parent.postMessage(msg, target);
  };

  const scheduleRefresh = () => {
    if (refreshTimer !== null) clearTimer(refreshTimer);
    const delay = Math.max(1000, expiresAt - leadMs - now());
    refreshTimer = setTimer(() => {
      refreshTimer = null;
      refresh().catch(() => {});
    }, delay);
  };

  const settle = (requestId: string): Pending | null => {
    if (!pending) return null;
    if (requestId && requestId !== pending.requestId) return null;
    const p = pending;
    pending = null;
    clearTimer(p.timer);
    return p;
  };

  const fail = (reason: TokenErrorReason, p: Pending | null) => {
    token = null;
    expiresAt = 0;
    if (refreshTimer !== null) {
      clearTimer(refreshTimer);
      refreshTimer = null;
    }
    emit({ status: "error", reason, context: ctx });
    p?.reject(new BridgeError(reason));
  };

  const onTokenResponse = (msg: BridgeEnvelope) => {
    const p = settle(str(msg.requestId));
    if (!p) return;
    const payload = (msg.payload ?? {}) as Record<string, unknown>;
    const value = str(payload.token);
    const exp = expiryMs(payload, now());
    if (!value || exp === null || exp <= now()) return fail("unavailable", p);
    token = value;
    expiresAt = exp;
    scheduleRefresh();
    emit({ status: "ready", context: ctx });
    p.resolve(value);
  };

  const onTokenError = (msg: BridgeEnvelope) => {
    const p = settle(str(msg.requestId));
    if (!p) return;
    const reason = str((msg.payload as Record<string, unknown> | undefined)?.reason);
    fail((REASONS.includes(reason) ? reason : "unavailable") as TokenErrorReason, p);
  };

  const onMessage = (ev: BridgeMessage) => {
    if (ev.source !== opts.parent) return;
    if (!origins.includes(ev.origin)) return;
    if (host && ev.origin !== host) return;
    if (!isEnvelope(ev.data)) return;
    host = ev.origin;
    const msg = ev.data;
    switch (msg.action) {
      case ACTIONS.ping:
        if (!initialised) post(ACTIONS.ready, newId());
        return;
      case ACTIONS.init:
        ctx = contextOf(msg.payload) ?? ctx;
        initialised = true;
        post(ACTIONS.initAck, str(msg.requestId) || newId());
        if (state.status !== "error") emit({ ...state, context: ctx } as BridgeState);
        if (!token && !pending) refresh().catch(() => {});
        return;
      case ACTIONS.contextUpdate:
        ctx = contextOf(msg.payload) ?? ctx;
        emit({ ...state, context: ctx } as BridgeState);
        return;
      case ACTIONS.tokenResponse:
        return onTokenResponse(msg);
      case ACTIONS.tokenError:
        return onTokenError(msg);
    }
  };

  function refresh(): Promise<string> {
    if (pending) return pending.promise;
    const requestId = newId();
    let resolve!: (t: string) => void;
    let reject!: (e: BridgeError) => void;
    const promise = new Promise<string>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const timer = setTimer(() => {
      if (pending?.requestId === requestId) {
        const p = pending;
        pending = null;
        fail("timeout", p);
      }
    }, timeoutMs);
    pending = { requestId, promise, resolve, reject, timer };
    post(ACTIONS.tokenRequest, requestId);
    return promise;
  }

  return {
    start() {
      if (started) return;
      started = true;
      opts.self.addEventListener("message", onMessage);
      post(ACTIONS.ready, newId());
    },
    stop() {
      if (!started) return;
      started = false;
      opts.self.removeEventListener("message", onMessage);
      if (refreshTimer !== null) clearTimer(refreshTimer);
      refreshTimer = null;
      if (pending) {
        clearTimer(pending.timer);
        pending = null;
      }
    },
    getToken() {
      return token && now() < expiresAt - 1000 ? token : null;
    },
    ensureToken() {
      const t = token && now() < expiresAt - 1000 ? token : null;
      return t ? Promise.resolve(t) : refresh();
    },
    refresh,
    context: () => ctx,
    hostOrigin: () => host,
    onChange(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
