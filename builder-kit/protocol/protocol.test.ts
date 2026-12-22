import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { canonicalJson, planHash, releaseHash } from "./hash.ts";

const here = path.dirname(fileURLToPath(import.meta.url));
const schema = JSON.parse(readFileSync(path.join(here, "messages.schema.json"), "utf8"));
const defs = schema.$defs;

function check(node: any, value: any, at: string, errors: string[]) {
  if (node.$ref) return check(defs[node.$ref.split("/").pop()], value, at, errors);
  for (const sub of node.allOf ?? []) check(sub, value, at, errors);
  if ("const" in node && value !== node.const) errors.push(`${at} must be ${node.const}`);
  if (node.enum && !node.enum.includes(value)) errors.push(`${at} not in enum`);
  if (node.type === "object" || node.required || node.properties) {
    if (!value || typeof value !== "object" || Array.isArray(value)) return errors.push(`${at} must be an object`);
    for (const k of node.required ?? []) if (!(k in value)) errors.push(`${at}.${k} is required`);
    for (const [k, sub] of Object.entries<any>(node.properties ?? {})) if (k in value) check(sub, value[k], `${at}.${k}`, errors);
  }
  if (node.type === "array") {
    if (!Array.isArray(value)) return errors.push(`${at} must be an array`);
    if (node.minItems !== undefined && value.length < node.minItems) errors.push(`${at} needs ${node.minItems}+ items`);
    if (node.maxItems !== undefined && value.length > node.maxItems) errors.push(`${at} allows ${node.maxItems} items`);
    value.forEach((v, i) => node.items && check(node.items, v, `${at}[${i}]`, errors));
  }
  if (node.type === "string") {
    if (typeof value !== "string") return errors.push(`${at} must be a string`);
    if (node.maxLength !== undefined && value.length > node.maxLength) errors.push(`${at} too long`);
    if (node.pattern && !new RegExp(node.pattern).test(value)) errors.push(`${at} does not match ${node.pattern}`);
  }
  if (node.type === "integer" && !Number.isInteger(value)) errors.push(`${at} must be an integer`);
  if (node.type === "boolean" && typeof value !== "boolean") errors.push(`${at} must be a boolean`);
}

export function validateMessage(msg: any): string[] {
  const def = defs[msg?.type];
  if (!def) return [`unknown type ${msg?.type}`];
  const errors: string[] = [];
  check(def, msg, msg.type, errors);
  return errors;
}

const examples = readdirSync(path.join(here, "examples")).filter((f) => f.endsWith(".json"));

test("there is one example per message type", () => {
  const types = schema.oneOf.map((r: any) => r.$ref.split("/").pop()).sort();
  assert.deepEqual(examples.map((f) => f.replace(".json", "")).sort(), types);
});

for (const f of examples) {
  test(`example ${f} matches the schema`, () => {
    const msg = JSON.parse(readFileSync(path.join(here, "examples", f), "utf8"));
    assert.deepEqual(validateMessage(msg), []);
  });
}

test("a question with one option is rejected", () => {
  const msg = JSON.parse(readFileSync(path.join(here, "examples", "question.json"), "utf8"));
  msg.options = msg.options.slice(0, 1);
  assert.ok(validateMessage(msg).some((e) => e.includes("options")));
});

test("the plan card example carries the hash of its card", () => {
  const msg = JSON.parse(readFileSync(path.join(here, "examples", "plan_card.json"), "utf8"));
  assert.equal(msg.plan_hash, planHash(msg.card));
  msg.card.merchant_controls[0].default = 15;
  assert.notEqual(msg.plan_hash, planHash(msg.card), "any edit closes the gate");
});

test("canonical JSON ignores key order", () => {
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
  const r = { plan_hash: "a", manifest_sha256: "b", bundle_sha256: "c", test_report_id: "d" };
  assert.equal(releaseHash(r), releaseHash({ test_report_id: "d", bundle_sha256: "c", manifest_sha256: "b", plan_hash: "a" }));
});
