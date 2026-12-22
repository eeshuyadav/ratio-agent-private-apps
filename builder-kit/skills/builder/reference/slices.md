# Slice order

| Slice | Contents | Done when |
|---|---|---|
| S1 settings | `manifest.json` (slug, name, data or tables, settings, routes `getSettings`, `saveSettings`), `lib/settings.ts` with `DEFAULTS` and `clean()`, `onInstall`, admin settings screen | checks pass; `clean()` tests cover every bound |
| S2 core logic | pure functions in `lib/` for the business rule, with tests for each acceptance item they decide | unit tests pass |
| S3 triggers | webhooks, jobs, cron handlers calling `lib/`; idempotency by event id | handler tests with a fake `ctx` pass |
| S4 shopper surface | `publishConfig` payload, public `config` route, widget | widget renders from a saved config |
| S5 reporting (only if planned) | admin route + screen for counts or lists | screen shows seeded data |

Small apps merge S2 and S3. Never more than 6 slices.
