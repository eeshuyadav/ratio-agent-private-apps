import { Layout, Result, Tabs, Typography } from "@primathonos/orion";
import { useEffect, useState } from "react";
import { MOCK } from "./api.ts";
import { SCREENS } from "./screens/index.ts";
import { listenForSession, readSession } from "./session.ts";

export function App() {
  const [token, setToken] = useState<string | null>(() => (MOCK ? "mock" : readSession()));

  useEffect(() => (MOCK ? undefined : listenForSession(setToken)), []);

  if (!token) {
    return (
      <Layout style={{ minHeight: "100vh", alignItems: "center", justifyContent: "center", background: "#fafafa" }}>
        <Result status="403" title="No dashboard session" subTitle="Open this app from your GoKwik merchant dashboard." />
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
