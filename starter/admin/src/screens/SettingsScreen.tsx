import { Alert, Card, Input, PrimaryButton, SecondaryButton, Space, Spin, Switch, Typography } from "@primathonos/orion";
import { useEffect, useState } from "react";
import { type FieldErrors, MESSAGE_MAX, type SettingsInput, validateSettings } from "../../../src/settings.ts";
import { api } from "../api.ts";
import { BannerPreview } from "../components/BannerPreview.tsx";
import { Field } from "../components/Field.tsx";
import { useLoad } from "../useLoad.ts";

export function SettingsScreen() {
  const settings = useLoad(api.getSettings);
  const [form, setForm] = useState<SettingsInput | null>(null);
  const [errors, setErrors] = useState<FieldErrors>({});
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => {
    if (!settings.data) return;
    const { v: _v, ...input } = settings.data;
    setForm(input);
  }, [settings.data]);

  if (settings.loading && !form) return <Spin size="large" />;
  if (settings.error && !form) {
    return (
      <Alert
        type="error"
        showIcon
        message="Could not load settings"
        description={settings.error}
        action={<SecondaryButton onClick={settings.reload}>Retry</SecondaryButton>}
      />
    );
  }
  if (!form) return null;

  const set = <K extends keyof SettingsInput>(key: K, value: SettingsInput[K]) => {
    setForm({ ...form, [key]: value });
    setErrors({ ...errors, [key]: undefined });
    setSaved(false);
  };

  const onSave = async () => {
    setSaveError(null);
    setSaved(false);
    const result = validateSettings(form);
    if (!result.ok) {
      setErrors(result.errors);
      return;
    }
    setSaving(true);
    try {
      await api.saveSettings(form);
      setSaved(true);
    } catch (e) {
      setSaveError(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Card title="Banner">
      <Space direction="vertical" size="middle" style={{ display: "flex" }}>
        <Field label="Show the banner on the storefront" error={errors.enabled}>
          <div>
            <Switch checked={form.enabled} onChange={(checked) => set("enabled", checked)} />
          </div>
        </Field>
        <Field label="Message" error={errors.message} hint={`${form.message.length}/${MESSAGE_MAX}`}>
          <Input
            value={form.message}
            maxLength={MESSAGE_MAX}
            status={errors.message ? "error" : undefined}
            onChange={(e) => set("message", e.target.value)}
          />
        </Field>
        <Field label="Background colour" error={errors.backgroundColor}>
          <Input
            value={form.backgroundColor}
            status={errors.backgroundColor ? "error" : undefined}
            onChange={(e) => set("backgroundColor", e.target.value)}
            style={{ maxWidth: 160 }}
          />
        </Field>
        <Field label="Text colour" error={errors.textColor}>
          <Input
            value={form.textColor}
            status={errors.textColor ? "error" : undefined}
            onChange={(e) => set("textColor", e.target.value)}
            style={{ maxWidth: 160 }}
          />
        </Field>
        <Typography.Text type="secondary">Preview</Typography.Text>
        <BannerPreview settings={form} />
        {saveError && <Alert type="error" showIcon message="Could not save" description={saveError} />}
        {saved && <Alert type="success" showIcon message="Settings saved. The storefront banner updates within a minute." />}
        <div>
          <PrimaryButton loading={saving} onClick={onSave}>
            Save
          </PrimaryButton>
        </div>
      </Space>
    </Card>
  );
}
