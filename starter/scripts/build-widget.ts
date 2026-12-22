import { readFileSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { build } from "esbuild";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const manifest = JSON.parse(readFileSync(path.join(root, "manifest.json"), "utf8")) as { slug: string };
const cdnBase = process.env.WIDGET_CDN_BASE ?? "http://127.0.0.1:8080/cdn";
const outfile = path.join(root, "widget/dist/widget.js");
const MAX_BYTES = 8 * 1024;

await build({
  entryPoints: [path.join(root, "widget/src/widget.ts")],
  bundle: true,
  minify: true,
  format: "iife",
  target: "es2018",
  outfile,
  define: { __APP_SLUG__: JSON.stringify(manifest.slug), __CDN_BASE__: JSON.stringify(cdnBase) },
  logLevel: "warning",
});

const bytes = statSync(outfile).size;
console.log(`widget/dist/widget.js ${bytes} bytes, config from ${cdnBase}/${manifest.slug}/<mid>/config.json`);
if (bytes > MAX_BYTES) {
  console.error(`widget is above ${MAX_BYTES} bytes`);
  process.exit(1);
}
