export const SETTINGS_VERSION = 1;

export interface Settings {
  v: number;
  enabled: boolean;
  message: string;
  backgroundColor: string;
  textColor: string;
}

export type SettingsInput = Omit<Settings, "v">;

export interface StorefrontConfig {
  v: number;
  enabled: boolean;
  message: string;
  backgroundColor: string;
  textColor: string;
}

export const DEFAULT_SETTINGS: Settings = {
  v: SETTINGS_VERSION,
  enabled: false,
  message: "Free shipping on orders above Rs 999",
  backgroundColor: "#111827",
  textColor: "#ffffff",
};

export const MESSAGE_MAX = 120;

const COLOR = /^#[0-9a-fA-F]{6}$/;

export type FieldErrors = Partial<Record<keyof SettingsInput, string>>;

export type Validation = { ok: true; value: Settings } | { ok: false; errors: FieldErrors };

export function validateSettings(input: unknown): Validation {
  if (!input || typeof input !== "object" || Array.isArray(input)) {
    return { ok: false, errors: { message: "settings must be an object" } };
  }
  const raw = input as Record<string, unknown>;
  const errors: FieldErrors = {};

  if (typeof raw.enabled !== "boolean") errors.enabled = "enabled must be true or false";

  const message = typeof raw.message === "string" ? raw.message.trim() : "";
  if (!message || message.length > MESSAGE_MAX) errors.message = `message must be 1 to ${MESSAGE_MAX} characters`;

  const backgroundColor = typeof raw.backgroundColor === "string" ? raw.backgroundColor : "";
  if (!COLOR.test(backgroundColor)) errors.backgroundColor = "background colour must look like #1a2b3c";

  const textColor = typeof raw.textColor === "string" ? raw.textColor : "";
  if (!COLOR.test(textColor)) errors.textColor = "text colour must look like #1a2b3c";

  if (Object.keys(errors).length > 0) return { ok: false, errors };
  return {
    ok: true,
    value: { v: SETTINGS_VERSION, enabled: raw.enabled === true, message, backgroundColor, textColor },
  };
}

export function toStorefrontConfig(s: Settings): StorefrontConfig {
  return { v: s.v, enabled: s.enabled, message: s.message, backgroundColor: s.backgroundColor, textColor: s.textColor };
}
