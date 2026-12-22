# Merchant app runtime (P1)

Phase P1 of the Lambda design on the Miro board (frames 10 to 18). Every merchant app is a set of handlers
plus a manifest. It runs on its own, holds no secrets, and reaches the platform only through `ctx` with a
30 second ticket that names one app and one merchant.

| Part | Language | Path | Job |
|---|---|---|---|
| Gateway | Rust (axum) | `crates/gateway` | Session and webhook HMAC checks, rate limit and concurrency cap per app, mints tickets, invokes the app, retries async work, dead-letter file |
| Platform API | Rust (axum, sqlx) | `crates/platform-api` | The only part with secrets. Verifies tickets, then `ctx.db` (app's own MySQL user, merchant_id added), storefront config, jobs, allowlisted fetch, Ratio API with the merchant's token, OAuth exchange and refresh |
| Ticket and manifest | Rust | `crates/common` | Ed25519 tickets (gateway signs, Platform API only verifies), manifest validation |
| Shim and `ctx` | TypeScript | `shim/src` | Runs inside each Lambda: builds `ctx` from the ticket, calls only handlers the manifest declares, hides internal errors |
| Local Lambda runner | TypeScript | `shim/src/runner.ts` | One Node process per app with its memory cap and timeout. Each runs sandboxed with no network at all (`sandbox-exec` on macOS, bubblewrap on Linux); its Platform API calls go over the IPC pipe and the runner forwards only `/v1/*`. The runner refuses to start without a sandbox unless `RUNNER_SANDBOX=off` |
| Test apps | TypeScript | `apps/` | `promobar` (the real example), `evil-loop` (endless loop, memory leak, crash), `evil-snoop` (tries every escape) |
| Publish checks and bundle | TypeScript | `scripts/bundle.ts` | esbuild bundle per app, handler and import checks (no fs, net, child_process...), size limit |
| AWS stack | TypeScript (CDK) | `infra/` | Function per app with alias `live`, canary with alarm rollback, code signing, VPC with no NAT, app security group that only reaches the Platform API, log-only role, cron schedules, storefront bucket. Synth only, not deployed |

## Run it

```bash
npm install
./scripts/dev-up.sh          # MySQL in Docker, secrets, provisioning, gateway :4000, platform :4100, runner :4200
npm run walls                # proves the walls and flows against the running stack
npm test && cargo test       # unit tests
npm run synth                # bundles apps and synthesizes the CDK template into cdk.out
./scripts/dev-down.sh --db   # stop everything
```

`./target/debug/gateway dev-session <mid>` prints a dashboard session token for local calls:

```bash
curl -X POST localhost:4000/promobar/api/saveSettings -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"text":"10% off","code":"SAVE10","color":"#ff0000","active":true}'
curl "localhost:4000/promobar/public/config?mid=<mid>"
```

## Linux stack (Docker)

The same layout planned for a single instance: MySQL, Platform API, gateway, runner and nginx.

```bash
./scripts/stack-up.sh        # builds ratio-runtime:local, writes secrets to .local/stack/secrets, provisions, starts
GATEWAY_URL=http://127.0.0.1:8080 PLATFORM_URL=http://127.0.0.1:4101 \
  WALLS_LOCAL_DIR=.local/stack WALLS_DLQ_FILE=.local/stack/dlq/dead-letters.jsonl npm run walls
./scripts/stack-down.sh      # add -v to drop the database volume
```

- nginx is the only public entry: it proxies to the gateway and serves `/cdn/<app>/<mid>/config.json` from the storage folder with `max-age=60`.
- Networks: `data` (MySQL, provision, Platform API) and `apps` (Platform API, gateway, runner) are internal. The runner has no route to MySQL and no secrets mounted; gateway and Platform API each mount only their own secrets file.
- All runtime containers are read-only and run as the `node` user.
- The runner container needs `seccomp=unconfined`, `apparmor=unconfined` and `systempaths=unconfined` so bubblewrap can create namespaces and mount `/proc`. On a real instance, running the runner directly under systemd with bubblewrap avoids loosening the container.

## App contract

`apps/<slug>/manifest.json` declares tables, routes (`admin` or `public`), webhook topics, jobs, cron,
fetch hosts and limits. `apps/<slug>/app.ts` exports one function per handler:

```ts
export async function saveSettings(ctx: Ctx, body: unknown) {
  await ctx.db.promo_settings.put(clean(body), "main");
  await ctx.storefront.publishConfig(body);
  return { ok: true };
}
```

Tables are documents keyed by `(merchant_id, id)`; the Platform API adds `merchant_id`, so an app cannot
read another merchant's rows.

## Gateway routes

| Route | Auth | Behaviour |
|---|---|---|
| `POST /{app}/api/{route}` | Dashboard session (HS256 stand-in) | Sync invoke, 429 over the app's concurrency or rate |
| `GET or POST /{app}/public/{route}?mid=` | None | Sync invoke, `Cache-Control: public, max-age=30` |
| `POST /{app}/webhook` | `x-ratio-hmac-sha256` with the app's client secret | Dedupe by event id, 200 at once, async run with 3 attempts, then the dead-letter file |
| `GET /{app}/oauth/callback?code=` | Ratio redirect | Platform API exchanges the code, then `onInstall` |
| `POST /internal/jobs`, `POST /internal/cron` | Internal key | Jobs from `ctx.queue`, cron for every installed merchant |

## Differences from the board, and what is not done

- Async work is retried by the gateway with a fresh ticket per attempt, not by Lambda's own event queue:
  a 30 second ticket would expire before Lambda's minute-long retry backoff. In production the queue
  behind it should be SQS.
- The dashboard session check is a stand-in (HS256 token with `mid`). It needs the real GoKwik session format.
- Ratio OAuth exchange and refresh follow ratio-apps (`/api/v1/oauth/token`, rotating refresh token, row
  lock on refresh) but have not been run against Ratio.
- Storefront config is written to a local folder; the S3 writer, the gateway's SQS consumer for cron, Vault
  as the secret store and the CodeBuild publish pipeline are not written yet.
- The local runner keeps one process per app; Lambda runs one event per instance.
- Nothing has been deployed to AWS.
