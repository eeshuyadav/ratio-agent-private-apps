import assert from "node:assert/strict";
import { test } from "node:test";
import { DEFAULT_SETTINGS, MESSAGE_MAX, SETTINGS_VERSION, toStorefrontConfig, validateSettings } from "../src/settings.ts";
import { latestVersion } from "../src/shapes.ts";

const good = { enabled: true, message: "  Diwali sale  ", backgroundColor: "#ff9900", textColor: "#000000" };

test("defaults are valid and on the latest shape version", () => {
  assert.equal(validateSettings(DEFAULT_SETTINGS).ok, true);
  assert.equal(SETTINGS_VERSION, latestVersion("Settings"));
  assert.equal(DEFAULT_SETTINGS.v, SETTINGS_VERSION);
});

test("valid input is trimmed and stamped with the shape version", () => {
  const r = validateSettings(good);
  assert.ok(r.ok);
  assert.deepEqual(r.value, { ...good, message: "Diwali sale", v: SETTINGS_VERSION });
});

test("every bad field gets its own error", () => {
  const r = validateSettings({ enabled: "yes", message: "", backgroundColor: "red", textColor: "#12345" });
  assert.ok(!r.ok);
  assert.deepEqual(Object.keys(r.errors).sort(), ["backgroundColor", "enabled", "message", "textColor"]);
  assert.equal(validateSettings({ ...good, message: "x".repeat(MESSAGE_MAX + 1) }).ok, false);
  assert.equal(validateSettings(null).ok, false);
  assert.equal(validateSettings([good]).ok, false);
});

test("storefront config holds only shopper-facing fields", () => {
  assert.deepEqual(Object.keys(toStorefrontConfig(DEFAULT_SETTINGS)).sort(), ["backgroundColor", "enabled", "message", "textColor", "v"]);
});
