import assert from "node:assert/strict";
import path from "node:path";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { checkApp, RULES, topicProblem, validTemplate } from "../run.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const runtimeApps = path.resolve(here, "../../../runtime/apps");
const fixtures = path.join(here, "fixtures");
const blocking = (r: ReturnType<typeof checkApp>) => r.findings.filter((f) => f.blocking).map((f) => f.rule);

test("promobar passes every rule the runtime enforces today", () => {
  const r = checkApp(path.join(runtimeApps, "promobar"));
  assert.equal(r.ok, true, JSON.stringify(r.findings, null, 2));
  assert.deepEqual(blocking(r), []);
});

test("promobar fails target mode only on the undeclared settings block", () => {
  const r = checkApp(path.join(runtimeApps, "promobar"), { mode: "target" });
  assert.equal(r.ok, false);
  assert.deepEqual([...new Set(blocking(r))].sort(), ["settings.declared"]);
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
  assert.ok(validTemplate("rule#{ruleId}"));
  assert.ok(!validTemplate("RULE#{mid}"));
  assert.ok(!validTemplate("{a}{b}"));
  assert.ok(!validTemplate("V#{v}"));
  assert.ok(!validTemplate("RULE#{rule id}"));
  assert.ok(!validTemplate(""));
});

test("every rule id used by the checker is listed in rules.json with a fix", () => {
  for (const r of RULES.rules) {
    assert.ok(r.fix.length > 0, r.id);
    assert.ok(["now", "target"].includes(r.status), r.id);
  }
});

test("the starter passes now mode with only target findings", () => {
  const r = checkApp(path.resolve(here, "../../../starter"));
  assert.equal(r.ok, true, JSON.stringify(r.findings, null, 2));
  assert.deepEqual([...new Set(r.findings.map((f) => f.rule))].sort(), ["settings.declared"]);
  assert.ok(r.findings.every((f) => !f.file || !/^(admin|widget|scripts|test|platform)\//.test(f.file)));
});

test("backend code may not import admin, widget, scripts or test code", () => {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "kit-")), "tiny");
  mkdirSync(path.join(dir, "admin"), { recursive: true });
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ slug: "tiny", name: "Tiny", routes: {} }));
  writeFileSync(path.join(dir, "admin", "helper.ts"), "export const x = fetch;\n");
  writeFileSync(path.join(dir, "app.ts"), 'import { x } from "./admin/helper.ts";\nexport const y = x;\n');
  const r = checkApp(dir);
  assert.ok(r.findings.some((f) => f.rule === "imports.scope" && f.message.includes("not backend code")));
  assert.ok(!r.findings.some((f) => f.rule === "code.globals"));
});

function tinyApp(manifest: object): string {
  const dir = path.join(mkdtempSync(path.join(tmpdir(), "kit-")), "tiny");
  mkdirSync(dir, { recursive: true });
  writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ slug: "tiny", name: "Tiny", routes: {}, ...manifest }));
  writeFileSync(path.join(dir, "app.ts"), "export async function onOrder() {}\n");
  return dir;
}

test("unknown scopes in a manifest are rejected", () => {
  const r = checkApp(tinyApp({ scopes: ["read_orders", "read_inventory", "write_inventory", "read_fulfillments", "read_returns"] }));
  const unknown = r.findings.filter((f) => f.rule === "scopes.known");
  assert.equal(r.ok, false);
  assert.deepEqual(unknown.map((f) => f.message.match(/"(.+?)"/)?.[1]).sort(), ["read_fulfillments", "read_inventory", "read_returns", "write_inventory"]);
  assert.ok(unknown.every((f) => f.blocking));
});

test("every verified scope passes the scope check", () => {
  const r = checkApp(tinyApp({ scopes: RULES.ratioScopes }));
  assert.ok(!r.findings.some((f) => f.rule === "scopes.known" || f.rule === "scopes.declared"), JSON.stringify(r.findings));
  for (const gone of ["read_inventory", "write_inventory", "read_fulfillments", "read_returns"]) assert.ok(!RULES.ratioScopes.includes(gone), gone);
});

test("webhook topics: slash form passes, dot form, catalog-only and unofficial topics warn", () => {
  assert.equal(topicProblem("orders/create"), null);
  assert.match(topicProblem("order.created") ?? "", /dot form/);
  assert.match(topicProblem("customers/create") ?? "", /may not be delivered/);
  assert.match(topicProblem("app/uninstalled") ?? "", /not in the official topic list/);
  assert.match(topicProblem("checkouts/create") ?? "", /not a verified/);
  const r = checkApp(tinyApp({ webhooks: { "orders/create": "onOrder", "customers/update": "onOrder" } }));
  const topics = r.findings.filter((f) => f.rule === "webhooks.topic");
  assert.equal(topics.length, 1);
  assert.equal(topics[0].blocking, false);
});

test("topics that are not resource/action are rejected", () => {
  const r = checkApp(tinyApp({ webhooks: { "order.created": "onOrder", "Orders/Create": "onOrder", "orders/create/x": "onOrder", "orders/": "onOrder", "orders/create": "onOrder" } }));
  const bad = r.findings.filter((f) => f.rule === "webhooks.format");
  assert.equal(bad.length, 4);
  assert.ok(bad.every((f) => f.blocking));
  assert.equal(r.ok, false);
});

test("a tables block is rejected and data may hold only entities", () => {
  const r = checkApp(tinyApp({ tables: ["notes"], data: { tier: "starter", entities: { Note: { pk: "NOTE#{id}", sk: "META", ttlDays: 4000 } } } }));
  const msgs = r.findings.filter((f) => f.rule.startsWith("data.")).map((f) => f.message).join("\n");
  assert.match(msgs, /tables block/);
  assert.match(msgs, /unknown keys tier/);
  assert.match(msgs, /ttlDays must be 1 to 3650/);
});
