import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { InvokeEvent, InvokeReply, Manifest } from "./types.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeDir = path.resolve(here, "../..");
const appsDir = path.resolve(process.env.APPS_DIR ?? path.join(runtimeDir, "apps"));
const port = Number(process.env.RUNNER_PORT ?? 4200);
const platformUrl = process.env.PLATFORM_URL ?? "http://127.0.0.1:4100";
const host = process.env.RUNNER_HOST ?? "127.0.0.1";
const SLUG = /^[a-z][a-z0-9-]{1,30}$/;
const PLATFORM_PATH = /^\/v1\/[A-Za-z0-9_%.\-/]{1,200}$/;
const MAX_CALL_BYTES = 256 * 1024;

type SandboxKind = "macos" | "bwrap" | "off";

function which(bin: string): string | null {
  for (const dir of (process.env.PATH ?? "/usr/bin:/bin").split(":")) {
    const p = path.join(dir, bin);
    if (existsSync(p)) return p;
  }
  return null;
}

const bwrapPath = which("bwrap");

function pickSandbox(): SandboxKind {
  const mode = process.env.RUNNER_SANDBOX ?? "required";
  if (mode === "off") return "off";
  if (process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec")) return "macos";
  if (process.platform === "linux" && bwrapPath) return "bwrap";
  console.error("no app sandbox available: install bubblewrap (Linux) or set RUNNER_SANDBOX=off for local experiments only");
  process.exit(1);
}

const sandbox = pickSandbox();

function macProfile(): string {
  const home = os.homedir();
  const denyRead = [path.join(runtimeDir, ".local", "secrets"), path.join(runtimeDir, ".env"), path.resolve(runtimeDir, "../.env"), path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".config"), path.join(home, ".claude")];
  return [
    "(version 1)",
    "(allow default)",
    "(deny network-outbound)",
    "(deny network-inbound)",
    "(deny network-bind)",
    ...denyRead.map((p) => `(deny file-read* (subpath "${p}"))`),
  ].join("\n");
}

function bwrapArgs(appDir: string): string[] {
  const nodeRoot = path.dirname(path.dirname(process.execPath));
  const ro = (p: string) => ["--ro-bind", p, p];
  const roTry = (p: string) => ["--ro-bind-try", p, p];
  return [
    "--unshare-all",
    "--die-with-parent",
    "--new-session",
    "--cap-drop", "ALL",
    "--hostname", "app",
    ...ro("/usr"),
    ...["/lib", "/lib64", "/bin", "/etc/ld.so.cache", "/etc/ld.so.conf", "/etc/ld.so.conf.d", "/etc/ssl", "/etc/localtime"].flatMap(roTry),
    ...(nodeRoot.startsWith("/usr") ? [] : ro(nodeRoot)),
    "--proc", "/proc",
    "--dev", "/dev",
    "--tmpfs", "/tmp",
    ...roTry(path.join(runtimeDir, "package.json")),
    ...ro(here),
    ...ro(appDir),
    "--chdir", appDir,
    "--",
  ];
}

interface Pending {
  resolve: (r: { code: number; reply?: InvokeReply }) => void;
  timer: NodeJS.Timeout;
}

interface Worker {
  proc: ChildProcess;
  ready: Promise<void>;
  pending: Map<number, Pending>;
}

const workers = new Map<string, Worker>();
let nextId = 1;

function memoryMb(app: string): number {
  try {
    const m = JSON.parse(readFileSync(path.join(appsDir, app, "manifest.json"), "utf8")) as Manifest;
    return m.limits?.memoryMb ?? 256;
  } catch {
    return 256;
  }
}

function spawnWorker(app: string): Worker {
  const node = process.execPath;
  const args = [`--max-old-space-size=${memoryMb(app)}`, path.join(here, "child.ts"), path.join(appsDir, app)];
  const env = { NODE_ENV: "production" };
  const stdio: ["ignore", "inherit", "inherit", "ipc"] = ["ignore", "inherit", "inherit", "ipc"];
  const proc =
    sandbox === "macos"
      ? spawn("/usr/bin/sandbox-exec", ["-p", macProfile(), node, ...args], { env, stdio })
      : sandbox === "bwrap"
        ? spawn(bwrapPath!, [...bwrapArgs(path.join(appsDir, app)), node, ...args], { env, stdio })
        : spawn(node, args, { env, stdio });
  const pending = new Map<number, Pending>();
  let markReady: () => void = () => {};
  const ready = new Promise<void>((r) => (markReady = r));
  proc.on("message", (msg: any) => {
    if (msg?.ready) return markReady();
    if (typeof msg?.call === "number") return void forward(proc, msg);
    const p = pending.get(msg?.id);
    if (!p) return;
    clearTimeout(p.timer);
    pending.delete(msg.id);
    p.resolve({ code: 200, reply: msg.reply });
  });
  proc.on("exit", (code, signal) => {
    if (workers.get(app)?.proc === proc) workers.delete(app);
    for (const [id, p] of pending) {
      clearTimeout(p.timer);
      pending.delete(id);
      p.resolve({ code: 502 });
    }
    log({ msg: "worker exited", app, code, signal });
  });
  const w = { proc, ready, pending };
  workers.set(app, w);
  log({ msg: "worker started", app, sandbox, pid: proc.pid });
  return w;
}

