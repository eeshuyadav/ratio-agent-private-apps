import { readFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createHandler } from "./shim.ts";
import type { InvokeEvent, Manifest } from "./types.ts";

const appDir = process.argv[2];
if (!appDir || !process.send) process.exit(2);
const manifest = JSON.parse(readFileSync(path.join(appDir, "manifest.json"), "utf8")) as Manifest;
const mod = (await import(pathToFileURL(path.join(appDir, "app.ts")).href)) as Record<string, unknown>;
const handle = createHandler(mod, manifest, process.env.PLATFORM_URL ?? "http://127.0.0.1:4100");

process.on("message", async (msg: { id: number; event: InvokeEvent }) => {
  const reply = await handle(msg.event);
  process.send?.({ id: msg.id, reply });
});
process.send({ ready: true });
