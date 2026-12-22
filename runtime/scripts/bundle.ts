import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";
import { envReads } from "./env-check.ts";
import { validateData } from "../shim/src/data.ts";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const appsDir = path.join(root, "apps");
const outDir = path.join(root, "dist");
const MAX_BYTES = 10 * 1024 * 1024;
const BLOCKED = ["child_process", "cluster", "worker_threads", "net", "dgram", "tls", "http", "https", "http2", "fs", "fs/promises", "vm", "v8", "inspector", "process"];

const args = process.argv.slice(2);
const allowUnsafe = args.includes("--allow-unsafe");
const only = args.filter((a) => !a.startsWith("--"));
const slugs = only.length ? only : readdirSync(appsDir).filter((d) => existsSync(path.join(appsDir, d, "manifest.json")));

function checkManifest(m: any, slug: string): string[] {
  const errors: string[] = [];
  if (m.slug !== slug) errors.push(`manifest slug ${m.slug} does not match folder ${slug}`);
  if (m.tables !== undefined) errors.push("tables is replaced by data.entities");
  errors.push(...validateData(m.data));
  const exports = new Set<string>();
  const src = readFileSync(path.join(appsDir, slug, "app.ts"), "utf8");
  for (const match of src.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9]+)/g)) exports.add(match[1]);
  const handlers = [
    ...Object.keys(m.routes ?? {}),
    ...Object.values(m.webhooks ?? {}),
    ...Object.values(m.jobs ?? {}),
    ...Object.values(m.cron ?? {}).map((c: any) => c.handler),
    ...(m.onInstall ? [m.onInstall] : []),
  ] as string[];
  for (const h of handlers) if (!exports.has(h)) errors.push(`handler ${h} is not exported from app.ts`);
  return errors;
}

let failed = false;
mkdirSync(outDir, { recursive: true });
for (const slug of slugs) {
  const appDir = path.join(appsDir, slug);
  const manifest = JSON.parse(readFileSync(path.join(appDir, "manifest.json"), "utf8"));
  const errors = checkManifest(manifest, slug);
  const work = path.join(outDir, slug);
  rmSync(work, { recursive: true, force: true });
  mkdirSync(work, { recursive: true });
  const entry = path.join(work, "entry.ts");
  writeFileSync(
    entry,
    [
      `import * as app from ${JSON.stringify(path.join(appDir, "app.ts"))};`,
      `import manifest from ${JSON.stringify(path.join(appDir, "manifest.json"))} with { type: "json" };`,
      `import { createHandler } from ${JSON.stringify(path.join(root, "shim/src/shim.ts"))};`,
      `export const handler = createHandler(app, manifest, process.env.PLATFORM_URL ?? "");`,
    ].join("\n"),
  );
  const result = await build({
    entryPoints: [entry],
    bundle: true,
    platform: "node",
    target: "node22",
    format: "esm",
    outfile: path.join(work, "index.mjs"),
    metafile: true,
    logLevel: "silent",
  });
  rmSync(entry);
  for (const [file, info] of Object.entries(result.metafile.inputs)) {
    for (const imp of info.imports) {
      const name = imp.path.replace(/^node:/, "");
      if (imp.external && BLOCKED.includes(name)) errors.push(`${path.relative(root, file)} imports ${imp.path}, which apps may not use`);
    }
    const abs = path.resolve(root, file);
    if (abs !== entry && !abs.startsWith(path.join(root, "shim")) && /\.(?:[cm]?[jt]sx?)$/.test(file)) {
      for (const f of envReads(readFileSync(abs, "utf8"))) errors.push(`${path.relative(root, abs)} ${f}; apps may only read process.env.NODE_ENV`);
    }
    if (abs !== entry && !abs.startsWith(appDir) && !abs.startsWith(path.join(root, "shim")) && !file.includes("node_modules")) {
      errors.push(`${file} is outside the app and the shim`);
    }
  }
  const zip = path.join(outDir, `${slug}.zip`);
  rmSync(zip, { force: true });
  execFileSync("zip", ["-q", "-j", "-X", zip, path.join(work, "index.mjs")]);
  const bytes = statSync(zip).size;
  if (bytes > MAX_BYTES) errors.push(`bundle is ${bytes} bytes, above 10 MB`);
  const sha = createHash("sha256").update(readFileSync(zip)).digest("hex");
  if (errors.length && !allowUnsafe) {
    failed = true;
    console.log(`FAIL ${slug}`);
    for (const e of errors) console.log(`  ${e}`);
    rmSync(zip, { force: true });
  } else {
    console.log(`ok   ${slug}  ${(bytes / 1024).toFixed(1)} KB  sha256 ${sha.slice(0, 16)}${errors.length ? `  (unsafe: ${errors.length} findings)` : ""}`);
  }
}
process.exit(failed ? 1 : 0);
