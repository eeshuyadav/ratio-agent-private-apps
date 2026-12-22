import { createHash } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { starterRoot as root } from "./stage-backend.ts";

const errors: string[] = [];
const fail = (msg: string) => errors.push(msg);
const read = (rel: string) => readFileSync(path.join(root, rel), "utf8");

function walk(rel: string, exts: string[]): string[] {
  const full = path.join(root, rel);
  if (!existsSync(full)) return [];
  if (statSync(full).isFile()) return exts.some((e) => rel.endsWith(e)) ? [rel] : [];
  return readdirSync(full).flatMap((name) => {
    if (["node_modules", "dist", "build", ".stack"].includes(name)) return [];
    return walk(path.join(rel, name), exts);
  });
}

const SLUG = /^[a-z][a-z0-9-]{1,30}$/;
const IDENT = /^[a-z][a-z0-9_]{0,39}$/;
const HANDLER = /^[A-Za-z][A-Za-z0-9]{0,63}$/;
const HOST = /^[A-Za-z0-9.-]+$/;

interface Manifest {
  slug: string;
  name: string;
  tables?: string[];
  routes?: Record<string, { auth: string }>;
  webhooks?: Record<string, string>;
  jobs?: Record<string, string>;
  cron?: Record<string, { schedule: string; handler: string }>;
  fetch?: string[];
  onInstall?: string;
  limits?: { concurrency?: number; rps?: number; timeoutMs?: number; memoryMb?: number };
}

let manifest: Manifest;
try {
  manifest = JSON.parse(read("manifest.json"));
} catch (e) {
  console.error(`manifest.json is not valid JSON: ${(e as Error).message}`);
  process.exit(1);
}

if (!SLUG.test(manifest.slug ?? "")) fail(`manifest: invalid slug ${manifest.slug}`);
if (typeof manifest.name !== "string" || !manifest.name) fail("manifest: name is required");
for (const t of manifest.tables ?? []) if (!IDENT.test(t)) fail(`manifest: invalid table name ${t}`);
for (const [route, r] of Object.entries(manifest.routes ?? {})) {
  if (r?.auth !== "admin" && r?.auth !== "public") fail(`manifest: route ${route} needs auth "admin" or "public"`);
}
for (const [name, c] of Object.entries(manifest.cron ?? {})) {
  if (typeof c?.schedule !== "string" || !c.schedule) fail(`manifest: cron ${name} needs a schedule`);
}
for (const host of manifest.fetch ?? []) if (!host || !HOST.test(host)) fail(`manifest: invalid fetch host ${host}`);
const limits = manifest.limits ?? {};
if ((limits.timeoutMs ?? 10_000) > 60_000) fail("manifest: timeoutMs above 60000");
if ((limits.concurrency ?? 10) < 1) fail("manifest: concurrency must be at least 1");

const handlers = [
  ...Object.keys(manifest.routes ?? {}),
  ...Object.values(manifest.webhooks ?? {}),
  ...Object.values(manifest.jobs ?? {}),
  ...Object.values(manifest.cron ?? {}).map((c) => c.handler),
  ...(manifest.onInstall ? [manifest.onInstall] : []),
];
for (const h of handlers) if (!HANDLER.test(h)) fail(`manifest: invalid handler name ${h}`);

const appSrc = read("app.ts");
const exported = new Set([...appSrc.matchAll(/export\s+(?:async\s+)?function\s+([A-Za-z0-9]+)/g)].map((m) => m[1]));
for (const h of new Set(handlers)) if (!exported.has(h)) fail(`app.ts: handler ${h} is in manifest.json but not exported as "export async function ${h}"`);
for (const e of exported) if (!handlers.includes(e)) fail(`app.ts: ${e} is exported but manifest.json does not declare it`);
if (/export\s*\{|export\s*\*|export\s+const/.test(appSrc)) fail("app.ts: export handlers only as \"export async function name\"");

const BLOCKED = ["child_process", "cluster", "worker_threads", "net", "dgram", "tls", "http", "https", "http2", "fs", "fs/promises", "vm", "v8", "inspector", "process"];
const backend = ["app.ts", ...walk("src", [".ts"]), ...walk("platform", [".ts"])];
const tables = new Set(manifest.tables ?? []);

for (const file of backend) {
  const src = read(file);
  for (const m of src.matchAll(/(?:import|export)\s[^;]*?from\s+["']([^"']+)["']|import\s+["']([^"']+)["']/g)) {
    const spec = m[1] ?? m[2];
    const bare = spec.replace(/^node:/, "");
    if (BLOCKED.includes(bare)) fail(`${file}: imports ${spec}, which apps may not use`);
    else if (!spec.startsWith(".")) fail(`${file}: imports package ${spec}; backend code may import only files inside the app`);
    else {
      const target = path.resolve(path.dirname(path.join(root, file)), spec);
      const rel = path.relative(root, target);
      if (rel.startsWith("..") || !["app.ts", "src", "platform"].some((p) => rel === p || rel.startsWith(`${p}${path.sep}`))) {
        fail(`${file}: imports ${spec}, outside app.ts, src/ and platform/`);
      }
      if (!spec.endsWith(".ts")) fail(`${file}: import ${spec} must end in .ts`);
    }
  }
  const banned: [RegExp, string][] = [
    [/\bprocess\.env\b/, "process.env"],
    [/\beval\s*\(/, "eval"],
    [/\bnew\s+Function\s*\(/, "new Function"],
    [/\brequire\s*\(/, "require"],
    [/\bimport\s*\(/, "dynamic import()"],
    [/(?<![.\w])fetch\s*\(/, "global fetch (use ctx.fetch)"],
    [/\bsetInterval\s*\(/, "setInterval (use a cron entry)"],
  ];
  if (!file.startsWith(`platform${path.sep}`)) for (const [re, what] of banned) if (re.test(src)) fail(`${file}: uses ${what}`);
  if (file !== path.join("src", "data.ts") && /\bctx\.db\b/.test(src)) fail(`${file}: uses ctx.db directly; go through src/data.ts`);
}

const dataSrc = read("src/data.ts");
const tableMap = dataSrc.match(/const TABLE[^{]*\{([^}]*)\}/);
if (!tableMap) fail("src/data.ts: TABLE map not found");
else {
  for (const m of tableMap[1].matchAll(/["']([a-z0-9_]+)["']/g)) {
    if (!tables.has(m[1])) fail(`src/data.ts: table ${m[1]} is not in manifest.tables`);
  }
}

const pin = JSON.parse(read("platform/pin.json")) as { files: Record<string, string> };
for (const [file, sha] of Object.entries(pin.files)) {
  const actual = createHash("sha256").update(readFileSync(path.join(root, "platform", file))).digest("hex");
  if (actual !== sha) fail(`platform/${file} was edited; platform/ is owned by the platform and must not change`);
}
for (const file of readdirSync(path.join(root, "platform"))) {
  if (file !== "pin.json" && !(file in pin.files)) fail(`platform/${file} is not part of the pinned platform files`);
}

const text = walk(".", [".ts", ".tsx", ".json", ".md", ".html", ".css"]).filter((f) => f !== "package-lock.json");
for (const file of text) {
  if (read(file).includes("\u2014")) fail(`${file}: contains an em dash`);
}

if (errors.length) {
  for (const e of errors) console.error(`FAIL ${e}`);
  process.exit(1);
}
console.log(`static checks passed: manifest, ${handlers.length} handlers, ${backend.length} backend files, platform pin, ${text.length} text files`);
