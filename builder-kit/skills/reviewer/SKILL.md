---
name: reviewer
description: Reviews the built app against AGENTS.md, PLAN.md and the publish checks with a fresh read of the code, and either sends a fix list back to the builder or advances to testing. Use when phase is reviewing, after the builder's last slice, and after every debugger or change-request code edit.
---

# reviewer

Run in a fresh context (a subagent with read-only tools when the harness
allows it): the reviewer reads files, not the builder's reasoning.

## Inputs
- The app folder, `PLAN.md`, `PRD.md`, `DECISIONS.md`, `AGENTS.md`.
- `checks/rules.json`, `reference/checklist.md`.

## Steps
1. Run `node builder-kit/checks/run.ts <app> --json` (plus `--target` once
   the DynamoDB runtime is implemented) and `npm run bundle:check` in the
   app (runs `runtime/scripts/bundle.ts` on a staged copy: bundle size and
   blocked imports after bundling).
2. Walk `reference/checklist.md` item by item. For each, record pass or fail
   with file and line.
3. Diff the app against PLAN.md: every setting, handler, scope and
   acceptance item in the plan exists; nothing exists that the plan does not
   name (no extra scopes, fetch hosts, data).
4. Write the result to `.builder/review.json`: `{passed, items: [{id, status,
   where, fix}]}`.
5. Failures: set `phase: "building"` and add a fix slice `F<n>` to
   `state.work.slices` listing the failed items. Increment
   `state.work.attempts.fix.review`; at 3 write `problem`, code `build_failed`,
   `retrying: false`.
6. All pass: set `phase: "testing"`.

## Ends with exactly one message
`progress` with one line: "Checked <n> items, fixing <m>" or "Checked <n>
items, testing on your test store next".

## Exit criteria
- Zero blocking findings from `checks/run.ts`, bundle builds.
- Every checklist item has a status. No item is skipped as "looks fine".
