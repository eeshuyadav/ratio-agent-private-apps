import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { OUTPUT_KINDS, validate } from "../../contract/src/index.ts";
import { canonicalJson, planHash, versionHash } from "./hash.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const contractSchemas = path.resolve(here, "../../contract/schema");
const read = (p: string) => JSON.parse(readFileSync(p, "utf8"));
const messages = read(path.join(here, "messages.schema.json"));
const state = read(path.join(here, "state.schema.json"));
const checkOutput = (msg: unknown) => validate(messages, msg, { $ref: "#/$defs/BuilderOutput" });

for (const f of ["messages.schema.json", "turn-input.schema.json", "state.schema.json", "backend-events.schema.json"]) {
  test(`${f} is the same as contract/schema/${f}`, () => {
    assert.equal(readFileSync(path.join(here, f), "utf8"), readFileSync(path.join(contractSchemas, f), "utf8"), "copy contract/schema into builder-kit/protocol");
  });
}

const examples = readdirSync(path.join(here, "examples")).filter((f) => f.endsWith(".json"));

test("there is one example per message kind the builder sends", () => {
  assert.deepEqual(examples.map((f) => f.replace(".json", "")).sort(), [...OUTPUT_KINDS].sort());
});

for (const f of examples) {
  test(`example ${f} matches the shared schema`, () => {
    const msg = read(path.join(here, "examples", f));
    assert.equal(msg.kind, f.replace(".json", ""));
    assert.deepEqual(checkOutput(msg), []);
  });
}

test("a question with one option is rejected", () => {
  const msg = read(path.join(here, "examples", "question.json"));
  msg.options = msg.options.slice(0, 1);
  assert.ok(checkOutput(msg).length > 0);
});

test("the plan card example carries the hash of its card, and any edit changes it", () => {
  const msg = read(path.join(here, "examples", "plan_card.json"));
  assert.equal(msg.planHash, planHash(msg));
  msg.merchantControls[0] = "Discount percent (default 15)";
  assert.notEqual(msg.planHash, planHash(msg), "any edit closes the gate");
});

test("the plan hash covers the title, the acceptance items and the requested scopes", () => {
  const msg = read(path.join(here, "examples", "plan_card.json"));
  assert.notEqual(planHash({ ...msg, title: "Something else" }), msg.planHash);
  assert.notEqual(planHash({ ...msg, scopes: [...msg.scopes, "write_orders"] }), msg.planHash);
  assert.notEqual(planHash({ ...msg, acceptance: msg.acceptance.slice(1) }), msg.planHash);
});

test("a problem without a code is rejected", () => {
  const { code: _code, ...msg } = read(path.join(here, "examples", "problem.json"));
  assert.ok(checkOutput(msg).length > 0);
});

test("canonical JSON ignores key order", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  const v = { planHash: "a", version: "1.0.0", manifestSha256: "b", bundleSha256: "c" };
  assert.equal(versionHash(v), versionHash({ bundleSha256: "c", manifestSha256: "b", version: "1.0.0", planHash: "a" }));
});

test("the STATE.json example in state.md matches the shared schema", () => {
  const md = readFileSync(path.join(here, "state.md"), "utf8");
  const block = /```json\n([\s\S]*?)\n```/.exec(md);
  assert.ok(block);
  assert.deepEqual(validate(state, JSON.parse(block[1])), []);
});
