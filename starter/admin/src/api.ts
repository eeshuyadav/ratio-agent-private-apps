import type { Settings, SettingsInput } from "../../src/settings.ts";
import type { Stats } from "../../src/stats.ts";
import { ApiError } from "./errors.ts";
import { mockCall } from "./mock.ts";
import { currentToken, MOCK, refreshToken } from "./session.ts";

export { MOCK };

const SLUG = import.meta.env.VITE_APP_SLUG;
const GATEWAY = (import.meta.env.VITE_GATEWAY_URL ?? "/gateway").replace(/\/$/, "");
const NO_SESSION = "No dashboard session. Open this app from the GoKwik dashboard.";

async function send(route: string, body: unknown, token: string): Promise<Response> {
  try {
    return await fetch(`${GATEWAY}/${SLUG}/api/${route}`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
  } catch {
    throw new ApiError(0, "Could not reach the app. Check your connection and try again.");
  }
}

async function call<T>(route: string, body: unknown = {}): Promise<T> {
  if (MOCK) return (await mockCall(route, body)) as T;
  const token = await currentToken();
  if (!token) throw new ApiError(401, NO_SESSION);
  let res = await send(route, body, token);
  if (res.status === 401) {
    const fresh = await refreshToken();
    if (fresh) res = await send(route, body, fresh);
  }
  const text = await res.text();
  let json: unknown = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {}
  if (!res.ok) {
    const message = (json as { message?: string } | null)?.message;
    throw new ApiError(res.status, message ?? `Request failed with status ${res.status}`);
  }
  return json as T;
}

export const api = {
  getSettings: () => call<Settings>("getSettings"),
  saveSettings: (input: SettingsInput) => call<{ ok: boolean; settings: Settings }>("saveSettings", input),
  getStats: () => call<Stats>("getStats"),
  startExampleJob: () => call<{ queued: boolean }>("startExampleJob"),
};
