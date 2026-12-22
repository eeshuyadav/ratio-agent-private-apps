import { HttpError } from "@ratio/app";

export interface Settings {
  [key: string]: number | string | boolean;
  v: number;
  active: boolean;
  message: string;
  minDaysAway: number;
}

export const DEFAULTS: Settings = { v: 1, active: false, message: "Welcome back", minDaysAway: 60 };

export function clean(body: unknown): Settings {
  if (!body || typeof body !== "object") throw new HttpError(400, "Settings must be an object");
  const b = body as Record<string, unknown>;
  const message = String(b.message ?? "").trim();
  const minDaysAway = Number(b.minDaysAway);
  if (!message || message.length > 120) throw new HttpError(400, "Note text must be 1 to 120 characters");
  if (!Number.isInteger(minDaysAway) || minDaysAway < 7 || minDaysAway > 365) throw new HttpError(400, "Days must be 7 to 365");
  return { v: 1, active: b.active === true, message, minDaysAway };
}
