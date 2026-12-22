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
| New webhook | Handler in `src/handlers/`; wrapper in `app.ts`; `"<topic>": "<handler>"` in `manifest.json` `webhooks`. Topics are `resource/action` from the verified list in `builder-kit/checks/rules.json` (`orders/create`, never `order.created`). The body is `{ event_type, merchant_id, ...fields }` or `{ eventType, storeId, data }`: read the resource from the top level or `data`. Ratio wants a 200 within 5 s and retries up to 5 times; the gateway acks at once and runs the handler async. Make it idempotent with `data(ctx).SeenEvent.firstTime(id)` on a stable payload id and move heavy work to a job. |
| New job | Same, in `manifest.json` `jobs` (`"<job>": "<handler>"`); enqueue with `ctx.queue.enqueue("<job>", data)`. |
| New cron | Same, in `manifest.json` `cron` (`"<name>": { "schedule": "cron(0 3 * * ? *)", "handler": "<handler>" }`). It runs once per installed merchant. |
| New data entity | `src/shapes.ts`: add the entity to `SHAPES`. `src/data.ts`: add domain methods to `data(ctx)` that call `ctx.db.<Entity>`. `manifest.json`: add the entity to `data.entities` (`pk`, `sk`, optional `gsi1pk`/`gsi1sk`, `ttlDays` for anything that grows). Handlers call `data(ctx).<Entity>.<method>()`, never `ctx.db`. |
| Change a stored shape | Add an upgrade step to `SHAPES.<Entity>` in `src/shapes.ts` (it turns `v: n` into `v: n+1`). For Settings also bump `SETTINGS_VERSION` and the defaults. Never rename or remove a field in place. |
| Call an outside API | Add the exact host to `manifest.json` `fetch`, call `ctx.fetch(url)`. No secrets in code or settings. |
| Call Ratio | `ctx.ratio.request({ method, path: "/api/v1/..." })`. Use only scopes from `builder-kit/checks/rules.json` `ratioScopes`; there is no inventory or returns scope. |
| Admin session | Do not change `admin/src/bridge.ts` or `admin/src/session.ts`. Gateway calls go through `admin/src/api.ts`, which sends the dashboard's 60 s app session token as the bearer and refreshes it on 401. Never read, store or send the `token` in the dashboard's `APP::INIT` payload. |

## Removing the examples

The examples are everything named `example*` plus `getStats`, `startExampleJob`, `src/stats.ts`, the `Stats` and `SeenEvent` entries in `src/data.ts` and `src/shapes.ts`, the `Stats` and `SeenEvent` entities in `manifest.json`, `admin/src/screens/ActivityScreen.tsx`, and their cases in `admin/src/api.ts`, `admin/src/mock.ts` and the tests. Keep `SeenEvent` if you keep any webhook. Rename the slug and name in `manifest.json` for the real app.

## Rules

- Handlers: validate, read, decide, write, publish. Business rules go in pure functions in `src/` so tests call them without `ctx`.
- Bad input: `throw new HttpError(400, "message")` from `platform/index.ts`.
- Only `saveSettings` and `onInstall` publish storefront config, through `publishStorefrontConfig`. Publish only what a shopper may see.
- Imports end in `.ts`. Erasable TypeScript only. No comments that explain code. No em dashes.
