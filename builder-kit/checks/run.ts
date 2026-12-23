import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { builtinModules } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

export type Mode = "now" | "target";

interface Rule {
  id: string;
  severity: "error" | "warn";
  status: "now" | "target";
  enforcedBy: string;
  title: string;
  fix: string;
  source: string;
}

interface RuleFile {
  blockedModules: string[];
  allowedPackages: string[];
  maxSourceBytes: number;
  maxSettings: number;
  ratioScopes: string[];
  webhookTopics: { verified: string[]; catalogOnly: string[]; unofficial: string[] };
  rules: Rule[];
}

export interface Finding {
  rule: string;
  severity: "error" | "warn";
  status: "now" | "target";
  blocking: boolean;
  message: string;
  fix: string;
  file?: string;
  line?: number;
}

export interface Result {
  app: string;
  mode: Mode;
  ok: boolean;
  findings: Finding[];
}

const here = path.dirname(fileURLToPath(import.meta.url));
export const RULES: RuleFile = JSON.parse(readFileSync(path.join(here, "rules.json"), "utf8"));
const byId = new Map(RULES.rules.map((r) => [r.id, r]));

const SOURCE_EXT = new Set([".ts", ".tsx", ".js", ".mjs", ".cjs", ".jsx"]);
const TEXT_EXT = new Set([...SOURCE_EXT, ".json", ".html", ".css", ".md", ".env", ".txt", ".yml", ".yaml"]);
const SKIP_DIRS = new Set(["node_modules", "dist", ".git", ".builder"]);
export const NON_BACKEND_DIRS = new Set(["admin", "widget", "scripts", "test", "build", "platform"]);
const DATA_FILE = "src/data.ts";
const SETTING_TYPES = new Set(["string", "number", "boolean", "color", "enum", "date", "list"]);
const ENTITY_KEYS = new Set(["pk", "sk", "gsi1pk", "gsi1sk", "ttlDays"]);
const BUILTINS = new Set(builtinModules.map((m) => m.replace(/^node:/, "")));

const SECRET_PATTERNS: [string, RegExp][] = [
  ["AWS access key", /AKIA[0-9A-Z]{16}/],
  ["private key", /-----BEGIN [A-Z ]*PRIVATE KEY-----/],
  ["Anthropic key", /sk-ant-[A-Za-z0-9_-]{10,}/],
  ["API key", /\bsk-[A-Za-z0-9]{20,}/],
  ["Slack token", /xox[baprs]-[A-Za-z0-9-]{10,}/],
  ["GitHub token", /\bgh[pousr]_[A-Za-z0-9]{30,}/],
  ["JWT", /eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/],
  ["assigned secret", /(api[_-]?key|secret|token|passw(or)?d|client[_-]?secret)["']?\s*[:=]\s*["'`][^"'`\s]{12,}["'`]/i],
];

