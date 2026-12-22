import { DEFAULT_SETTINGS, type Settings, validateSettings } from "../../src/settings.ts";
import { EMPTY_STATS, type Stats } from "../../src/stats.ts";
import { ApiError } from "./errors.ts";

const KEY = `${import.meta.env.VITE_APP_SLUG}:mock`;

interface MockState {
  settings: Settings;
  stats: Stats;
}

function load(): MockState {
  try {
    const raw = window.localStorage.getItem(KEY);
    if (raw) return JSON.parse(raw) as MockState;
  } catch {}
  return { settings: DEFAULT_SETTINGS, stats: EMPTY_STATS };
}

function save(state: MockState) {
  window.localStorage.setItem(KEY, JSON.stringify(state));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export async function mockCall(route: string, body: unknown): Promise<unknown> {
  await sleep(250);
  const state = load();
  switch (route) {
    case "getSettings":
      return state.settings;
    case "saveSettings": {
      const result = validateSettings(body);
      if (!result.ok) throw new ApiError(400, Object.values(result.errors).join("; "));
      save({ ...state, settings: result.value });
      return { ok: true, settings: result.value };
    }
    case "getStats":
      return state.stats;
    case "startExampleJob":
      save({ ...state, stats: { ...state.stats, lastJobAt: new Date().toISOString() } });
      return { queued: true };
    default:
      throw new ApiError(404, `mock has no route ${route}`);
  }
}
