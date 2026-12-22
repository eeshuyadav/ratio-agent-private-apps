import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import type { Transport } from "./ctx.ts";
import { createHandler } from "./shim.ts";
import type { InvokeEvent, Manifest } from "./types.ts";

const appDir = process.argv[2];
if (!appDir || !process.send) process.exit(2);
const send = process.send.bind(process);
const manifest = JSON.parse(readFileSync(path.join(appDir, "manifest.json"), "utf8")) as Manifest;
const mod = (await import(pathToFileURL(path.join(appDir, "app.ts")).href)) as Record<string, unknown>;

const calls = new Map<number, (r: { status: number; text: string }) => void>();
let nextCall = 1;
const ipcTransport: Transport = (p, ticket, body) =>
  new Promise((resolve) => {
    const call = nextCall++;
    const timer = setTimeout(() => {
      calls.delete(call);
      resolve({ status: 504, text: JSON.stringify({ error: "platform_timeout" }) });
    }, 9500);
    calls.set(call, (r) => {
      clearTimeout(timer);
      resolve(r);
    });
    send({ call, path: p, ticket, body: body ?? {} });
  });

const handle = createHandler(mod, manifest, ipcTransport);

process.on("message", async (msg: { id?: number; event?: InvokeEvent; call?: number; status?: number; text?: string }) => {
  if (typeof msg?.call === "number") {
    const done = calls.get(msg.call);
    calls.delete(msg.call);
    done?.({ status: msg.status ?? 502, text: msg.text ?? "" });
    return;
  }
  if (typeof msg?.id !== "number" || !msg.event) return;
  const reply = await handle(msg.event);
  send({ id: msg.id, reply });
});
send({ ready: true });
