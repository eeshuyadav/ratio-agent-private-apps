import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

export const RUNTIME_KEYS = ["RUNTIME_TICKET_SIGNING_SEED", "RUNTIME_TICKET_PUBLIC_KEY", "RUNTIME_SESSION_KEY", "RUNTIME_INTERNAL_KEY", "RUNTIME_TOKEN_KEY"] as const;
export type RuntimeKey = (typeof RUNTIME_KEYS)[number];
export type RuntimeEnv = Record<RuntimeKey, string>;

export function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, "utf8").split("\n")) {
    const line = raw.trim().replace(/^export\s+/, "");
    if (!line || line.startsWith("#")) continue;
    const at = line.indexOf("=");
    if (at <= 0) continue;
    let v = line.slice(at + 1).trim();
    if (v.length >= 2 && ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'")))) v = v.slice(1, -1);
    out[line.slice(0, at).trim()] = v;
  }
  return out;
}

export function runtimeEnvFrom(file = process.env.RUNTIME_ENV_FILE ?? path.join(root, "..", ".env")): Partial<RuntimeEnv> {
  const fromFile = parseEnvFile(file);
  const out: Partial<RuntimeEnv> = {};
  for (const k of RUNTIME_KEYS) {
    const v = process.env[k] || fromFile[k];
    if (v) out[k] = v;
  }
  return out;
}

export function devSecrets(file: string, env: NodeJS.ProcessEnv = process.env): RuntimeEnv {
  const r = spawnSync(path.join(root, "target/debug/platform-api"), ["dev-secrets", file], { cwd: root, env, encoding: "utf8" });
  if (r.status !== 0) throw new Error(`dev-secrets failed: ${r.stderr}`);
  const parsed = parseEnvFile(file);
  for (const k of RUNTIME_KEYS) if (!parsed[k]) throw new Error(`dev-secrets did not write ${k}`);
  return Object.fromEntries(RUNTIME_KEYS.map((k) => [k, parsed[k]])) as RuntimeEnv;
}

export function gatewayEnv(e: RuntimeEnv): Record<string, string> {
  return { RUNTIME_TICKET_SIGNING_SEED: e.RUNTIME_TICKET_SIGNING_SEED, RUNTIME_SESSION_KEY: e.RUNTIME_SESSION_KEY, RUNTIME_INTERNAL_KEY: e.RUNTIME_INTERNAL_KEY };
}

export function platformEnv(e: RuntimeEnv): Record<string, string> {
  return { RUNTIME_TICKET_PUBLIC_KEY: e.RUNTIME_TICKET_PUBLIC_KEY, RUNTIME_INTERNAL_KEY: e.RUNTIME_INTERNAL_KEY, RUNTIME_TOKEN_KEY: e.RUNTIME_TOKEN_KEY };
}

export interface AppCreds {
  client_id: string;
  client_secret: string;
}

export async function getCreds(platform: string, internalKey: string, slug: string): Promise<{ status: number; creds?: AppCreds }> {
  const res = await fetch(`${platform}/internal/apps/${slug}/credentials`, { headers: { "x-internal-key": internalKey } });
  return res.ok ? { status: res.status, creds: (await res.json()) as AppCreds } : { status: res.status };
}

export async function putCreds(platform: string, internalKey: string, slug: string, creds: AppCreds): Promise<number> {
  const res = await fetch(`${platform}/internal/apps/${slug}/credentials`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-internal-key": internalKey },
    body: JSON.stringify(creds),
  });
  return res.status;
}

export async function ensureCreds(platform: string, internalKey: string, slug: string): Promise<AppCreds> {
  const got = await getCreds(platform, internalKey, slug);
  if (got.creds) return got.creds;
  if (got.status !== 404) throw new Error(`credentials lookup for ${slug} answered ${got.status}`);
  const creds = { client_id: `dev-${slug}`, client_secret: randomBytes(30).toString("base64url") };
  const put = await putCreds(platform, internalKey, slug, creds);
  if (put !== 200) throw new Error(`storing credentials for ${slug} answered ${put}`);
  return creds;
}

export async function ddb(endpoint: string, target: string, body: unknown): Promise<any> {
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "content-type": "application/x-amz-json-1.0",
      "x-amz-target": `DynamoDB_20120810.${target}`,
      authorization: "AWS4-HMAC-SHA256 Credential=local/20260101/us-east-1/dynamodb/aws4_request, SignedHeaders=host, Signature=00",
    },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  if (!res.ok) throw new Error(`dynamodb ${target} answered ${res.status}: ${text.slice(0, 200)}`);
  return text ? JSON.parse(text) : {};
}
