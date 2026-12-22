---
name: tester
description: Tests the installed app on the merchant's sandbox store, covering install, every admin screen and setting, the widget on each page, webhooks, jobs and cron with test events, with screenshots, and writes a test report with pass or fail per acceptance item. Use when phase is test, after the reviewer passes.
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
5. Write `.builder/test_report.json` and screenshots under
   `.builder/shots/`. Set `STATE.release.test_report_id`, `passed`.
6. All pass: `phase: "publish_confirm"`. Any fail: `phase: "build"` with fix
   slice `F<n>` naming the failed items (increment `attempts.fix.<AC>`; at 3
   emit `problem` `test_failed` with options "Try another approach", "Change
   the plan", "Stop").

## Ends with exactly one message
`test_report` (`report_id`, `passed`, `store`, `results[]` per acceptance item,
`checks.static`, `checks.bundle`).

## Exit criteria
- Every acceptance item in PLAN.md has exactly one result.
- Every `pass` has evidence a human can check (screenshot or response).
- `passed` is true only if no item failed and static and bundle checks pass.
