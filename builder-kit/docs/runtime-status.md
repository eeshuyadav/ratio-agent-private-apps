# Runtime status: implemented vs target

Checked against `runtime/` on 2026-12-23. Update this table when the runtime
changes; the builder reads it to decide which shape to write.

| Area | Today in `runtime/` | Target | Builder behaviour until the target lands |
|---|---|---|---|
| Data store | MySQL schema per app, document tables keyed by `(merchant_id, id)` (`crates/platform-api/src/db.rs`, `provision.rs`) | one DynamoDB table per app behind the Platform API | write `tables` + `ctx.db.<table>`; keep entity design in PRD.md so the switch is mechanical |
| Manifest `data` block | not parsed; unknown fields are ignored by serde (`crates/common/src/manifest.rs`) | `data.tier`, `data.indexes`, `data.entities` with pk/sk templates, GSI keys, `ttlDays` | checks run in `--target` mode only when `STATE.json.runtime.data == "dynamodb"` |
| `ctx.db` API | `get(id)`, `put(data, id?)`, `list({limit, after})`, `delete(id)` (`shim/src/types.ts`) | `get`, `put`, `putIf`, `query`, `delete`, `increment` per entity | no atomic counters today: accept lost updates on stats, say so in DECISIONS.md |
| Shape version `v` and upgrade on read | none | every item has `v`; `lib/shapes.ts` upgrades | add `v` anyway; it is harmless in documents |
| Read and write caps | none for data; app rps 20 at the gateway | 50 reads, 25 writes a second | design to the target caps now |
| Manifest `settings` | not parsed | declared settings drive the admin form and validation | keep `DEFAULTS` + `clean()` in `app.ts` |
| Manifest `scopes` | not parsed; Ratio calls use whatever the merchant token allows (`ratio.rs`) | declared scopes, checked at publish and install | list scopes in PLAN.md and DECISIONS.md |
| Admin UI hosting | none; admin routes are JSON only | admin bundle rendered in the dashboard | depends on the starter |
| Storefront widget | `publishConfig` writes `config.json` to a local folder; no script hosting, no S3 writer | widget script served from the storefront bucket | depends on the starter and the S3 writer |
| Webhook topics | any string; walls test uses `order.created` | real Ratio topic names | confirm topic names with the platform team; UNVERIFIED |
| Publish pipeline | `scripts/bundle.ts` (esbuild, blocked imports, 10 MB); CodeBuild pipeline not written | CodeBuild with signing, canary alias `live` (`infra/stack.ts`) | run `builder-kit/checks` then `npm run bundle -- <slug>` |
| Private per-merchant publish | not implemented; registry loads every app in `apps/` | release visible to one merchant | depends on the control plane |
| Dashboard session | HS256 stand-in (`README.md`) | real GoKwik session | none |
| Deployed | nothing deployed to AWS | Lambda per app | sandbox store tests run against the local stack |
