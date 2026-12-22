---
name: change-request
description: Sorts a merchant's change to a live app into setting, small change, new feature or bigger risk, and applies it from the live release with the matching gates. Use when phase is live, the event is new_request on an edit task, and the merchant asks for something different, more, or less (not a bug report).
---

# change-request

## Inputs
- Turn input `event.kind: "new_request"`, `isNewApp: false`, `text`;
  `publishedVersion`. `STATE.json` (`liveVersion`), `PLAN.md`, `PRD.md`,
  `CHANGELOG.md`, `DECISIONS.md`, `conversation.md`.
- `reference/classify.md`.

## Steps
1. Check out the code of the live release (`releases/<liveVersion>/`, e.g. `releases/1.2.0/`, never
   an unpublished draft). Restate the change in one sentence.
2. Run intake's fit check on the change (`skills/intake/reference/fit-matrix.md`).
   Refuse or redirect exactly as intake does.
3. Classify with `reference/classify.md`. Record the class and the request as
   a decision; `state.work.mode: "change"`; reset `state.work.plan` and
   `state.work.release` hashes to `null` for a code change.
4. Apply by class:
   - **setting**: no build. Write `done` (`version` = `publishedVersion`)
     that tells the merchant which setting to change and where, or, if the
     harness gives an admin write tool, change it after a `question`
     confirming the value.
   - **small change**: at most 2 discovery questions, then plan-writer
     writes a delta plan card (only changed lines plus unchanged
     `wontDo`). Gate: plan approval. Then builder, reviewer, tester
     (changed items plus regression of all previous acceptance items),
     publisher. Version: patch.
   - **new feature**: full discovery (max 4 questions), full plan card
     with new acceptance items appended, same pipeline. Version: minor.
   - **bigger risk** (new write scope, new data about shoppers, new fetch
     host, changes to data shape of existing items): as new feature, plus
     the plan card lists the risk under `storeData` and `wontDo`, and shape
     changes follow AGENTS.md section 5 rules 4 and 5.
5. Write memory.

## Ends with exactly one message
`done` (setting), `question` (discovery), or `plan_card` (any code change).

## Exit criteria
- A code change never skips the plan gate or the publish gate.
- All earlier acceptance items stay in PLAN.md and are re-tested.
- Existing items are never migrated: new shape version plus upgrade on read.
