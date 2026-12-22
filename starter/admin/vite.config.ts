import { readFileSync } from "node:fs";
import { defineConfig } from "vite";

const manifest = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8")) as { slug: string; name: string };
const gateway = process.env.GATEWAY_URL ?? "http://127.0.0.1:4000";

export default defineConfig({
  base: "./",
  define: {
    "import.meta.env.VITE_APP_SLUG": JSON.stringify(manifest.slug),
    "import.meta.env.VITE_APP_NAME": JSON.stringify(manifest.name),
  },
  esbuild: { jsx: "automatic" },
  build: {
    outDir: "dist",
    emptyOutDir: true,
    chunkSizeWarningLimit: 2048,
    rollupOptions: {
      onwarn(warning, warn) {
        if (warning.code !== "MODULE_LEVEL_DIRECTIVE") warn(warning);
      },
    },
  },
  server: {
    port: 5173,
    proxy: {
      "/gateway": { target: gateway, changeOrigin: true, rewrite: (p) => p.replace(/^\/gateway/, "") },
    },
  },
});
