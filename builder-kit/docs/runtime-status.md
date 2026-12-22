# Runtime status: implemented vs target

Checked against `runtime/` on 2026-12-23. Update this table when the runtime
changes; the builder reads it to decide which shape to write.

| Area | Today in `runtime/` | Target | Builder behaviour until the target lands |
|---|---|---|---|
| Data store | one DynamoDB table per app, `pa-<slug>`, behind the Platform API (`crates/platform-api/src/db.rs`, `keys.rs`, `dynamo.rs`); DynamoDB Local in dev | same, deployed | write `data.entities` and `ctx.db.<Entity>` |
| Manifest `data` block | parsed and validated: `entities` with `pk`, `sk`, `gsi1pk`/`gsi1sk`, `ttlDays`; `tables` rejected (`crates/common/src/manifest.rs`, `shim/src/data.ts`) | same | checks `data.*` are blocking in now mode |
| `ctx.db` API | `get`, `put`, `putIf`, `query`, `delete`, `increment` per entity; `put`/`putIf` return `{ ok }` (`shim/src/types.ts`) | same | use `increment` and `putIf`; never get-then-put |
| Shape version `v` and upgrade on read | items carry `v`; the shim exports `upgrade(item, steps)` and `latestVersion(steps)` | same | upgrade on read in `src/shapes.ts` |
| Read and write caps | 50 reads, 25 writes a second per app (`ratelimit.rs`), 64 KB items, 1,000,000 items or 1 GiB per app | same | design to these caps |
| Manifest `settings` | not parsed | declared settings drive the admin form and validation | keep `DEFAULTS` + `clean()` in `app.ts` |
| Manifest `scopes` | not parsed; Ratio calls use whatever the merchant token allows (`ratio.rs`) | declared scopes, checked at publish and install | list scopes in PLAN.md and DECISIONS.md; only names in `checks/rules.json` `ratioScopes` (rule `scopes.known`) |
| Admin UI hosting | none; admin routes are JSON only | admin bundle rendered in the dashboard | depends on the starter |
| Storefront widget | `publishConfig` writes `config.json` to a local folder; no script hosting, no S3 writer | widget script served from the storefront bucket | depends on the starter and the S3 writer |
| Webhook topics | `resource/action` only (`manifest.rs` `valid_topic`); topic read from the body's `event_type` or `eventType` | same | use the verified list in `checks/rules.json` `webhookTopics`; `customers/*` may not be delivered; `app/uninstalled` is unofficial |
| Webhook signature and delivery | `x-gokwik-signature: t=<unix>,v1=<hex>`, HMAC-SHA256 of `<t>.<raw body>` with the client secret, 300 s tolerance; acks 200 at once and runs async, 3 gateway attempts then a dead letter; dedupe by `event_id`, else topic, merchant and body hash (`crates/gateway/src/routes.rs`) | Ratio expects 200 within 5 s and retries up to 5 times | idempotent handlers, heavy work in a job |
| Publish pipeline | `scripts/bundle.ts` (esbuild, blocked imports, 10 MB); CodeBuild pipeline not written | CodeBuild with signing, canary alias `live` (`infra/stack.ts`) | run `builder-kit/checks` then `npm run bundle -- <slug>` |
| Private per-merchant publish | not implemented; registry loads every app in `apps/` | release visible to one merchant | depends on the control plane |
| Dashboard session | HS256 stand-in (`README.md`); the starter admin already gets the real 60 s app session token over APP_BRIDGE (`SESSION_TOKEN::REQUEST`) and sends it as the bearer | gateway verifies the app session token issued by the app store (os-devecosystem) and takes the merchant from it | none; see open questions |
| Deployed | nothing deployed to AWS | Lambda per app | sandbox store tests run against the local stack |

## Open questions

1. App session token format: algorithm, issuer key and claims (app id,
   merchant, audience) of the 60 s token the dashboard hands an embedded app
   on `SESSION_TOKEN::REQUEST`. It is minted by os-devecosystem; until that is
   confirmed the gateway cannot verify it and keeps the HS256 stand-in.
2. The dashboard's `APP::INIT` context carries a merchant-wide app store
   token for every embedded app. Our admin never stores or forwards it; the
   gateway must never accept it as a session.
3. Uninstall: no confirmed uninstall signal. `app/uninstalled` is not in the
   official topic list.
4. `customers/create` and `customers/update` are in the event catalog but not
   in the deliverable registry.
