# What the starter gives the skills

The starter is `starter/` in this repo (packed by `npm run starter:pack`). The
skills write apps in its layout; `starter/AGENT_GUIDE.md` is the map the
builder reads every turn. The older `~/Desktop/ratio-app-starter` (ratio-apps
NestJS, Kysely and MySQL) does not match `runtime/` and is not the base.

## Files the skills rely on

| Path | Contents |
|---|---|
| `manifest.json` | slug, name, `tables`, admin routes `getSettings`, `saveSettings`, webhooks, jobs, cron, `onInstall`, `fetch`, `limits` |
| `app.ts` | one thin `export async function` per declared handler |
| `src/settings.ts` | `Settings`, `DEFAULT_SETTINGS`, `validateSettings`, `toStorefrontConfig` (shared with `admin/`) |
| `src/data.ts` | the only file that touches `ctx.db`; `TABLE` maps each entity to a declared table |
| `src/shapes.ts` | `SHAPES` per entity with `v` and upgrade steps, `upgrade(entity, item)` |
| `src/handlers/` | `settings.ts`, `install.ts`, `examples.ts` |
| `platform/` | pinned copy of `runtime/shim/src/types.ts` and the shim's `HttpError`, hashes in `pin.json`; never edited |
| `admin/` | React admin inside the dashboard iframe; screens in `admin/src/screens/`, gateway calls in `admin/src/api.ts`, mock mode in `admin/src/mock.ts` |
| `widget/` | storefront script that loads `<slug>/<mid>/config.json`, renders nothing when inactive or malformed; build fails above 8 KB |
| `test/fake-ctx.ts` | in-memory `ctx` for `node:test` |
| `scripts/` | static checks, admin zip, widget build, bundle check, local stack; never edited |

## Requirements

1. `node builder-kit/checks/run.ts starter` passes now mode with no blocking
   findings (checked by `checks/test/checks.test.ts`). Target mode reports
   `data.block` and `settings.declared` until the DynamoDB runtime and
   `manifest.settings` exist.
2. `npm run check` in the starter passes: typecheck of backend, admin and
   widget, the starter's own static checks, unit tests.
3. Backend imports stay inside `app.ts`, `src/` and `platform/`; app code
   imports `HttpError` and `Ctx` from `platform/index.ts`, never the shim by
   path. The target `@ratio/app` types are drafted in
   `builder-kit/platform/ctx.target.d.ts`.
4. No runtime dependencies in the backend bundle; packages only in `admin/`
   and `widget/` build tools.
5. No `TEMPLATE` markers after the builder's first slice.
6. A `CLAUDE.md` in the app points to `builder-kit/AGENTS.md`, the skills and
   `AGENT_GUIDE.md`, under 50 lines.
