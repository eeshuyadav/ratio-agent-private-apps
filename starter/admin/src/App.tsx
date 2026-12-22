import { Layout, Result, Spin, Tabs, Typography } from "@primathonos/orion";
import { useEffect, useState } from "react";
import { MOCK } from "./api.ts";
import { SCREENS } from "./screens/index.ts";
import { type SessionState, startSession } from "./session.ts";

const REFUSALS: Record<string, string> = {
  signed_out: "Your dashboard session has ended. Sign in again and reopen this app.",
  no_access: "Your account does not have access to this app.",
  not_installed: "This app is not installed on this store.",
  not_embedded: "Open this app from your GoKwik merchant dashboard.",
};

export function App() {
  const [session, setSession] = useState<SessionState>({ status: "waiting" });

  useEffect(() => startSession(setSession), []);

  if (session.status === "waiting") {
    return (
      <Layout style={{ minHeight: "100vh", alignItems: "center", justifyContent: "center", background: "#fafafa" }}>
        <Spin />
      </Layout>
    );
  }

  if (session.status === "error") {
    return (
      <Layout style={{ minHeight: "100vh", alignItems: "center", justifyContent: "center", background: "#fafafa" }}>
        <Result status="403" title="No dashboard session" subTitle={REFUSALS[session.reason] ?? "Could not start a dashboard session. Reload the page and try again."} />
      </Layout>
    );
  }

  return (
    <Layout style={{ minHeight: "100vh", background: "#fafafa" }}>
      <Layout.Content>
        <div className="container">
          <Typography.Title level={4} style={{ marginTop: 0 }}>
            {import.meta.env.VITE_APP_NAME}
            {MOCK ? " (mock data)" : ""}
          </Typography.Title>
          <Tabs items={SCREENS.map((s) => ({ key: s.key, label: s.label, children: <s.component /> }))} />
        </div>
      </Layout.Content>
    </Layout>
  );
}
