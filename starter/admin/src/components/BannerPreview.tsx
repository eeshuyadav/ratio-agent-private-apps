import type { SettingsInput } from "../../../src/settings.ts";

export function BannerPreview({ settings }: { settings: SettingsInput }) {
  return (
    <div
      style={{
        background: settings.backgroundColor,
        color: settings.textColor,
        padding: "10px 16px",
        textAlign: "center",
        borderRadius: 6,
        opacity: settings.enabled ? 1 : 0.5,
        fontSize: 14,
      }}
    >
      {settings.message || " "}
    </div>
  );
}