async function forward(proc: ChildProcess, msg: { call: number; path?: unknown; ticket?: unknown; body?: unknown }) {
  const reply = (status: number, text: string) => {
    if (proc.connected) proc.send({ call: msg.call, status, text });
  };
  const p = typeof msg.path === "string" ? msg.path : "";
  const body = JSON.stringify(msg.body ?? {});
  if (!PLATFORM_PATH.test(p) || p.includes("..") || typeof msg.ticket !== "string" || msg.ticket.length > 2048) {
    return reply(400, JSON.stringify({ error: "bad_platform_call" }));
  }
  if (body.length > MAX_CALL_BYTES) return reply(413, JSON.stringify({ error: "too_large" }));
  try {
    const res = await fetch(`${platformUrl}${p}`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-ratio-ticket": msg.ticket },
      body,
      signal: AbortSignal.timeout(9000),
    });
    reply(res.status, await res.text());
  } catch {
    reply(502, JSON.stringify({ error: "platform_unreachable" }));
  }
}

function log(data: Record<string, unknown>) {
  console.log(JSON.stringify({ level: "info", component: "runner", ...data }));
}

async function invoke(app: string, event: InvokeEvent, timeoutMs: number): Promise<{ code: number; reply?: InvokeReply }> {
  const live = workers.get(app);
  if (live && (live.proc.killed || live.proc.exitCode !== null || !live.proc.connected)) workers.delete(app);
  const w = workers.get(app) ?? spawnWorker(app);
  const readyOrTimeout = await Promise.race([w.ready.then(() => true), new Promise<boolean>((r) => setTimeout(() => r(false), 10_000))]);
  if (!readyOrTimeout) {
    w.proc.kill("SIGKILL");
    return { code: 502 };
  }
  const id = nextId++;
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      w.pending.delete(id);
      log({ msg: "invocation timed out, killing worker", app, timeoutMs });
      resolve({ code: 504 });
      w.proc.kill("SIGKILL");
    }, timeoutMs);
    w.pending.set(id, { resolve, timer });
    w.proc.send({ id, event }, (err) => {
      if (!err) return;
      clearTimeout(timer);
      w.pending.delete(id);
      resolve({ code: 502 });
    });
  });
}

async function readBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > 1024 * 1024) throw new Error("body too large");
    chunks.push(c as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

const server = createServer(async (req: IncomingMessage, res: ServerResponse) => {
  const m = req.url?.match(/^\/invoke\/([^/?]+)$/);
  if (req.method !== "POST" || !m) {
    res.writeHead(404).end();
    return;
  }
  const app = m[1];
  if (!SLUG.test(app) || !existsSync(path.join(appsDir, app, "manifest.json"))) {
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "unknown_function" }));
    return;
  }
  try {
    const event = JSON.parse(await readBody(req)) as InvokeEvent;
    const timeoutMs = Math.min(Number(req.headers["x-timeout-ms"] ?? 10_000) || 10_000, 60_000);
    const out = await invoke(app, event, timeoutMs);
    res.writeHead(out.code, { "content-type": "application/json" }).end(JSON.stringify(out.reply ?? { error: out.code === 504 ? "timeout" : "crashed" }));
  } catch (e) {
    res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ error: (e as Error).message }));
  }
});

const probe =
  sandbox === "macos"
    ? spawnSync("/usr/bin/sandbox-exec", ["-p", macProfile(), "/usr/bin/true"])
    : sandbox === "bwrap"
      ? spawnSync(bwrapPath!, [...bwrapArgs(here), process.execPath, "-e", "0"])
      : null;
if (probe && probe.status !== 0) {
  console.error(`sandbox probe failed: ${probe.stderr}`);
  process.exit(1);
}

server.listen(port, host, () => log({ msg: "local lambda runner listening", host, port, appsDir, sandbox }));
