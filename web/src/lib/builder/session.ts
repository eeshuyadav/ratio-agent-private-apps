import { createHmac, timingSafeEqual } from "node:crypto";
import { loadKeys } from "./keys.ts";

export interface Merchant {
  readonly storeId: string;
  readonly userId: string;
}

export const SESSION_COOKIE = "builder_session";
const MAX_AGE_S = 7 * 24 * 3600;
const SAFE = /^[A-Za-z0-9._:-]{1,128}$/;

export const isMerchantId = (v: unknown): v is string => typeof v === "string" && SAFE.test(v) && !v.includes("..");

const mac = (secret: Buffer, body: string): string => createHmac("sha256", secret).update(body).digest("base64url");

export function sessionValue(m: Merchant, secret: Buffer = loadKeys().sessionSecret, nowMs: number = Date.now()): string {
  const body = Buffer.from(JSON.stringify({ s: m.storeId, u: m.userId, e: Math.floor(nowMs / 1000) + MAX_AGE_S })).toString("base64url");
  return `${body}.${mac(secret, body)}`;
}

function readCookie(header: string | null, name: string): string | null {
  for (const part of (header ?? "").split(";")) {
    const [k, ...v] = part.trim().split("=");
    if (k === name) return v.join("=");
  }
  return null;
}

export function getMerchant(req: Request, secret: Buffer = loadKeys().sessionSecret, nowMs: number = Date.now()): Merchant | null {
  const raw = readCookie(req.headers.get("cookie"), SESSION_COOKIE);
  if (!raw) return null;
  const [body, sig] = raw.split(".");
  if (!body || !sig) return null;
  const want = Buffer.from(mac(secret, body));
  const got = Buffer.from(sig);
  if (want.length !== got.length || !timingSafeEqual(want, got)) return null;
  try {
    const p = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as { s?: unknown; u?: unknown; e?: unknown };
    if (!isMerchantId(p.s) || !isMerchantId(p.u) || typeof p.e !== "number" || p.e * 1000 <= nowMs) return null;
    return { storeId: p.s, userId: p.u };
  } catch {
    return null;
  }
}

export function sessionCookie(req: Request, value: string | null): string {
  const secure = new URL(req.url).protocol === "https:" ? "; Secure" : "";
  return value === null
    ? `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0${secure}`
    : `${SESSION_COOKIE}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${MAX_AGE_S}${secure}`;
}
