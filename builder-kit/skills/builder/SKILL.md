---
name: builder
description: Builds the approved app one slice per turn (handlers, manifest, entities or tables, settings, admin screen, widget) from the starter, following AGENTS.md, and runs the static checks after every slice. Use after a verified approve_plan tap whose plan_hash matches STATE.json, and on auto-continue while phase is build.
---

# builder

## Preconditions (check first, stop with `problem` `gate_mismatch` if any fails)
- `STATE.gates.plan.status == "approved"`, or this turn's input has
  `signed_action.action == "approve_plan"`, `verified == true`,
  `plan_hash == STATE.plan.hash`, and `action_id` not seen before.
- `planHash` of the card in PLAN.md equals `STATE.plan.hash`.

On the approving turn set `STATE.gates.plan = {status: "approved", hash,
action_id, at}` and `phase: "build"`.

## Inputs
- `PLAN.md` (slices), `PRD.md`, `DECISIONS.md`, `AGENTS.md`.
- The app folder (first slice: copy the starter, see `starter-notes.md`).
- `reference/slices.md`, `reference/patterns.md`.

## Steps (one slice per turn)
1. Take the first slice in `STATE.build.slices` not `done`.
2. Write the code for that slice only. Follow `reference/patterns.md`.
   Use `tables` + `ctx.db.<table>` while `STATE.runtime.data == "tables"`,
   entities otherwise.
3. Write or update unit tests for the slice's pure functions.
4. Run `node builder-kit/checks/run.ts <app>` (add `--target` when
   `runtime.data == "dynamodb"`), the starter's typecheck and tests. Fix
   until green, at most 3 tries per failure (`STATE.attempts.fix`).
5. Mark the slice `done`. Last slice: deploy to the sandbox stack and install
   on the merchant's sandbox store, then set `phase: "review"`.
6. Write memory.

## Ends with exactly one message
- More slices left: `progress` (`step`, `done`, `next`, `percent`).
- Last slice done and installed on the sandbox store: `preview` with the
  sandbox URL and what to look at.
- 3 failed fixes: `problem` with `code: "stuck"`.

## Exit criteria
- Checks pass (no blocking findings) after every slice.
- No setting hardcoded; no code outside the slice; no change to the plan. A
  needed plan change stops the build: back to plan-writer, which re-opens the
  plan gate.
