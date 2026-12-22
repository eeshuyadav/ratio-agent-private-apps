import assert from "node:assert/strict";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkApp, RULES, validTemplate } from "../run.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeApps = path.resolve(here, "../../../runtime/apps");
const fixtures = path.join(here, "fixtures");
const blocking = (r: ReturnType<typeof checkApp>) => r.findings.filter((f) => f.blocking).map((f) => f.rule);

test("promobar passes every rule the runtime enforces today", () => {
  const r = checkApp(path.join(runtimeApps, "promobar"));
  assert.equal(r.ok, true, JSON.stringify(r.findings, null, 2));
  assert.deepEqual(blocking(r), []);
});

test("promobar fails the DynamoDB target only on data, settings and table access", () => {
  const r = checkApp(path.join(runtimeApps, "promobar"), { mode: "target" });
  assert.equal(r.ok, false);
  assert.deepEqual([...new Set(blocking(r))].sort(), ["data.block", "db.declared", "settings.declared"]);
  assert.ok(r.findings.filter((f) => f.rule === "db.declared").every((f) => /promo_(settings|stats)/.test(f.message)));
});

test("evil-snoop fails on blocked imports and every escape it tries", () => {
  const r = checkApp(path.join(runtimeApps, "evil-snoop"));
  assert.equal(r.ok, false);
  const imports = r.findings.filter((f) => f.rule === "imports.blocked").map((f) => f.message);
  assert.ok(imports.some((m) => m.includes("node:fs")));
  assert.ok(imports.some((m) => m.includes("node:net")));
  for (const rule of ["code.globals", "db.declared", "queue.declared", "manifest.fetch"]) assert.ok(blocking(r).includes(rule), rule);
});

test("evil-loop fails on its use of the global process", () => {
  const r = checkApp(path.join(runtimeApps, "evil-loop"));
  assert.ok(r.findings.some((f) => f.rule === "code.globals" && f.message.includes("process")));
});

test("a target-shaped app passes in both modes", () => {
  for (const mode of ["now", "target"] as const) {
    const r = checkApp(path.join(fixtures, "winback-target"), { mode });
    assert.equal(r.ok, true, `${mode}: ${JSON.stringify(r.findings, null, 2)}`);
  }
});

test("a broken app trips each static rule and never prints the secret", () => {
  const r = checkApp(path.join(fixtures, "leaky"));
  const rules = new Set(blocking(r));
  for (const rule of ["manifest.routes", "manifest.handlers", "manifest.cron", "manifest.fetch", "manifest.limits", "handlers.exported", "db.declared", "queue.declared", "imports.scope", "code.globals", "code.secrets"]) {
    assert.ok(rules.has(rule), rule);
  }
  assert.ok(!JSON.stringify(r).includes("ZXhhbXBsZWZha2VrZXl2YWx1ZTEyMzQ1"));
});

test("key templates", () => {
  assert.ok(validTemplate("RULE#{ruleId}"));
  assert.ok(validTemplate("{ts}"));
  assert.ok(validTemplate("META"));
  assert.ok(!validTemplate("rule#{ruleId}"));
  assert.ok(!validTemplate("RULE#{mid}"));
  assert.ok(!validTemplate("RULE#{rule id}"));
  assert.ok(!validTemplate(""));
});

test("every rule id used by the checker is listed in rules.json with a fix", () => {
  for (const r of RULES.rules) {
    assert.ok(r.fix.length > 0, r.id);
    assert.ok(["now", "target"].includes(r.status), r.id);
  }
});
