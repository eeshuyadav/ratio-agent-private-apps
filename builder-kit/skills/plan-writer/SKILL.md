---
name: plan-writer
description: Writes the plan card the merchant approves (what shoppers see, what the merchant controls, data read or changed, what it will not do, acceptance checks), plus PRD.md, PLAN.md and DECISIONS.md, and records the plan hash that emit_message returns. Use when discovery has no blocking unknowns left, or when the merchant asks to change a plan that is not yet approved.
---

# plan-writer

## Inputs
- `STATE.json` (`work`), `DECISIONS.md` (restatement, answers, scopes, data
  runtime), `conversation.md`.
- `AGENTS.md` (sections 3 to 6), `docs/data-model.md`.
- `reference/plan-card-rules.md`, `reference/PRD.template.md`.

## Steps
1. Draft the card (`reference/plan-card-rules.md`): `title` (one line, at
   most 120 chars), `shopperSees`, `merchantControls`, `storeData.reads`,
   `storeData.changes`, `wontDo`, and `scopes`: the Ratio scopes the app may
   use (`read_orders`, `write_discounts`, ...; fewest possible, from the
   intake fit matrix).
   Every merchant-tweakable value goes in `merchantControls` (AGENTS.md
   section 4).
2. Write 3 to 8 acceptance items `AC1..ACn` and put them on the card as
   `acceptance: [{id, text}]`. Each is something the tester can do on the
   sandbox store and see pass or fail.
3. Write `PRD.md` from the template: access patterns table, entities, handlers, settings, scopes, limits
   math, acceptance items.
4. Write `PLAN.md`: a title and the merchant's goal, the card as Markdown,
   the acceptance items, then build slices `S1..Sn`, each naming the
   acceptance items it covers. First slice is always settings + admin screen
   + `onInstall`.
5. Add decisions: every default you chose, every question you did not ask,
   every limit trade-off.
6. Do not compute `planHash` yourself. Send the card with `emit_message` (a
   new `cardId` every time); the tool computes `planHash` from the card
   fields, returns `{planHash, cardId}`, and the backend records
   `state.work.plan = {cardId, hash}` from the card.
7. In the same `emit_message` call, put the memory updates in `memory`:
   `plan`, `prd`, `decisions`, `state.phase: "plan_pending"`,
   `state.work.slices` (all `todo`). Never write PLAN.md, PRD.md,
   DECISIONS.md or anything under `.builder/` with Write or Bash: those paths
   are read-only to you.
8. On a rejected card or an edit request before approval: apply it, repeat
   from step 1. The hash changes; the old card is void.

## Ends with exactly one message
`plan_card` with `cardId`, `planHash`, `title`, the card fields,
`acceptance` and `scopes`. `planHash` covers all of them, so the merchant
approves exactly what the app may do. The dashboard shows approve and
reject.

## Exit criteria
- `state.work.plan.hash` is the `planHash` that `emit_message` returned for this card.
- `wontDo` has at least one item. `storeData.changes` lists every Ratio
  write, naming what it changes, and every `write_*` scope has a line there.
- `scopes` lists every scope the app needs and no more; the reviewer and the
  manifest use only these.
- Every acceptance item maps to a slice in PLAN.md.
- No code written. The builder starts only after a verified plan approval.
