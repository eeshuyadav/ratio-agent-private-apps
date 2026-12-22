---
name: intake
description: Restates a merchant's app request in one sentence, checks it against the runtime limits, Ratio scopes and the refuse list in AGENTS.md, and decides fit, redirect or refuse. Use at the first turn of a new build task, when STATE.phase is intake.
---

# intake

## Inputs
- Turn input with `event.kind: "new_request"` (`text`, `storeFacts`,
  `isNewApp: true`).
- `AGENTS.md` sections 3, 6 and 8; `docs/runtime-status.md`.
- `.builder/STATE.json`, written by the backend's `createApp` (`phase: intake`).

## Steps
1. Restate the problem in one sentence of shop language: who, what they see,
   when. No technology words ("Lambda", "DynamoDB", "webhook").
2. Classify against `reference/fit-matrix.md`, top to bottom, first match wins:
   `refuse`, `redirect`, `over_limit`, `fit`.
3. List the Ratio scopes the idea needs (fit matrix, scopes table). Use only
   verified names (`checks/rules.json` `ratioScopes`); there is no inventory,
   returns or read-fulfilments scope. Unknown capability: record it in
   DECISIONS.md as an open risk and continue; do not invent a scope or an API.
   A trigger on `customers/*` may not be delivered and `app/uninstalled` is
   not official: say so in the risk, never promise it.
4. Read `docs/runtime-status.md` for what the runtime does today.
5. Pick the slug: lowercase `[a-z0-9-]`, 2 to 31 chars, from the restated
   problem (`repeat-buyer-discount`).
6. Put the memory updates in the `memory` field of the same `emit_message` call that sends the message: `state.work.mode: "new"`, `state.phase:
   "discovery"` (fit, over_limit) or `"failed"` (refuse), one decision each
   for the restatement, the fit class, the scopes, the data runtime and the
   slug, and the first `conversationSummary`.

## Ends with exactly one message
- `fit` or `over_limit`: run the discovery skill in the same turn; it emits
  the first `question`. The first question confirms the restatement when the
  request was vague (options: "Yes, that's it" plus 1 to 3 readings).
- `refuse`: `problem` with code `out_of_scope`, `retrying: false`, `what` = the reason in shop
  language, `next` = at least one buildable alternative.
- `redirect`: `problem` with code `out_of_scope`, `retrying: false`, `what` = the Ratio feature
  or app that already does it, `next` = how to use it, and that they can ask
  again to build their own when building is allowed.

## Exit criteria
- The restatement decision is one sentence under 160 chars.
- The fit decision is one of `fit`, `over_limit`, `redirect`, `refuse`.
- A refusal names the rule number from AGENTS.md section 8 in DECISIONS.md.
- No code, no plan written.
