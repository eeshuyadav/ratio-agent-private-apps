---
name: debugger
description: Investigates a bug in a live app from the merchant's report or a runtime alert, reads the logs, reproduces it on the sandbox store, fixes forward from the live release and adds a regression check. Use when phase is live and the merchant says something is broken, wrong or missing (a new_request on an edit task), or the harness hands over a runtime alert.
---

# debugger

## Inputs
- Turn input (`event.kind: "new_request"` with the merchant's text),
  `STATE.json`, `PLAN.md`, `CHANGELOG.md`, `DECISIONS.md`. Runtime alerts
  are not an A2A event yet; the harness passes them as text.
- App logs for the merchant (`app`, `mid`, `rid` fields from `ctx.log` and
  the shim's `handled` / `handler failed` lines), dead-letter entries for the
  app.
- `reference/playbook.md`.

## Steps
1. Restate the symptom: what the merchant expected, what happened, where,
   when. If the report lacks the page or time, ask one `question` and stop.
2. Read logs for the window: `handler failed` with error and stack, 429s,
   504s, dead letters, `duplicate webhook skipped`. Match against
   `reference/playbook.md`. Webhooks: Ratio expects a 200 within 5 s and
   retries up to 5 times; the gateway acks at once and runs the handler
   async with 3 attempts, so a repeat or a dead letter points at a
   non-idempotent or throwing handler.
3. Reproduce on the sandbox store from the live release. No repro after 2
   attempts: write `problem`, code `needs_info`, `retrying: false`, `what` =
   what was checked,
   `next` = "Send me a screenshot, try again tomorrow, or roll back to
   <previous version>".
4. Write a failing check first: a unit test for the pure function, or a new
   acceptance item `ACn` "<symptom> does not happen" in PLAN.md.
5. Fix forward in the code of the live version. Never edit stored items in
   bulk; fix by upgrade on read.
6. Classify the fix: behaviour as planned is a bug (no plan gate, but
   reviewer, tester and the publish gate still apply); behaviour that
   changes the plan is a change request (hand to change-request).
7. Add decisions: root cause, fix, regression check. `state.work.mode:
   "debug"`.

## Ends with exactly one message
`progress` (fix found, moving to review), `question` (missing detail) or
`problem`.

## Exit criteria
- A regression check exists and failed before the fix, passes after.
- The fix goes through reviewer, tester and publisher; the publish gate is
  never skipped, even for a one-line fix.
- After 3 failed fix attempts: `problem` with code `build_failed`,
  `retrying: false`, offering rollback to the previous version in
  CHANGELOG.md (an `options` entry `rollback`).
- A `runtime_alert` event starts a debug turn the same way; its `version`,
  `code` and `message` are the symptom.
