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
const platformPort = new URL(platformUrl).port || "80";
const useSandbox = process.env.RUNNER_SANDBOX !== "off" && process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const SLUG = /^[a-z][a-z0-9-]{1,30}$/;

function sandboxProfile(): string {
  const home = os.homedir();
  const denyRead = [path.join(runtimeDir, ".local", "secrets"), path.resolve(runtimeDir, "../.env"), path.join(home, ".ssh"), path.join(home, ".aws"), path.join(home, ".config"), path.join(home, ".claude")];
  return [
    "(version 1)",
    "(allow default)",
    "(deny network-outbound)",
    `(allow network-outbound (remote ip "localhost:${platformPort}"))`,
    "(allow network-outbound (remote unix-socket))",
    "(deny network-bind)",
    ...denyRead.map((p) => `(deny file-read* (subpath "${p}"))`),
  ].join("\n");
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
  const env = { PLATFORM_URL: platformUrl, NODE_ENV: "production" };
  const proc = useSandbox
    ? spawn("/usr/bin/sandbox-exec", ["-p", sandboxProfile(), node, ...args], { env, stdio: ["ignore", "inherit", "inherit", "ipc"] })
    : spawn(node, args, { env, stdio: ["ignore", "inherit", "inherit", "ipc"] });
  const pending = new Map<number, Pending>();
  let markReady: () => void = () => {};
  const ready = new Promise<void>((r) => (markReady = r));
  proc.on("message", (msg: any) => {
    if (msg?.ready) return markReady();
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
  log({ msg: "worker started", app, sandbox: useSandbox, pid: proc.pid });
  return w;
}

function log(data: Record<string, unknown>) {
  console.log(JSON.stringify({ level: "info", component: "runner", ...data }));
}

async function invoke(app: string, event: InvokeEvent, timeoutMs: number): Promise<{ code: number; reply?: InvokeReply }> {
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
    w.proc.send({ id, event });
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

if (useSandbox) {
  const probe = spawnSync("/usr/bin/sandbox-exec", ["-p", sandboxProfile(), "/usr/bin/true"]);
  if (probe.status !== 0) {
    console.error(`sandbox profile rejected: ${probe.stderr}`);
    process.exit(1);
  }
}

server.listen(port, "127.0.0.1", () => log({ msg: "local lambda runner listening", port, appsDir, sandbox: useSandbox }));
