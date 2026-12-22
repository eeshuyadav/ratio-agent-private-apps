import { type BannerConfig, configUrl, midFromScript, parseConfig } from "./config.ts";

declare const __APP_SLUG__: string;
declare const __CDN_BASE__: string;

const ROOT_ID = `${__APP_SLUG__}-banner`;

function render(config: BannerConfig) {
  const el = document.createElement("div");
  el.id = ROOT_ID;
  el.setAttribute("role", "region");
  el.setAttribute("aria-label", "Announcement");
  el.textContent = config.message;
  Object.assign(el.style, {
    background: config.backgroundColor,
    color: config.textColor,
    padding: "10px 16px",
    textAlign: "center",
    font: "14px/1.4 -apple-system, BlinkMacSystemFont, sans-serif",
  });
  document.body.prepend(el);
}

async function run(script: HTMLScriptElement | null) {
  try {
    if (document.getElementById(ROOT_ID)) return;
    const mid = midFromScript(script?.src, script?.dataset.mid);
    const url = script?.dataset.configUrl ?? configUrl(script?.dataset.cdn ?? __CDN_BASE__, __APP_SLUG__, mid);
    if (!url) return;
    const res = await fetch(url, { credentials: "omit" });
    if (!res.ok) return;
    const config = parseConfig(await res.json());
    if (config) render(config);
  } catch {}
}

const current = document.currentScript as HTMLScriptElement | null;
if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", () => run(current));
else run(current);
