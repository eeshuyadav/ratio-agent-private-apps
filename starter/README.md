# Private app starter

The starting point for every merchant app the Builder agent makes. One app is three parts:

- a **backend**: `manifest.json` plus the handlers exported from `app.ts`, run by the merchant app runtime (`runtime/`);
- an **admin UI** (`admin/`) that opens inside the GoKwik merchant dashboard in an iframe;
- an optional **storefront widget** (`widget/`) that reads the published `config.json` from the CDN.

Out of the box it is a working "announcement banner" app: the merchant edits a message and colours, saving publishes the storefront config, and the widget shows the banner.

## Layout

```
manifest.json            data.entities, routes, webhooks, jobs, cron, limits (validated by the runtime)
app.ts                   one "export async function" per handler named in manifest.json
src/
  settings.ts            Settings type, defaults, validation, storefront projection (shared with admin/)
  data.ts                the ONLY file that touches ctx.db
  shapes.ts              shape versions and upgrade steps per entity
  stats.ts               Stats type for the examples
  handlers/
    settings.ts          getSettings, saveSettings (validate, store, publish)
    install.ts           onInstall (write defaults, publish)
    examples.ts          example webhook, job, cron and the routes around them
platform/                pinned copy of the runtime's ctx types and HttpError. Never edit.
admin/
  src/screens/           one file per screen, listed in screens/index.ts
  src/api.ts             typed calls to the gateway admin routes
  src/bridge.ts          APP_BRIDGE client: handshake, 60 s app session token, origin checks
  src/session.ts         wires the bridge to the page; mock and ?session= only in dev builds
  src/mock.ts            in-memory backend for mock mode
widget/src/
  config.ts              pure: parse config.json, build its URL
  widget.ts              DOM: fetch config, render the banner
test/                    node:test unit tests with a fake ctx (no network)
scripts/                 static checks, admin zip, widget build, bundle check, local stack run
```

## Where each kind of change goes

| Change | Files |
|---|---|
| New merchant setting | `src/settings.ts` (type, default, validation, storefront projection), `admin/src/screens/SettingsScreen.tsx` (field), `widget/src/config.ts` and `widget.ts` if shoppers see it, `test/settings.test.ts` |
| New admin route | handler in `src/handlers/`, wrapper in `app.ts`, entry in `manifest.json` `routes`, call in `admin/src/api.ts` and `admin/src/mock.ts` |
| New admin screen | `admin/src/screens/<Name>Screen.tsx`, one line in `admin/src/screens/index.ts` |
| New webhook, job or cron | handler in `src/handlers/`, wrapper in `app.ts`, entry in `manifest.json` `webhooks`, `jobs` or `cron` |
| New stored data | `src/data.ts` (methods), `src/shapes.ts` (entity), `manifest.json` `data.entities` |
| Shape change of stored data | bump the entity in `src/shapes.ts` with an upgrade step; never rename a field in place |
| Widget behaviour | `widget/src/config.ts` (parsing, pure and tested), `widget/src/widget.ts` (DOM) |

`AGENT_GUIDE.md` is the short version for the Builder agent.

## Rules the backend lives by

- App code reaches the world only through `ctx`: `ctx.db`, `ctx.storefront.publishConfig`, `ctx.queue.enqueue`, `ctx.fetch` (hosts listed in `manifest.fetch`), `ctx.ratio.request`, `ctx.log`.
- No `fs`, `net`, `http`, `child_process` and the rest of the runtime's blocked list, no global `fetch`, no `process.env`, no packages. Imports stay inside `app.ts`, `src/` and `platform/` and end in `.ts`.
- 10 s per call, 60 s per job. Throw `HttpError(4xx, message)` for bad input; anything else becomes a 500.
- Shoppers never call the backend. The widget reads `config.json`, which only `saveSettings` and `onInstall` publish.
- Code runs under Node 24 type stripping: erasable TypeScript only (no enums, namespaces or parameter properties).

`npm run static` enforces these, plus: every handler in `manifest.json` is exported from `app.ts` and nothing else is, only `src/data.ts` touches `ctx.db`, its entities are declared in `data.entities`, `platform/` matches its pin, no em dashes.

## Run it

```bash
npm ci
npm run check            # typecheck (backend, admin, widget) + static checks + unit tests
npm run admin:dev        # admin on http://localhost:5173 with mock data, no dashboard or backend needed
npm run build            # build/admin.zip and widget/dist/widget.js
```

Against the real runtime (needs Docker and the runtime binaries built with `cargo build` in `runtime/`):

