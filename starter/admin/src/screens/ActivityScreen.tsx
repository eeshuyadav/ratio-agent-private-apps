import { Alert, Card, SecondaryButton, Space, Spin, Statistic, Typography } from "@primathonos/orion";
import { useState } from "react";
import { api } from "../api.ts";
import { useLoad } from "../useLoad.ts";

const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "Never");

export function ActivityScreen() {
  const stats = useLoad(api.getStats);
  const [starting, setStarting] = useState(false);
  const [notice, setNotice] = useState<{ type: "success" | "error"; text: string } | null>(null);

  const runJob = async () => {
    setStarting(true);
    setNotice(null);
    try {
      await api.startExampleJob();
      setNotice({ type: "success", text: "Job queued. Refresh in a moment to see it run." });
      setTimeout(stats.reload, 1500);
    } catch (e) {
      setNotice({ type: "error", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setStarting(false);
    }
  };

  if (stats.loading && !stats.data) return <Spin size="large" />;
  if (stats.error && !stats.data) {
    return (
      <Alert
        type="error"
        showIcon
        message="Could not load activity"
        description={stats.error}
        action={<SecondaryButton onClick={stats.reload}>Retry</SecondaryButton>}
      />
    );
  }
  if (!stats.data) return null;

  return (
    <Card title="Activity" extra={<SecondaryButton onClick={stats.reload}>Refresh</SecondaryButton>}>
      <Space direction="vertical" size="middle" style={{ display: "flex" }}>
        <Statistic title="Orders counted" value={stats.data.orders} />
        <Typography.Text>Last order: {when(stats.data.lastOrderAt)}</Typography.Text>
        <Typography.Text>Last job run: {when(stats.data.lastJobAt)}</Typography.Text>
        <Typography.Text>Last daily run: {when(stats.data.lastCronAt)}</Typography.Text>
        {notice && <Alert type={notice.type} showIcon message={notice.text} />}
        <div>
          <SecondaryButton loading={starting} onClick={runJob}>
            Run example job
          </SecondaryButton>
        </div>
      </Space>
    </Card>
  );
}
