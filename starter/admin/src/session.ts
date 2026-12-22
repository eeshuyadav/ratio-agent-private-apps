import { type BridgeClient, type BridgeState, type BridgeWindow, createBridgeClient, parseOrigins, readMerchantId } from "./bridge.ts";

export const DEV = import.meta.env.DEV;
export const MOCK = DEV && import.meta.env.MODE === "mock";

export type SessionState =
  | { status: "mock" }
  | { status: "dev" }
  | { status: "waiting" }
  | { status: "ready" }
  | { status: "error"; reason: string };

const DEV_KEY = `${import.meta.env.VITE_APP_SLUG}:dev-session`;

export const merchantIdHint = readMerchantId(window.location.search);

let devToken: string | null = null;
let client: BridgeClient | null = null;

function readDevSession(): string | null {
  if (!DEV) return null;
  const url = new URL(window.location.href);
  const fromUrl = url.searchParams.get("session");
  if (fromUrl) {
    window.sessionStorage.setItem(DEV_KEY, fromUrl);
    url.searchParams.delete("session");
    window.history.replaceState({}, "", url.toString());
  }
  return fromUrl ?? window.sessionStorage.getItem(DEV_KEY);
}

function fromBridge(s: BridgeState): SessionState {
  return s.status === "error" ? { status: "error", reason: s.reason } : { status: s.status };
}

export function startSession(onChange: (state: SessionState) => void): () => void {
  if (MOCK) {
    onChange({ status: "mock" });
    return () => {};
  }
  devToken = readDevSession();
  if (devToken) {
    onChange({ status: "dev" });
    return () => {};
  }
  if (window.parent === window) {
    onChange({ status: "error", reason: "not_embedded" });
    return () => {};
  }
  const origins = parseOrigins(import.meta.env.VITE_DASHBOARD_ORIGINS);
  if (!origins.length) {
    onChange({ status: "error", reason: "no_dashboard_origin" });
    return () => {};
  }
  client = createBridgeClient({ self: window as unknown as BridgeWindow, parent: window.parent, origins, referrer: document.referrer });
  const off = client.onChange((s) => onChange(fromBridge(s)));
  onChange({ status: "waiting" });
  client.start();
  return () => {
    off();
    client?.stop();
    client = null;
  };
}

export async function currentToken(): Promise<string | null> {
  if (devToken) return devToken;
  if (!client) return null;
  try {
    return await client.ensureToken();
  } catch {
    return null;
  }
}

export async function refreshToken(): Promise<string | null> {
  if (devToken) return null;
  if (!client) return null;
  try {
    return await client.refresh();
  } catch {
    return null;
  }
}

export function hostMerchantId(): string | null {
  return client?.context()?.merchantId ?? merchantIdHint;
}
