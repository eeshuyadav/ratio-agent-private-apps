import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

export const starterRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
export const BACKEND_ENTRIES = ["manifest.json", "app.ts", "src", "platform"];

export function readManifest(): { slug: string; name: string; tables?: string[] } {
  return JSON.parse(readFileSync(path.join(starterRoot, "manifest.json"), "utf8"));
}

export function stageBackend(appsDir: string, shimFile: string): { slug: string; dir: string } {
  const { slug } = readManifest();
  const dir = path.join(appsDir, slug);
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dir, { recursive: true });
  for (const entry of BACKEND_ENTRIES) cpSync(path.join(starterRoot, entry), path.join(dir, entry), { recursive: true });
  let rel = path.relative(path.join(dir, "platform"), shimFile).split(path.sep).join("/");
  if (!rel.startsWith(".")) rel = `./${rel}`;
  writeFileSync(path.join(dir, "platform/errors.ts"), `export { HttpError } from ${JSON.stringify(rel)};\n`);
  writeFileSync(path.join(dir, "package.json"), `${JSON.stringify({ type: "module", private: true })}\n`);
  return { slug, dir };
}
