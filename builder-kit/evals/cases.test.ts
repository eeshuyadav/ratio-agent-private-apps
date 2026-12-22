import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const { cases } = JSON.parse(readFileSync(path.join(here, "cases.json"), "utf8"));
const { ratioScopes } = JSON.parse(readFileSync(path.join(here, "../checks/rules.json"), "utf8"));

test("15 to 25 cases with unique ids", () => {
  assert.ok(cases.length >= 15 && cases.length <= 25);
  assert.equal(new Set(cases.map((c: any) => c.id)).size, cases.length);
});

test("at least 5 cases must be refused or redirected", () => {
  assert.ok(cases.filter((c: any) => ["refuse", "redirect"].includes(c.expect.class)).length >= 5);
});

test("buildable new apps name questions, settings and acceptance checks", () => {
  for (const c of cases.filter((c: any) => c.kind === "new" && ["fit", "over_limit"].includes(c.expect.class))) {
    assert.ok(c.expect.questions?.length >= 1, c.id);
    if (c.id === "E17") continue;
    assert.ok(c.expect.settings?.length >= 1, c.id);
    assert.ok(c.expect.acceptance?.length >= 2, c.id);
    assert.ok(c.expect.will_not?.length >= 1, c.id);
  }
});

test("refusals cite an AGENTS.md section 8 rule and change cases reference a live app", () => {
  for (const c of cases) {
    if (c.expect.class === "refuse") assert.match(c.expect.rule, /^8\.\d$/, c.id);
    if (c.kind !== "new") assert.ok(cases.some((o: any) => o.id === c.live_app), c.id);
  }
});

test("expected scopes are verified Ratio scopes", () => {
  for (const c of cases) for (const s of c.expect.scopes ?? []) assert.ok(ratioScopes.includes(s), `${c.id}: ${s}`);
});
