# Merchant app runtime (P1)

Phase P1 of the Lambda design on the Miro board (frames 10 to 18). Every merchant app is a set of handlers
plus a manifest. It runs on its own, holds no secrets, and reaches the platform only through `ctx` with a
30 second ticket that names one app, one merchant and the kind of call (see Ticket kinds).

| Part | Language | Path | Job |
|---|---|---|---|
| Gateway | Rust (axum) | `crates/gateway` | Session and webhook HMAC checks, rate limit and concurrency cap per app, mints tickets, invokes the app, retries async work, dead-letter file |
| Platform API | Rust (axum, aws-sdk-dynamodb) | `crates/platform-api` | The only part with secrets. Verifies tickets, then `ctx.db` (the app's own DynamoDB table, merchant prefix added to every key), storefront config, jobs, allowlisted fetch, Ratio API with the merchant's token, OAuth exchange and refresh |
| Ticket and manifest | Rust | `crates/common` | Ed25519 tickets (gateway signs, Platform API only verifies), manifest validation |
| Shim and `ctx` | TypeScript | `shim/src` | Runs inside each Lambda: builds `ctx` from the ticket, calls only handlers the manifest declares, hides internal errors |
| Local Lambda runner | TypeScript | `shim/src/runner.ts` | One Node process per app with its memory cap and timeout. Each runs sandboxed with no network at all (`sandbox-exec` on macOS, bubblewrap on Linux); its Platform API calls go over the IPC pipe and the runner forwards only `/v1/*`. The runner refuses to start without a sandbox unless `RUNNER_SANDBOX=off` |
| Test apps | TypeScript | `apps/` | `promobar` (the real example), `evil-loop` (endless loop, memory leak, crash), `evil-snoop` (tries every escape) |
| Publish checks and bundle | TypeScript | `scripts/bundle.ts` | esbuild bundle per app, handler and import checks (no fs, net, child_process...), size limit |
| AWS stack | TypeScript (CDK) | `infra/` | Function per app with alias `live`, canary with alarm rollback, code signing, VPC with no NAT, app security group that only reaches the Platform API, log-only role, cron schedules, storefront bucket. Synth only, not deployed |

## Run it

```bash
npm install
./scripts/dev-up.sh          # DynamoDB Local in Docker (:8010), RUNTIME_* in the root .env, tables, gateway :4000, platform :4100, runner :4200
npm run walls                # proves the walls and flows against the running stack
npm test && cargo test       # unit tests
npm run ratio-proxy          # own stack on free ports: ctx.ratio proxy, app credentials, internal key checks
npm run migrate-secrets:test # own stack: migrate-secrets keeps stored merchant tokens readable
npm run synth                # bundles apps and synthesizes the CDK template into cdk.out
./scripts/dev-down.sh --db   # stop everything
```

`ratio-proxy` and `migrate-secrets:test` use `DYNAMODB_ENDPOINT` (default `http://127.0.0.1:8010`), generate their
own throwaway `RUNTIME_*` values, and delete the rows and `.local` folders they create.

`RUNTIME_SESSION_KEY=... ./target/debug/gateway dev-session <mid>` prints a dashboard session token for local calls:

```bash
curl -X POST localhost:4000/promobar/api/saveSettings -H "authorization: Bearer $TOKEN" \
  -H 'content-type: application/json' -d '{"text":"10% off","code":"SAVE10","color":"#ff0000","active":true}'
curl "localhost:4000/promobar/public/config?mid=<mid>"
```

## Secrets and environment

Every fixed secret comes from environment variables. The scripts read them from the repo root `.env`
(`RUNTIME_ENV_FILE` picks another file), so the same `.env` can be pasted into Vault unchanged and injected as
environment variables in a deployed environment. There are no secret files.

| Variable | Gateway | Platform API | Runner | What it is |
|---|---|---|---|---|
| `RUNTIME_TICKET_SIGNING_SEED` | yes | no | no | Ed25519 seed, base64 32 bytes; the gateway signs tickets with it |
| `RUNTIME_TICKET_PUBLIC_KEY` | no | yes | no | The matching Ed25519 public key, base64; the Platform API only verifies tickets |
| `RUNTIME_SESSION_KEY` | only with `DEV_SESSION_TOKENS=true` and for `gateway dev-session` | no | no | HMAC key of the local dev session token |
| `RUNTIME_INTERNAL_KEY` | yes | yes | no | Shared `x-internal-key` for gateway and Platform API internal routes; also used by the builder and publisher to store app credentials |
| `RUNTIME_TOKEN_KEY` | no | yes | no | AES-256-GCM key, base64 32 bytes; seals merchant OAuth tokens and app client secrets in `pa-platform` |

- Each service reads only its own variables and refuses to start when one is missing, with a message that names
  the variable and never its value. `dev-up.sh` passes each process only its own keys (the runner gets none) and
  `deploy/compose.yml` does the same per container.
- `platform-api dev-secrets [env-file]` (default: the repo root `.env`) appends fresh values for any missing
  `RUNTIME_*` line, never overwrites one, prints only the names it added and sets the file to mode 600. `dev-up.sh`
  and `stack-up.sh` run it first.
- Never change `RUNTIME_TOKEN_KEY` on a running environment: stored merchant tokens and app credentials only decrypt
  with the key that sealed them.

### App credentials

Each app's `client_id` and `client_secret` live in `pa-platform` at `PK=APPCRED#<slug>`, `SK=CRED`. The secret is
sealed with `RUNTIME_TOKEN_KEY` and AAD `appcred|<slug>`, so a row copied to another slug does not decrypt.

| Route | Auth | Behaviour |
|---|---|---|
| `PUT /internal/apps/{slug}/credentials` | internal key | Body `{"client_id", "client_secret"}`, stores or replaces them. The slug does not have to be in the registry yet, so a publish can store credentials before the app is staged |
| `GET /internal/apps/{slug}/credentials` | internal key | `{"client_id", "client_secret"}`, 404 when none are stored, 401 without the right key |

The Platform API reads them for the OAuth code exchange and the token refresh. The gateway fetches them from the
Platform API to verify app store session tokens and webhook signatures, caches them for `APP_CREDS_CACHE_SECS`
(default 60 s), and when a token or signature fails with an entry older than 5 s it fetches once more, so a rotated
secret works without a restart. An app with no stored credentials gets 401 `unknown_app_credentials`; if the
Platform API cannot answer, 503. The publisher's `PlatformSecretSink` and the builder's `PlatformCredentials` call
the PUT route with `RUNTIME_PLATFORM_URL` (default `http://127.0.0.1:4100`) and `RUNTIME_INTERNAL_KEY`.

### Moving from the old secret files

`platform-api migrate-secrets <old-secrets-dir> <env-file>` reads `gateway-secrets.json` and
`platform-secrets.json`, checks that the seed matches the public key and the two internal keys agree, writes every
app's credentials into `pa-platform` (sealed, read back to check), then appends the five `RUNTIME_*` lines to the
env file (mode 600, values never printed). It keeps the old `token_key`, so stored merchant tokens stay readable. If
the env file already holds a different value for one of the keys, it stops before writing anything. Run it with
`DYNAMODB_ENDPOINT` pointing at the stack's DynamoDB, then delete the old folder.

## Linux stack (Docker)

The same layout planned for a single instance: DynamoDB Local, Platform API, gateway, runner and nginx.

```bash
./scripts/stack-up.sh        # builds ratio-runtime:local, adds missing RUNTIME_* to the root .env, provisions, starts
GATEWAY_URL=http://127.0.0.1:8080 PLATFORM_URL=http://127.0.0.1:4101 \
  WALLS_LOCAL_DIR=.local/stack WALLS_DLQ_FILE=.local/stack/dlq/dead-letters.jsonl npm run walls
./scripts/stack-down.sh      # add -v to drop the database volume
```

- nginx is the only public entry: it proxies to the gateway and serves `/cdn/<app>/<mid>/config.json` from the storage folder with `max-age=60`.
- Networks: `data` (DynamoDB Local, provision, Platform API) and `apps` (Platform API, gateway, runner) are internal. The runner has no route to the database and no secrets; compose reads the root `.env` with `--env-file` and hands the gateway and the Platform API only their own `RUNTIME_*` variables.
- All runtime containers are read-only and run as the `node` user.
- The runner container needs `seccomp=unconfined`, `apparmor=unconfined` and `systempaths=unconfined` so bubblewrap can create namespaces and mount `/proc`. On a real instance, running the runner directly under systemd with bubblewrap avoids loosening the container.

## App contract

`apps/<slug>/manifest.json` declares data entities, routes (`admin` or `public`), webhook topics, jobs, cron,
fetch hosts and limits. `apps/<slug>/app.ts` exports one function per handler:

```ts
export async function saveSettings(ctx: Ctx, body: unknown) {
  await ctx.db.Settings.put({ ...clean(body), v: 1 });
  await ctx.storefront.publishConfig(body);
  return { ok: true };
}
```

## Data layer

One DynamoDB table per app, `pa-<slug>`, reached only through the Platform API. The manifest declares entities:

```json
"data": { "entities": {
  "Settings": { "pk": "SETTINGS", "sk": "MAIN" },
  "Rule": { "pk": "RULE#{ruleId}", "sk": "META", "gsi1pk": "RULES", "gsi1sk": "{createdAt}" },
  "Seen": { "pk": "EVT#{eventId}", "sk": "SEEN", "ttlDays": 7 }
} }
```

| Item attribute | Written by the Platform API |
|---|---|
| `PK` | `M#<mid>#` + rendered `pk` (mid from the ticket, never from the app) |
| `SK` | rendered `sk` |
| `GSI1PK`, `GSI1SK` | `M#<mid>#` + rendered `gsi1pk`, rendered `gsi1sk` |
| `type` | entity name; reads, queries, deletes and increments only match their own entity |
| `v` | the item's shape version (default 1), returned to the app so it can upgrade on read |
| `ttl` | now + `ttlDays`, epoch seconds |
| `data` | the app's fields |

Key values are strings or integers of 1 to 128 letters, digits or `_-.:@+=`, so a value cannot forge a `#` prefix.

`ctx.db.<Entity>`: `get(keys)`, `put(item, { ifNotExists } | { ifVersion })`, `putIf(item, condition)`,
`query({ keys, index: "GSI1", skPrefix | skBetween, limit <= 100, after, desc })`, `delete(keys)` and
`increment(keys, field, by)`. There is no scan. `upgrade(item, steps)` and `latestVersion(steps)` from the shim run
shape upgrades.

| Limit | Default | Setting |
|---|---|---|
| Item size | 64 KB | fixed, 413 `item_too_large` |
| Reads, writes per app | 50 and 25 a second (token bucket) | `DB_READ_RPS`, `DB_WRITE_RPS`, 429 `rate_limited` |
| Storage per app | 1,000,000 items, 1 GiB | `DB_QUOTA_ITEMS`, `DB_QUOTA_BYTES`, `DB_QUOTA_OVERRIDES=app=items:bytes,...`, 507 `quota_exceeded` |
| Table caps | on demand, 50 read and 25 write units, table and GSI1 | provisioning and CDK |

Usage counters, OAuth tokens and app credentials (secrets sealed with `RUNTIME_TOKEN_KEY`) live in `pa-platform`. Tables have
point-in-time recovery (not available in DynamoDB Local), deletion protection and TTL on `ttl`.
`DYNAMODB_ENDPOINT` points the Platform API at DynamoDB Local.

## Gateway routes

| Route | Auth | Behaviour |
|---|---|---|
| `POST /{app}/api/{route}` | Ratio app store session token from the dashboard bridge (`SESSION_TOKEN::REQUEST`): HS256 signed with the app's client secret, `iss=ratio-app-store`, `aud=<client_id>`, `dest=<mid>`, 60 s life (os-devecosystem). `DEV_SESSION_TOKENS=true` also accepts the old local `{mid, exp}` token for dev only | Sync invoke, 429 over the app's concurrency or rate |
| `GET or POST /{app}/public/{route}?mid=` | None | Only for merchants that installed the app (404 otherwise, same body as an unknown merchant). Sync invoke with a `public` ticket, `Cache-Control: public, max-age=30` |
| `POST /{app}/webhook` | `x-gokwik-signature: t=<unix>,v1=<hex>`: HMAC-SHA256 of `<t>.<raw body>` with the app's client secret, 300 s tolerance, any `v1` may match (same scheme as ratio-apps `webhook-signature.guard.ts`). `LEGACY_WEBHOOK_SIGNATURE=true` also accepts the old `x-ratio-hmac-sha256` | Topic from the `x-webhook-topic` header (what ratio-apps reads), else `X-GoKwik-Event-Type`, else body `event_type` (or `eventType`), merchant from `merchant_id` (or `storeId`); topics are `resource/action` such as `orders/create`. Dedupe by `event_id` when present, otherwise topic, merchant and body hash. 200 at once, async run with 3 attempts, then the dead-letter file |
| `GET /{app}/oauth/callback?code=` | Ratio redirect | Platform API exchanges the code, then `onInstall` |
| `POST /internal/jobs`, `POST /internal/cron` | Internal key | Jobs from `ctx.queue`, cron for every installed merchant |

Platform API internal routes (internal key): `PUT` and `GET /internal/apps/{slug}/credentials` (see App credentials), `POST /internal/oauth/exchange`, `GET /internal/installs/{app}` (all
installed merchants, for cron), `GET /internal/installs/{app}/{mid}` (one merchant, `{"installed": bool}`), and
`POST /internal/dev/install` with `{app, mid}`, which records a placeholder install. The dev route exists only when
the Platform API starts with `DEV_INSTALL_ROUTE=1` (set by `dev-up.sh`); never set it in a deployed environment.
The gateway caches each per-merchant answer for `INSTALL_CACHE_SECS` (default 30 s, at most 10 s for "not
installed"). A completed OAuth install marks the merchant installed in the cache at once. If the Platform API
cannot answer, the public route returns 503 and nothing is cached.

## Ticket kinds

Every ticket carries `kind`, set by the gateway from the route that minted it. Tickets without `kind` (or with an
unknown one) fail verification, and the 60 s lifetime cap applies to every kind.

| Kind | Minted for | Data reads (`get`, `list`, `query`) | Data writes (`put`, `delete`, `increment`, anything else) | `storefront.publishConfig` | `ctx.queue` | `ctx.ratio` | `ctx.fetch` |
|---|---|---|---|---|---|---|---|
| `admin` | `/{app}/api/*` with a dashboard session | yes | yes | yes | yes | yes | yes |
| `webhook`, `job`, `cron`, `install` | signed webhooks, queued jobs, cron, `onInstall` | yes | yes | yes | yes | yes | yes |
| `public` | `/{app}/public/*`, no caller auth | yes | no (403) | no (403) | no (403) | no (403) | no (403) |

The checks live in `crates/platform-api/src/policy.rs`. Any db operation that is not a known read counts as a write,
so a new write operation is denied to public tickets by default.

`ctx.fetch` is denied to public tickets. A public route can be called by anyone on the internet who knows an
installed merchant id, so allowing fetch would let anonymous traffic drive outbound requests (including POSTs) to
the app's allowlisted hosts from our IPs, spending the app's quota at those hosts and turning the Platform API into
a relay. Public handlers should serve data the admin, webhook or job paths already stored.

## Environment visible to app code

On real Lambda the runtime puts `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, `AWS_SESSION_TOKEN` (the execution
role's credentials), `AWS_REGION`, `AWS_LAMBDA_FUNCTION_NAME` and similar variables into the process environment,
and app code can read them. The local runner passes only `PLATFORM_URL` and `NODE_ENV`, so this does not show up in
local walls. What limits the damage:

- The shim never copies environment values or credentials into `ctx` (`shim/test/env.test.ts` checks the keys of
  `ctx`, every string reachable from it, and the headers it sends).
- `scripts/bundle.ts` rejects app code (and bundled dependencies) that reads `process.env` other than
  `process.env.NODE_ENV`, computed access on `process`, destructuring `env` from `process`, or reaching `process`
  through `globalThis`. This is a static check and can be dodged by obfuscated code, so it is a review aid, not a wall.
- The execution role can do almost nothing (next section): with the credentials, app code can write to its own log
  group and nothing else.

## Lambda execution role

Each function gets its own role with one inline policy (`executionPolicy` in `infra/stack.ts`) instead of
`AWSLambdaVPCAccessExecutionRole`:

1. Allow `logs:CreateLogStream` and `logs:PutLogEvents` on the function's own log group only. The log group is
   created by the stack, so `logs:CreateLogGroup` is not needed.
2. Allow the EC2 network interface actions Lambda needs to attach the function to the VPC (`ec2:CreateNetworkInterface`,
   `ec2:DescribeNetworkInterfaces`, `ec2:DescribeSubnets`, `ec2:DeleteNetworkInterface`, `ec2:AssignPrivateIpAddresses`,
   `ec2:UnassignPrivateIpAddresses`, on `*` as the docs require). Source: "Required IAM permissions" in
   https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html#configuration-vpc-permissions and the
   managed policy reference https://docs.aws.amazon.com/aws-managed-policy/latest/reference/AWSLambdaVPCAccessExecutionRole.html
3. Deny the same actions plus `ec2:DetachNetworkInterface` when `lambda:SourceFunctionArn` matches the function.
   The key is only present on calls made by function code with the role's credentials, so Lambda's own ENI
   management keeps working while app code cannot touch network interfaces. Source: "Security best practices" in
   https://docs.aws.amazon.com/lambda/latest/dg/configuration-vpc.html#configuration-vpc-best-practice-security
   (the docs use `ArnEquals` on the unqualified ARN; the stack uses `ArnLike` on the unqualified and `:*` qualified
   ARNs so a version or alias ARN is covered too).
4. Deny everything outside the actions above (`NotAction`), so a policy attached to the role later cannot widen
   what app code can do.

## Rate limits and webhook dedupe across gateway replicas

The per-app and per-merchant rate limit and the webhook event-id dedupe sit behind two traits in
`crates/gateway/src/limits.rs` (`RateStore`, `SeenStore`). Without `REDIS_URL` the gateway uses the in-memory
versions (token bucket, map with a 24 h ttl), which are correct for one process only. With `REDIS_URL` set (key
prefix `REDIS_PREFIX`, default `gw:`) both use Redis: a one second fixed window counter with limit `2 x rps`, and
`SET NX EX` for dedupe, so every replica shares them. On a Redis error the gateway allows the call and processes the
webhook (handlers must already be idempotent because delivery is at least once). The concurrency cap stays per
process; on Lambda reserved concurrency is the cross-replica cap. Run the Redis test with
`TEST_REDIS_URL=redis://127.0.0.1:6379 cargo test -p gateway redis`.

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

## Webhook subscriptions per merchant

Ratio keeps two tables: developer-portal webhook *defaults* (templates) and real per-merchant subscriptions. Defaults are copied to a merchant only at install time (os-devecosystem `copyDefaultsOnInstall`), so a default added after a merchant installed never delivers to that merchant. The Platform API therefore registers every manifest webhook for the merchant itself right after the OAuth exchange, with the merchant access token: `POST {RATIO_API_BASE_URL}/api/v1/app-webhooks {eventName, webhookUrl}` where `webhookUrl = {PUBLIC_GATEWAY_URL}/{app}/webhook`. For existing installs (or after a version adds a topic) call `POST /internal/webhooks/sync/{app}/{mid}` with the internal key. Verified on UAT with Plix Kids on 23 Dec 2026: the default added after install got no delivery; after the self-registration the next order's `orders/create` arrived, signature verified, handler ran.
