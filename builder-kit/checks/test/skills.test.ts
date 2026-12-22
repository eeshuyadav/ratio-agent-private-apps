import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const skillsDir = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "skills");
const EXPECTED = ["builder", "change-request", "debugger", "discovery", "intake", "plan-writer", "publisher", "reviewer", "tester"];

function frontmatter(text: string): Record<string, string> {
  const m = /^---\n([\s\S]*?)\n---\n/.exec(text);
  assert.ok(m, "frontmatter block");
  const out: Record<string, string> = {};
  for (const line of (m[1] as string).split("\n")) {
    const i = line.indexOf(":");
    if (i > 0) out[line.slice(0, i).trim()] = line.slice(i + 1).trim();
  }
  return out;
}

test("the kit ships exactly the nine skills the runner allows", () => {
  assert.deepEqual(readdirSync(skillsDir).sort(), EXPECTED);
});

test("every SKILL.md has a name matching its folder and a what-and-when description under 1024 chars", () => {
  for (const name of EXPECTED) {
    const fm = frontmatter(readFileSync(path.join(skillsDir, name, "SKILL.md"), "utf8"));
    assert.equal(fm.name, name);
    assert.match(fm.name ?? "", /^[a-z][a-z0-9-]{0,63}$/);
    const d = fm.description ?? "";
    assert.ok(d.length >= 80 && d.length <= 1024, `${name} description length ${d.length}`);
    assert.match(d, /\bUse (when|after|at)\b/, `${name} description says when to use it`);
    assert.ok(!/[<>]/.test(d), `${name} description has no angle brackets`);
  }
});
