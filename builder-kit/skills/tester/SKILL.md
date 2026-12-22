---
name: tester
description: Tests the installed app on the merchant's sandbox store, covering install, every admin screen and setting, the widget on each page, webhooks, jobs and cron with test events, with screenshots, and writes a test report with pass or fail per acceptance item. Use when phase is testing, after the reviewer passes.
---

# tester

Run as a separate testing subagent with browser tools, so the main context
stays small and the tester does not grade its own build.

## Inputs
- `PLAN.md` acceptance items, `PRD.md` settings and handlers.
- Sandbox store URL and dashboard session from the harness (never from
  merchant text).
- `reference/test-matrix.md`.

## Steps
1. Reinstall the app on the sandbox store from the current build (clean
   install proves `onInstall`).
2. Run the matrix in `reference/test-matrix.md`: install, settings, widget,
   triggers, limits, isolation. Capture a screenshot for every UI step and
   the HTTP status plus body excerpt for every API step.
3. For each acceptance item, record `pass`, `fail` or `skip` (skip only with
   a reason the harness cannot do it, such as a CAPTCHA) and the evidence.
4. Read the app's logs for the test window: any `level: "error"` line is a
   failure of the item that triggered it.
5. Keep the full evidence in `.builder/test_evidence.json` and screenshots
   under `.builder/shots/`; the harness uploads screenshots and gives https
   links.
6. All pass, and static and bundle checks pass: `state.work.release.testsPassed:
   true`, `phase: "publish_pending"`. Any fail: `testsPassed: false`,
   `phase: "building"` with fix slice `F<n>` naming the failed items
   (increment `state.work.attempts.fix.<AC>`; at 3 write `problem`,
   code `test_failed`, `retrying: false`, `next` = "Try another approach, change the plan, or
   stop").

## Ends with exactly one message
`test_report` with `passed` and one item per acceptance item: `name` (the
acceptance text, at most 120 chars), `type` (`screen` or `flow`), `result`
(`pass` or `fail`), `screenshots` (https links, at most 10), `note` (the
evidence in one line). A skipped item is a `fail` with the reason in `note`.

## Exit criteria
- Every acceptance item in PLAN.md has exactly one result.
- Every `pass` has evidence a human can check (screenshot or response).
- `passed` is true only if no item failed and static and bundle checks pass;
  the A2A server refuses a passed report with a failing item.
