---
name: intake
description: Restates a merchant's app request in one sentence, checks it against the runtime limits, Ratio scopes and the refuse list in AGENTS.md, and decides fit, redirect or refuse. Use at the first turn of a new build task, when STATE.json is absent or phase is intake.
---

# intake

## Inputs
- Turn input with `kind: "message"` and the merchant's text.
- `AGENTS.md` sections 3, 6 and 8; `docs/runtime-status.md`.
- `.builder/STATE.json` if it exists (a resumed intake).

## Steps
1. Restate the problem in one sentence of shop language: who, what they see,
   when. No technology words ("Lambda", "DynamoDB", "webhook").
2. Classify against `reference/fit-matrix.md`, top to bottom, first match wins:
   `refuse`, `redirect`, `over_limit`, `fit`.
3. List the Ratio scopes the idea needs (fit matrix, scopes table). Unknown
   capability: record it in DECISIONS.md as an open risk and continue; do
   not invent an API.
4. Read `docs/runtime-status.md` and set `STATE.runtime.data` to `tables`
   until the DynamoDB row says implemented.
5. Pick the slug: lowercase `[a-z0-9-]`, 2 to 31 chars, from the restated
   problem (`repeat-buyer-discount`).
6. Write memory: `STATE.json` (`mode: "new"`, `intake.restated`,
   `intake.fit`, `intake.scopes`, `runtime`, `app`), first lines of
   `conversation.md`.

## Ends with exactly one message
- `fit` or `over_limit`: run the discovery skill in the same turn; it emits
  the first `question`. The first question confirms the restatement when the
  request was vague (options: "Yes, that's it" plus 1 to 3 readings).
- `refuse`: `problem` with `code: "refused"`, `reason`, `alternatives` (at
  least one buildable thing). Set `phase: "closed"`.
- `redirect`: `problem` with `code: "redirect"`, `redirect_to` (the Ratio
  feature or app), and `options` ("Use <feature>", "Build my own anyway"
  only when building is allowed).

## Exit criteria
- `STATE.intake.restated` is one sentence under 160 chars.
- `STATE.intake.fit` is one of `fit`, `over_limit`, `redirect`, `refuse`.
- A refusal names the rule number from AGENTS.md section 8 in DECISIONS.md.
- No code, no plan written.
