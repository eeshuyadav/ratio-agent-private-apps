export interface BannerConfig {
  message: string;
  backgroundColor: string;
  textColor: string;
}

const COLOR = /^#[0-9a-fA-F]{6}$/;
const MID = /^[A-Za-z0-9]{1,64}$/;

export function parseConfig(raw: unknown): BannerConfig | null {
  if (!raw || typeof raw !== "object") return null;
  const c = raw as Record<string, unknown>;
  if (c.enabled !== true) return null;
  if (typeof c.message !== "string" || !c.message.trim()) return null;
  return {
    message: c.message.trim().slice(0, 200),
    backgroundColor: typeof c.backgroundColor === "string" && COLOR.test(c.backgroundColor) ? c.backgroundColor : "#111827",
    textColor: typeof c.textColor === "string" && COLOR.test(c.textColor) ? c.textColor : "#ffffff",
  };
}

export function configUrl(cdnBase: string, app: string, mid: string): string | null {
  if (!MID.test(mid)) return null;
  return `${cdnBase.replace(/\/+$/, "")}/${app}/${mid}/config.json`;
}

export function midFromScript(src: string | undefined, dataMid: string | undefined): string {
  if (dataMid) return dataMid;
  if (!src) return "";
  try {
    return new URL(src).searchParams.get("mid") ?? "";
  } catch {
    return "";
  }
}