```bash
npm run stack:test       # DynamoDB Local + Platform API + gateway + runner on free ports, hits every handler, tears down
npm run bundle:check     # runs runtime/scripts/bundle.ts on a staged copy of the backend
```

Both default to `../runtime`; set `RUNTIME_DIR` to use another checkout. `KEEP_STACK=1` keeps the stack logs.

Admin against a running gateway (dev builds only; the `?session=` fallback is compiled out of `npm run build`):

```bash
GATEWAY_URL=http://127.0.0.1:4000 npm run admin:dev:live
# open http://localhost:5173/?session=<token from: runtime/target/debug/gateway dev-session <mid>>
```

The dev server proxies `/gateway/*` to `GATEWAY_URL`, so no CORS is needed locally.

## Admin zip

`npm run admin:zip` runs `vite build` and writes `build/admin.zip` with the **contents** of `admin/dist` at the zip root (`index.html`, `assets/`), the layout the developer portal expects. Assets use relative URLs (`base: "./"`) because the dashboard serves the admin from a versioned subpath.

Build-time env:

| Var | Meaning |
|---|---|
| `VITE_GATEWAY_URL` | gateway base URL the admin calls (`<url>/<slug>/api/<route>`). Defaults to `/gateway` (the dev proxy) |
| `VITE_DASHBOARD_ORIGINS` | comma-separated dashboard origins (exact `https://` origins). The bridge posts only to these and accepts messages only from them and from `window.parent`. Required: with none set the admin refuses to start a session |

The app slug and name come from `manifest.json`.

## Dashboard session

The GoKwik dashboard opens the admin at `<ecosystem>/apps/<appId>/<version>/index.html?merchant-id=<mid>` in a sandboxed iframe and talks to it with the APP_BRIDGE postMessage protocol. Every message is `{ type: "APP_BRIDGE", version: "1.0", source, action, requestId, payload? }`.

1. The admin posts `APP::READY` on load and again for each host `APP::PING`.
2. The host answers `APP::INIT` with the store context; the admin replies `APP::INIT::ACK` with the same `requestId`.
3. The admin posts `SESSION_TOKEN::REQUEST` with a fresh `requestId`. The host answers `SESSION_TOKEN::RESPONSE { token, expiresAt, expiresIn }` (60 s token, `expiresAt` in unix seconds) or `SESSION_TOKEN::ERROR { reason }` with `signed_out`, `no_access`, `not_installed` or `unavailable`.
4. The token is refreshed about 10 s before it expires, and again whenever the gateway answers 401 (one retry).
5. Every gateway call sends `Authorization: Bearer <token>`.

`admin/src/bridge.ts` holds the protocol and is unit tested with a fake window (`test/bridge.test.ts`); `admin/src/session.ts` wires it to the page. `?merchant-id=` is read as a display hint only, never as proof of anything.

Security: the dashboard puts a merchant-wide app store token in the `APP::INIT` payload of every embedded app. The admin drops it on receipt: it is never stored, logged, forwarded or sent to the gateway.

Open question: the format of the app session token (algorithm, issuer key, claims) belongs to os-devecosystem, which mints it. Until it is confirmed the gateway still verifies its HS256 stand-in, so a real dashboard token is not accepted yet.

Mock mode (`npm run admin:dev`) and the `?session=` fallback exist only in dev builds (`import.meta.env.DEV`); production bundles contain neither.

## Widget

`npm run widget:build` writes `widget/dist/widget.js` (about 1.5 KB, the build fails above 8 KB). It finds the merchant id from `data-mid` or `?mid=` on its own script tag and loads `<WIDGET_CDN_BASE>/<slug>/<mid>/config.json` (`WIDGET_CDN_BASE` defaults to the local nginx, `http://127.0.0.1:8080/cdn`). `data-config-url` overrides the URL. Missing, disabled or malformed config renders nothing; text is set with `textContent` and colours are checked before use.

## Platform binding

`platform/` is a pinned copy of `runtime/shim/src/types.ts` and of the shim's `HttpError` (hashes in `platform/pin.json`). Types erase at run time, but `HttpError` is a value: the runtime shim recognises a 4xx only when the thrown error is an instance of **its own** class. `scripts/stage-backend.ts` therefore stages the backend with `platform/errors.ts` re-exporting the shim's `HttpError`; `stack:test` and `bundle:check` both run on that staged copy. The publish pipeline has to do the same until the runtime recognises `HttpError` by name or exports it from a stable module.
