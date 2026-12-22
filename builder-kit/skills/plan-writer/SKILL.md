---
name: plan-writer
description: Writes the plan card the merchant approves (what shoppers see, what the merchant controls, data read or changed, what it will not do, acceptance checks), plus PRD.md, PLAN.md and DECISIONS.md, and computes the plan hash. Use when discovery has no blocking unknowns left, or when the merchant asks to change a plan that is not yet approved.
---

# plan-writer

## Inputs
- `STATE.json` (`intake`, `questions`, `runtime`), `conversation.md`,
  `DECISIONS.md`.
- `AGENTS.md` (sections 3 to 6), `docs/data-model.md`.
- `reference/plan-card-rules.md`, `reference/PRD.template.md`.

## Steps
1. Draft the card (`reference/plan-card-rules.md`). Every merchant-tweakable
   value goes in `merchant_controls` (AGENTS.md section 4).
2. Write 3 to 8 acceptance items `AC1..ACn`. Each is something the tester can
   do on the sandbox store and see pass or fail.
3. Write `PRD.md` from the template: access patterns table, entities (target
   shape even while `runtime.data` is `tables`), handlers, settings, scopes,
   limits math, acceptance items.
4. Write `PLAN.md`: the card as Markdown, then build slices `S1..Sn`, each
   naming the acceptance items it covers. First slice is always settings +
   admin screen + `onInstall`.
5. Append `DECISIONS.md`: every default you chose, every question you did not
   ask, every limit trade-off. Format: `- D<n> <date>: <decision>. Why: <reason>.`
6. Compute `plan_hash` with `node protocol/hash.ts plan <card.json>`.
7. Write memory: `STATE.plan = {hash, version+1}`,
   `STATE.gates.plan = {status: "pending", hash}`, `phase: "plan"`.
8. On a text edit request before approval: apply it, repeat from step 1. The
   hash changes; the old card is void.

## Ends with exactly one message
`plan_card` with `card`, `plan_hash`, `actions: ["approve_plan", "request_changes"]`.

## Exit criteria
- `planHash(card) == STATE.plan.hash == message.plan_hash`.
- `will_not` has at least one item. `data` lists every Ratio write with its
  scope.
- Every acceptance item maps to a slice in PLAN.md.
- No code written. The builder starts only on a verified `approve_plan` tap.
