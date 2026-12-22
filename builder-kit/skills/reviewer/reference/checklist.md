# Review checklist

Static checks (`checks/run.ts`) cover R1 to R8 mechanically; the reviewer
confirms the output and checks R9 onwards by reading.

| ID | Check | How |
|---|---|---|
| R1 | Manifest valid, slug matches folder | checks: manifest.* |
| R2 | Every declared handler exported | checks: handlers.exported |
| R3 | No blocked imports or globals | checks: imports.*, code.globals |
| R4 | No secrets | checks: code.secrets |
| R5 | Every `ctx.db` name and job declared | checks: db.declared, queue.declared |
| R6 | Settings declared, get/save routes | checks: settings.* |
| R7 | Data block valid (target) | checks: data.* |
| R8 | Bundle builds under 10 MB | `npm run bundle -- <slug>` |
| R9 | Every input validated with `clean()`-style code; 4xx via `HttpError` | read handlers |
| R10 | No hardcoded merchant values (amounts, text, colours, dates) | grep numbers and strings in handlers |
| R11 | Public routes and `publishConfig` return only shopper-safe fields | read `config` and `saveSettings` |
| R12 | Webhooks, jobs, cron idempotent | read for event id handling |
| R13 | Writes per action within 25 a second at the PRD's peak | PRD limits math vs code |
| R14 | Every query uses a key or GSI from the PRD access patterns; no list-all loops over unbounded data | read `ctx.db` calls |
| R15 | Items carry `v`; shape upgrades in `lib/shapes.ts` (target) | read |
| R16 | Unbounded entities have `ttlDays` | manifest |
| R17 | `onInstall` writes defaults and publishes an inactive config | read |
| R18 | Ratio calls only use scopes in the plan card; non-2xx handled | read `ctx.ratio` calls |
| R19 | Logs carry no personal data or tokens | read `ctx.log` calls |
| R20 | No "Potemkin" features: every admin control is wired to a route that persists it; no mocked data | trace each control to a handler and back |
| R21 | Admin screen covers every setting; widget hides when inactive | read UI |
| R22 | Code matches PLAN.md: nothing missing, nothing extra | diff |
