import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { addStep, MAX_STEPS, type Step, stepOf } from "../src/lib/builder/steps.ts";

const { StepList } = (await import("../src/components/builder/steps.tsx")) as typeof import("../src/components/builder/steps.tsx");

const step = (seq: number, label: string, kind: Step["kind"] = "edit"): Step => ({ seq, at: "2026-12-23T10:00:00.000Z", label, kind });
const frame = (s: unknown) => ({ statusUpdate: { taskId: "t", contextId: "a", status: { state: "TASK_STATE_WORKING" }, metadata: { builder: { step: s } } } });
const text = (html: string) => html.replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();

describe("live steps", () => {
  it("reads a step from a status update and ignores ordinary status updates", () => {
    assert.deepEqual(stepOf(frame(step(1, "Reading the plan", "read"))), step(1, "Reading the plan", "read"));
    assert.equal(stepOf({ statusUpdate: { taskId: "t", contextId: "a", status: { state: "TASK_STATE_INPUT_REQUIRED" }, metadata: { builder: { waitingFor: "answer" } } } }), null);
    assert.equal(stepOf(frame({ ...step(2, "x"), kind: "deploy" })), null);
    assert.equal(stepOf({ artifactUpdate: {} }), null);
  });

  it("appends steps, drops repeats and keeps at most the cap", () => {
    let ss: Step[] = [];
    ss = addStep(ss, step(1, "Thinking", "think"));
    ss = addStep(ss, step(1, "Thinking", "think"));
    ss = addStep(ss, step(2, "Thinking", "think"));
    ss = addStep(ss, step(3, "Editing src/a.ts"));
    assert.deepEqual(ss.map((s) => s.seq), [1, 3]);
    for (let i = 4; i < 200; i++) ss = addStep(ss, step(i, `Editing src/f${i}.ts`));
    assert.equal(ss.length, MAX_STEPS);
    assert.equal(ss.at(-1)!.label, "Editing src/f199.ts");
  });

  it("renders the latest step prominently, earlier steps collapsed, elapsed time and a spinner", () => {
    const steps = [step(1, "Thinking", "think"), step(2, "Reading the plan", "read"), step(3, "Editing src/handlers/settings.ts"), step(4, "Running checks", "run")];
    const html = renderToStaticMarkup(createElement(StepList, { steps, now: 200_000, since: 75_000, lastEventAt: 197_000 }));
    assert.match(html, /animate-spin/);
    assert.match(text(html), /Working on it 2m 05s 3s since the last update/);
    const latest = /data-testid="step-latest"[^>]*>(.*?)<\/div>/s.exec(html)?.[1] ?? "";
    assert.equal(text(latest), "Running checks");
    assert.match(html, /<details[^>]*>\s*<summary[^>]*>3 earlier steps<\/summary>/);
    const earlier = /data-testid="step-earlier"[^>]*>(.*?)<\/ul>/s.exec(html)?.[1] ?? "";
    assert.deepEqual([...earlier.matchAll(/<span[^>]*>([^<]*)<\/span>/g)].map((m) => m[1]), ["Editing src/handlers/settings.ts", "Reading the plan", "Thinking"]);
    assert.doesNotMatch(html, /<details[^>]* open/);
  });

  it("renders a waiting hint before the first step arrives", () => {
    const html = renderToStaticMarkup(createElement(StepList, { steps: [], now: 10_000, since: 4_000, lastEventAt: 0 }));
    assert.match(text(html), /Working on it 6s Building and testing can take up to 15 minutes per step/);
    assert.doesNotMatch(html, /step-latest|<details/);
  });
});
