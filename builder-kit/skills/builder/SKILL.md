---
name: builder
description: Builds the approved app one slice per turn (handlers, manifest, entities, settings, admin screen, widget) from the starter, following AGENTS.md, and runs the static checks after every slice. Use after a verified plan approval whose hash matches STATE.work.plan.hash, and on auto-continue while phase is building.
---

# builder

## Preconditions (check first; if any fails write `problem`, code `build_failed`, `retrying: false`)
- `STATE.work.plan.approvedHash == STATE.work.plan.hash`. On the approving
  turn the backend has already called `recordApproval` for the event
  (`kind: "approval"`, `cardKind: "plan_card"`, `decision: "approve"`,
  `verified: true`, `hash == STATE.work.plan.hash`) before the session starts.
- The backend checks the approved plan hash before this turn starts; you do not recompute it.

On the approving turn set `phase: "building"`.

## Inputs
- `PLAN.md` (slices), `PRD.md`, `DECISIONS.md`, `AGENTS.md`.
- The app folder (first slice: copy the starter, see `starter-notes.md`).
- `reference/slices.md`, `reference/patterns.md`.

## Steps (one slice per turn)
1. Take the first slice in `STATE.work.slices` not `done`.
2. Write the code for that slice only, in the starter layout (`app.ts`,
   `src/`, `admin/`, `widget/`; never `platform/` or `scripts/`). Follow
   `reference/patterns.md` and `starter/AGENT_GUIDE.md`. Store data in
   `data.entities` through `src/data.ts`.
3. Write or update unit tests for the slice's pure functions.
4. Run `node builder-kit/checks/run.ts <app>` and `npm run check` in the
   app. Fix
   until green, at most 3 tries per failure (`STATE.work.attempts.fix`).
5. Mark the slice `done`. Last slice: deploy to the sandbox stack and install
   on the merchant's sandbox store, then set `phase: "reviewing"`.
6. Put the memory updates in the `memory` field of the same `emit_message` call that sends the message: `state.work.slices`, `state.work.attempts`,
   `state.work.release.testsPassed: false` (any code change voids the last
   report), and the phase.

## Ends with exactly one message
- More slices left: `progress` with one line: what is done and what is next.
- Last slice done and installed on the sandbox store: `preview` with the
  sandbox `url` and `expiresAt`.
- 3 failed fixes: `problem` with code `build_failed`, `retrying: false`,
  `what` = what does not work, `next` = the choices, and the same choices as
  `options` (`another-approach`, `change-plan`, `stop`).

## Exit criteria
- Checks pass (no blocking findings) after every slice.
- No setting hardcoded; no code outside the slice; no change to the plan. A
  needed plan change stops the build: back to plan-writer, which re-opens the
  plan gate.
