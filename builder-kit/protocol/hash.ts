import { createHash } from "node:crypto";

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(",")}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj).filter((k) => obj[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(",")}}`;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export function planHash(card: unknown): string {
  return sha256(canonicalJson(card));
}

export interface ReleaseInput {
  plan_hash: string;
  manifest_sha256: string;
  bundle_sha256: string;
  test_report_id: string;
}

export function releaseHash(r: ReleaseInput): string {
  return sha256(canonicalJson(r));
}

if (import.meta.main) {
  const [kind, file] = process.argv.slice(2);
  const { readFileSync } = await import("node:fs");
  const data = JSON.parse(readFileSync(file, "utf8"));
  console.log(kind === "release" ? releaseHash(data) : planHash(data.card ?? data));
}
