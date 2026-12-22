# Builder agent map

Read this first. Run `npm run check` after every change; it must pass before you finish.

## Never touch

- `platform/`: owned by the platform, pinned by hash. If a `ctx` type is missing, stop and report it.
- `scripts/`, `test/fake-ctx.ts`, `tsconfig.json` files, `admin/vite.config.ts`: tooling.
- `package.json` dependencies: add none without the plan saying so. Backend code may not import packages at all.

## Common requests

| Request | Edit |
|---|---|
| New setting | `src/settings.ts`: add to `Settings`, `DEFAULT_SETTINGS`, `validateSettings`, and `toStorefrontConfig` if shoppers see it. Add the field in `admin/src/screens/SettingsScreen.tsx`. Add a case to `test/settings.test.ts`. |
| Change shopper-facing behaviour | `widget/src/config.ts` (parse the new field, tested in `test/widget.test.ts`), then `widget/src/widget.ts`. Keep it small and safe when config is missing. |
| New admin screen | New `admin/src/screens/<Name>Screen.tsx` using `useLoad` and `api`; add one entry to `admin/src/screens/index.ts`. Use `@primathonos/orion` components only. |
| New admin route | Handler in `src/handlers/<area>.ts`; wrapper `export async function <name>(ctx: Ctx, body: unknown)` in `app.ts`; `"<name>": { "auth": "admin" }` in `manifest.json` `routes`; a method in `admin/src/api.ts` and a case in `admin/src/mock.ts`; a test in `test/handlers.test.ts`. |
| New webhook | Handler in `src/handlers/`; wrapper in `app.ts`; `"<topic>": "<handler>"` in `manifest.json` `webhooks`. Make it idempotent with `data(ctx).SeenEvent.firstTime(id)`. |
| New job | Same, in `manifest.json` `jobs` (`"<job>": "<handler>"`); enqueue with `ctx.queue.enqueue("<job>", data)`. |
| New cron | Same, in `manifest.json` `cron` (`"<name>": { "schedule": "cron(0 3 * * ? *)", "handler": "<handler>" }`). It runs once per installed merchant. |
| New data entity | `src/shapes.ts`: add the entity to `SHAPES`. `src/data.ts`: add its table to `TABLE` and domain methods to `data(ctx)`. `manifest.json`: add the table to `tables`. Handlers call `data(ctx).<Entity>.<method>()`, never `ctx.db`. |
| Change a stored shape | Add an upgrade step to `SHAPES.<Entity>` in `src/shapes.ts` (it turns `v: n` into `v: n+1`). For Settings also bump `SETTINGS_VERSION` and the defaults. Never rename or remove a field in place. |
| Call an outside API | Add the exact host to `manifest.json` `fetch`, call `ctx.fetch(url)`. No secrets in code or settings. |
| Call Ratio | `ctx.ratio.request({ method, path: "/api/v1/..." })`. |

## Removing the examples

The examples are everything named `example*` plus `getStats`, `startExampleJob`, `src/stats.ts`, the `Stats` and `SeenEvent` entries in `src/data.ts` and `src/shapes.ts`, the `stats` and `seen_events` tables, `admin/src/screens/ActivityScreen.tsx`, and their cases in `admin/src/api.ts`, `admin/src/mock.ts` and the tests. Keep `SeenEvent` if you keep any webhook. Rename the slug and name in `manifest.json` for the real app.

## Rules

- Handlers: validate, read, decide, write, publish. Business rules go in pure functions in `src/` so tests call them without `ctx`.
- Bad input: `throw new HttpError(400, "message")` from `platform/index.ts`.
- Only `saveSettings` and `onInstall` publish storefront config, through `publishStorefrontConfig`. Publish only what a shopper may see.
- Imports end in `.ts`. Erasable TypeScript only. No comments that explain code. No em dashes.
