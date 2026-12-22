# Slice order

| Slice | Contents | Done when |
|---|---|---|
| S1 settings | `manifest.json` (slug, name, data or tables, settings, routes `getSettings`, `saveSettings`), `src/settings.ts` (`Settings`, `DEFAULT_SETTINGS`, `validateSettings`, `toStorefrontConfig`), `src/handlers/install.ts`, `admin/src/screens/SettingsScreen.tsx` | checks pass; `test/settings.test.ts` covers every bound |
| S2 core logic | pure functions in `src/` for the business rule, with tests for each acceptance item they decide | unit tests pass |
| S3 triggers | webhooks, jobs, cron handlers in `src/handlers/` with wrappers in `app.ts`; storage through `src/data.ts`; idempotency with `SeenEvent.firstTime(id)` | `test/handlers.test.ts` with `test/fake-ctx.ts` passes |
| S4 shopper surface | `toStorefrontConfig` payload, `widget/src/config.ts` and `widget.ts` | `test/widget.test.ts` renders from a saved config |
| S5 reporting (only if planned) | admin route + screen for counts or lists | screen shows seeded data |

Small apps merge S2 and S3. Never more than 6 slices.
