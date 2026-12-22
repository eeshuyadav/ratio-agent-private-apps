import { Typography } from "@primathonos/orion";
import type { ReactNode } from "react";

export function Field({ label, error, hint, children }: { label: string; error?: string; hint?: string; children: ReactNode }) {
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
      <Typography.Text strong>{label}</Typography.Text>
      {children}
      {error ? <Typography.Text type="danger">{error}</Typography.Text> : hint ? <Typography.Text type="secondary">{hint}</Typography.Text> : null}
    </div>
  );
}