const GLOBAL_PATTERNS: [string, RegExp][] = [
  ["global fetch", /(?<![\w.$])fetch\s*\(/],
  ["globalThis.fetch", /globalThis\s*\.\s*fetch/],
  ["global process", /(?<![\w.$])process\s*\.\s*[A-Za-z_$]/],
  ["eval", /(?<![\w.$])eval\s*\(/],
  ["new Function", /\bnew\s+Function\s*\(/],
  ["require", /(?<![\w.$])require\s*\(/],
  ["dynamic import", /(?<![\w.$])import\s*\(/],
];

function walk(dir: string, out: string[] = []): string[] {
  for (const name of readdirSync(dir)) {
    const full = path.join(dir, name);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(full, out);
    } else out.push(full);
  }
  return out;
}

function stripComments(src: string): string {
  return src.replace(/\/\*[\s\S]*?\*\//g, (m) => m.replace(/[^\n]/g, " ")).replace(/(^|[^:"'`\\])\/\/[^\n]*/g, "$1");
}

function lineOf(src: string, index: number): number {
  return src.slice(0, index).split("\n").length;
}

export function validSlug(s: unknown): boolean {
  return typeof s === "string" && /^[a-z][a-z0-9-]{1,30}$/.test(s);
}
export function validIdent(s: unknown): boolean {
  return typeof s === "string" && /^[a-z][a-z0-9_]{0,39}$/.test(s);
}
export function validHandler(s: unknown): boolean {
  return typeof s === "string" && /^[A-Za-z][A-Za-z0-9]{0,63}$/.test(s);
}
export function validTemplate(s: unknown): boolean {
  if (typeof s !== "string" || s.length < 1 || s.length > 200) return false;
  if (!/^(?:[A-Za-z0-9#_.:-]+|\{[A-Za-z][A-Za-z0-9_]{0,39}\})+$/.test(s)) return false;
  if (/\}\{/.test(s) || /\{(v|mid|merchantId)\}/.test(s)) return false;
  return true;
}
export function validTopic(s: unknown): boolean {
  return typeof s === "string" && /^[a-z_]{1,40}\/[a-z_]{1,40}$/.test(s);
}

function declaredHandlers(m: any): string[] {
  return [
    ...Object.keys(m.routes ?? {}),
    ...Object.values(m.webhooks ?? {}),
    ...Object.values(m.jobs ?? {}),
    ...Object.values(m.cron ?? {}).map((c: any) => c?.handler),
    ...(m.onInstall ? [m.onInstall] : []),
  ] as string[];
}

function exportedNames(src: string): Set<string> {
  const names = new Set<string>();
  for (const m of src.matchAll(/export\s+(?:async\s+)?function\s*\*?\s*([A-Za-z0-9_$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s+(?:const|let|var)\s+([A-Za-z0-9_$]+)/g)) names.add(m[1]);
  for (const m of src.matchAll(/export\s*\{([^}]*)\}/g)) {
    for (const part of m[1].split(",")) {
      const name = part.trim().split(/\s+as\s+/).pop()?.trim();
      if (name) names.add(name);
    }
  }
  return names;
}

interface ImportRef {
  spec: string;
  typeOnly: boolean;
  index: number;
}

function importsOf(src: string): ImportRef[] {
  const refs: ImportRef[] = [];
  const patterns = [
    /\bimport\s+(type\s+)?[^'"`;]*?\sfrom\s*["']([^"']+)["']/g,
    /\bimport\s*["']([^"']+)["']/g,
    /\bexport\s+(type\s+)?[^'"`;]*?\sfrom\s*["']([^"']+)["']/g,
    /(?<![\w.$])import\s*\(\s*["']([^"']+)["']\s*\)/g,
    /(?<![\w.$])require\s*\(\s*["']([^"']+)["']\s*\)/g,
  ];
  patterns.forEach((re, i) => {
    for (const m of src.matchAll(re)) {
      const twoGroups = i === 0 || i === 2;
      refs.push({ spec: twoGroups ? m[2] : m[1], typeOnly: twoGroups && Boolean(m[1]), index: m.index ?? 0 });
    }
  });
  return refs;
}

export function checkApp(appDir: string, opts: { mode?: Mode } = {}): Result {
  const mode: Mode = opts.mode ?? "now";
  const dir = path.resolve(appDir);
  const findings: Finding[] = [];
  const add = (rule: string, message: string, where?: { file?: string; line?: number }) => {
    const r = byId.get(rule);
    if (!r) throw new Error(`unknown rule ${rule}`);
    const blocking = r.severity === "error" && (r.status === "now" || mode === "target");
    findings.push({ rule, severity: r.severity, status: r.status, blocking, message, fix: r.fix, ...where });
  };
  const rel = (f: string) => path.relative(dir, f);

  const manifestPath = path.join(dir, "manifest.json");
  let m: any = null;
  if (!existsSync(manifestPath)) add("manifest.parse", "manifest.json is missing");
  else {
    try {
      m = JSON.parse(readFileSync(manifestPath, "utf8"));
      if (!m || typeof m !== "object" || Array.isArray(m)) {
        add("manifest.parse", "manifest.json is not an object");
        m = null;
      }
    } catch (e) {
      add("manifest.parse", `manifest.json does not parse: ${(e as Error).message}`);
    }
  }

  const listingPath = path.join(dir, "listing.json");
  if (!existsSync(listingPath)) add("listing.valid", "listing.json is missing: the app store would show a generic name and icon", { file: "listing.json" });
  else {
    try {
      const l = JSON.parse(readFileSync(listingPath, "utf8"));
      const bad: string[] = [];
      const s = (k: string) => (typeof l?.[k] === "string" ? l[k].trim() : "");
      if (!/^[\p{L}\p{N}][\p{L}\p{N} &'+\-.]{1,38}[\p{L}\p{N}.)]$/u.test(s("displayName")) || /\b[0-9a-z]{12}\b/.test(s("displayName"))) bad.push("displayName (3 to 40 shop words, no ids)");
      if (s("tagline").length < 10 || s("tagline").length > 160) bad.push("tagline (10 to 160 chars)");
      if (s("description").length < 40 || s("description").length > 4000) bad.push("description (40 to 4000 chars of markdown)");
      if (!["Analytics", "Communication", "Finance", "Marketing", "Other", "Payments", "Productivity", "Sales", "Support"].includes(s("category"))) bad.push("category");
      if (!Array.isArray(l?.keywords) || l.keywords.length < 2 || l.keywords.length > 12) bad.push("keywords (2 to 12)");
      if (!["gift", "tag", "megaphone", "chart", "chat", "cart", "truck", "star", "bolt", "sparkle", "shield", "clock"].includes(s("icon"))) bad.push("icon");
      if (!/^#[0-9a-fA-F]{6}$/.test(s("accent"))) bad.push("accent (#rrggbb)");
      if (bad.length) add("listing.valid", `listing.json fields to fix: ${bad.join(", ")}`, { file: "listing.json" });
    } catch (e) {
      add("listing.valid", `listing.json does not parse: ${(e as Error).message}`, { file: "listing.json" });
    }
  }

  const appTs = path.join(dir, "app.ts");
  const appSrc = existsSync(appTs) ? readFileSync(appTs, "utf8") : "";
  if (!appSrc) add("handlers.exported", "app.ts is missing", { file: "app.ts" });

  const files = walk(dir);
  const topDir = (f: string) => rel(f).split(path.sep)[0];
  const isBackend = (f: string) => !rel(f).includes(path.sep) || !NON_BACKEND_DIRS.has(topDir(f));
  const sources = files.filter((f) => SOURCE_EXT.has(path.extname(f)) && isBackend(f));
  const code = new Map(sources.map((f) => [f, readFileSync(f, "utf8")]));
  const allCode = [...code.values()].map(stripComments).join("\n");

  const entities = new Set<string>(m?.data?.entities && typeof m.data.entities === "object" ? Object.keys(m.data.entities) : []);

  if (m) {
    if (!validSlug(m.slug)) add("manifest.slug", `slug ${JSON.stringify(m.slug)} is not 2 to 31 chars of [a-z0-9-] starting with a letter`, { file: "manifest.json" });
    else if (m.slug !== path.basename(dir)) add("manifest.slug", `slug ${m.slug} does not match folder ${path.basename(dir)}`, { file: "manifest.json" });
    if (typeof m.name !== "string" || !m.name.trim()) add("manifest.name", "name is missing", { file: "manifest.json" });
    for (const [name, r] of Object.entries<any>(m.routes ?? {})) {
      if (r?.auth !== "admin" && r?.auth !== "public") add("manifest.routes", `route ${name} has auth ${JSON.stringify(r?.auth)}`, { file: "manifest.json" });
    }
    for (const h of declaredHandlers(m)) if (!validHandler(h)) add("manifest.handlers", `handler name ${JSON.stringify(h)} is invalid`, { file: "manifest.json" });
    for (const topic of Object.keys(m.webhooks ?? {})) {
      if (!topic.trim()) add("manifest.handlers", "webhook topic is empty", { file: "manifest.json" });
      else if (!validTopic(topic)) add("webhooks.format", `webhook topic ${JSON.stringify(topic)} is not resource/action like orders/create`, { file: "manifest.json" });
      else {
        const problem = topicProblem(topic);
        if (problem) add("webhooks.topic", problem, { file: "manifest.json" });
      }
    }
    for (const [name, c] of Object.entries<any>(m.cron ?? {})) {
      if (typeof c?.schedule !== "string" || !/^(cron|rate)\(.+\)$/.test(c.schedule)) add("manifest.cron", `cron ${name} schedule ${JSON.stringify(c?.schedule)} is not cron(...) or rate(...)`, { file: "manifest.json" });
    }
    for (const host of Array.isArray(m.fetch) ? m.fetch : []) {
      const bad =
        typeof host !== "string" ||
        !/^[a-z0-9-]+(\.[a-z0-9-]+)+$/i.test(host) ||
        /^\d+(\.\d+){3}$/.test(host) ||
        /(^|\.)localhost$/i.test(host) ||
        /\.(local|internal)$/i.test(host);
      if (bad) add("manifest.fetch", `fetch host ${JSON.stringify(host)} is not a public hostname`, { file: "manifest.json" });
    }
    const limits = m.limits ?? {};
    if (limits.timeoutMs !== undefined && !(Number.isInteger(limits.timeoutMs) && limits.timeoutMs > 0 && limits.timeoutMs <= 60000)) add("manifest.limits", `timeoutMs ${limits.timeoutMs} must be 1 to 60000`, { file: "manifest.json" });
    if (limits.concurrency !== undefined && !(Number.isInteger(limits.concurrency) && limits.concurrency >= 1)) add("manifest.limits", "concurrency must be at least 1", { file: "manifest.json" });

    if (appSrc) {
      const exported = exportedNames(appSrc);
      const declared = new Set(declaredHandlers(m));
      for (const h of declared) if (!exported.has(h)) add("handlers.exported", `handler ${h} is not exported from app.ts`, { file: "app.ts" });
      for (const e of exported) if (!declared.has(e)) add("handlers.unused", `export ${e} is not a declared handler`, { file: "app.ts" });
    }

    if (m.tables !== undefined) add("data.block", "manifest has a tables block, which the runtime rejects; use data.entities", { file: "manifest.json" });
    if (m.data !== undefined) checkData(m.data, add);
    else if (/\bctx\s*\.\s*db\b/.test(allCode)) add("data.block", "app uses ctx.db but the manifest has no data block", { file: "manifest.json" });

    checkSettings(m, add);

    const callsRatio = /\bctx\s*\.\s*ratio\b/.test(allCode);
    if (m.scopes !== undefined) {
      if (!Array.isArray(m.scopes) || m.scopes.some((s: unknown) => typeof s !== "string" || !/^(read|write)_[a-z_]+$/.test(s))) add("scopes.declared", "scopes must be an array like [\"read_orders\"]", { file: "manifest.json" });
    } else if (callsRatio) add("scopes.declared", "app calls ctx.ratio but manifest has no scopes", { file: "manifest.json" });
    for (const s of Array.isArray(m.scopes) ? m.scopes : []) {
      if (typeof s === "string" && !RULES.ratioScopes.includes(s)) add("scopes.known", `scope ${JSON.stringify(s)} is not a verified Ratio scope`, { file: "manifest.json" });
    }

    const jobs = new Set(Object.keys(m.jobs ?? {}));
    for (const [file, raw] of code) {
      const src = stripComments(raw);
      for (const x of src.matchAll(/\bctx\s*\.\s*db\s*\.\s*([A-Za-z_$][\w$]*)/g)) checkDbName(x[1], file, lineOf(src, x.index ?? 0));
      for (const x of src.matchAll(/\bctx\s*\.\s*db\s*\[\s*(["'`])(.*?)\1\s*\]/g)) checkDbName(x[2], file, lineOf(src, x.index ?? 0));
      const computed = [...src.matchAll(/\bctx\s*\.\s*db\s*\[\s*(?!["'`])/g)];
      if (computed.length && rel(file).split(path.sep).join("/") === DATA_FILE) {
        const map = /\bconst\s+TABLE\b[^=]*=\s*\{([^}]*)\}/.exec(src);
        if (!map) for (const x of computed) add("db.declared", "ctx.db is indexed with a computed name and src/data.ts has no TABLE map", { file: rel(file), line: lineOf(src, x.index ?? 0) });
        else for (const t of map[1].matchAll(/:\s*["'`]([^"'`]+)["'`]/g)) checkDbName(t[1], file, lineOf(src, map.index));
      } else for (const x of computed) add("db.declared", "ctx.db is indexed with a computed name", { file: rel(file), line: lineOf(src, x.index ?? 0) });
      for (const x of src.matchAll(/\bctx\s*\.\s*queue\s*\.\s*enqueue\s*\(\s*(["'`])(.*?)\1/g)) {
        if (!jobs.has(x[2])) add("queue.declared", `enqueue(${JSON.stringify(x[2])}) is not in manifest.jobs`, { file: rel(file), line: lineOf(src, x.index ?? 0) });
      }
    }
  }

  function checkDbName(name: string, file: string, line: number) {
    if (!entities.has(name)) add("db.declared", `ctx.db.${name} is not an entity in data.entities`, { file: rel(file), line });
  }

  for (const [file, raw] of code) {
    const src = stripComments(raw);
    for (const ref of importsOf(src)) {
      const where = { file: rel(file), line: lineOf(src, ref.index) };
      if (ref.typeOnly) continue;
      const bare = ref.spec.replace(/^node:/, "");
      if (RULES.blockedModules.includes(bare)) {
        add("imports.blocked", `imports ${ref.spec}, which apps may not use`, where);
        continue;
      }
      if (ref.spec.startsWith(".") || ref.spec.startsWith("/")) {
        const target = path.resolve(path.dirname(file), ref.spec);
        const inApp = target === dir || target.startsWith(dir + path.sep);
        const inShim = target.split(path.sep).join("/").includes("/shim/src/");
        if (!inApp && !inShim) add("imports.scope", `imports ${ref.spec}, outside the app and the shim`, where);
        else if (inApp && !isBackend(target) && topDir(target) !== "platform") add("imports.scope", `imports ${ref.spec}, which is not backend code`, where);
      } else if (!BUILTINS.has(bare) && !RULES.allowedPackages.some((p) => ref.spec === p || ref.spec.startsWith(`${p}/`))) {
        add("imports.scope", `imports package ${ref.spec}, which is not allowed`, where);
      }
    }
    for (const [label, re] of GLOBAL_PATTERNS) {
      const g = new RegExp(re.source, `${re.flags}g`);
      for (const x of src.matchAll(g)) add("code.globals", `uses ${label}`, { file: rel(file), line: lineOf(src, x.index ?? 0) });
    }
  }

  let bytes = 0;
  for (const f of files) {
    bytes += statSync(f).size;
    if (!TEXT_EXT.has(path.extname(f)) && path.basename(f) !== ".env") continue;
    const text = readFileSync(f, "utf8");
    for (const [label, re] of SECRET_PATTERNS) {
      const x = re.exec(text);
      if (x) add("code.secrets", `looks like a secret: ${label} (value not shown)`, { file: rel(f), line: lineOf(text, x.index) });
    }
  }
  if (bytes > RULES.maxSourceBytes) add("size.source", `app folder is ${bytes} bytes, above ${RULES.maxSourceBytes}`);

  return { app: path.basename(dir), mode, ok: !findings.some((f) => f.blocking), findings };
}

export function topicProblem(topic: string): string | null {
  const t = RULES.webhookTopics;
  if (t.verified.includes(topic)) return null;
  if (t.catalogOnly.includes(topic)) return `topic ${topic} is in the catalog but may not be delivered yet`;
  if (t.unofficial.includes(topic)) return `topic ${topic} is not in the official topic list; do not rely on it`;
  if (topic.includes(".")) return `topic ${topic} uses dot form; Ratio topics are slash form like orders/create`;
  return `topic ${topic} is not a verified Ratio topic`;
}

type Add = (rule: string, message: string, where?: { file?: string; line?: number }) => void;

function checkData(data: any, add: Add) {
  const where = { file: "manifest.json" };
  if (!data || typeof data !== "object" || Array.isArray(data)) return add("data.block", "data must be an object", where);
  const extra = Object.keys(data).filter((k) => k !== "entities");
  if (extra.length) add("data.block", `data has unknown keys ${extra.join(", ")}; only entities is allowed`, where);
  const entities = data.entities;
  if (!entities || typeof entities !== "object" || Array.isArray(entities) || !Object.keys(entities).length) return add("data.block", "data.entities is empty", where);
  if (Object.keys(entities).length > 50) add("data.entities", "more than 50 entities", where);
  for (const [name, e] of Object.entries<any>(entities)) {
    if (!/^[A-Z][A-Za-z0-9]{0,39}$/.test(name)) add("data.entities", `entity ${name} must be PascalCase`, where);
    if (!e || typeof e !== "object") {
      add("data.entities", `entity ${name} must be an object`, where);
      continue;
    }
    for (const k of Object.keys(e)) if (!ENTITY_KEYS.has(k)) add("data.entities", `${name}.${k} is not a known entity field`, where);
    for (const k of ["pk", "sk"]) if (!validTemplate(e[k])) add("data.entities", `${name}.${k} ${JSON.stringify(e[k])} is not a key template like RULE#{ruleId}`, where);
    if ((e.gsi1pk === undefined) !== (e.gsi1sk === undefined)) add("data.entities", `${name} needs both gsi1pk and gsi1sk`, where);
    for (const k of ["gsi1pk", "gsi1sk"]) if (e[k] !== undefined && !validTemplate(e[k])) add("data.entities", `${name}.${k} ${JSON.stringify(e[k])} is not a key template`, where);
    if (e.ttlDays !== undefined && !(Number.isInteger(e.ttlDays) && e.ttlDays >= 1 && e.ttlDays <= 3650)) add("data.entities", `${name}.ttlDays must be 1 to 3650`, where);
  }
}

function checkSettings(m: any, add: Add) {
  const where = { file: "manifest.json" };
  if (m.settings === undefined) add("settings.declared", "manifest has no settings block", where);
  else if (!Array.isArray(m.settings)) add("settings.declared", "settings must be an array", where);
  else {
    if (m.settings.length > RULES.maxSettings) add("settings.declared", `more than ${RULES.maxSettings} settings`, where);
    const seen = new Set<string>();
    for (const s of m.settings) {
      const key = s?.key;
      if (typeof key !== "string" || !/^[a-z][A-Za-z0-9]{0,39}$/.test(key)) add("settings.declared", `setting key ${JSON.stringify(key)} must be camelCase`, where);
      else if (seen.has(key)) add("settings.declared", `setting ${key} is declared twice`, where);
      else seen.add(key);
      if (!SETTING_TYPES.has(s?.type)) add("settings.declared", `setting ${key} has type ${JSON.stringify(s?.type)}`, where);
      if (typeof s?.label !== "string" || !s.label) add("settings.declared", `setting ${key} has no label`, where);
      if (!s || !("default" in s)) add("settings.declared", `setting ${key} has no default`, where);
      if (s?.type === "enum" && !(Array.isArray(s.options) && s.options.length >= 2)) add("settings.declared", `enum setting ${key} needs at least 2 options`, where);
    }
  }
  for (const r of ["getSettings", "saveSettings"]) {
    if (m.routes?.[r]?.auth !== "admin") add("settings.routes", `admin route ${r} is missing`, where);
  }
}

function format(r: Result): string {
  const lines = [`${r.ok ? "PASS" : "FAIL"} ${r.app} (${r.mode} mode)`];
  for (const f of r.findings) {
    const tag = f.blocking ? "error" : f.severity === "error" ? `target` : f.severity;
    const at = f.file ? ` ${f.file}${f.line ? `:${f.line}` : ""}` : "";
    lines.push(`  ${tag.padEnd(6)} ${f.rule}${at}: ${f.message}. Fix: ${f.fix}`);
  }
  return lines.join("\n");
}

if (import.meta.main) {
  const args = process.argv.slice(2);
  const mode: Mode = args.includes("--target") ? "target" : "now";
  const dirs = args.filter((a) => !a.startsWith("--"));
  if (!dirs.length) {
    console.log("usage: node checks/run.ts <app-dir>... [--target] [--json]");
    process.exit(2);
  }
  const results = dirs.map((d) => checkApp(d, { mode }));
  console.log(args.includes("--json") ? JSON.stringify(results, null, 2) : results.map(format).join("\n"));
  process.exit(results.every((r) => r.ok) ? 0 : 1);
}
