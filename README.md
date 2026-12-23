# Ratio control plane

The service between merchants and sandboxes. A merchant describes an app; the
control plane creates the app, runs an agent in an isolated sandbox to build it,
keeps the code and credentials, and serves a preview. This folder runs the whole
thing on one laptop; the same parts map one to one onto Kubernetes.

## Run it locally

```bash
npm install
npm run starter:pack        # packs ~/Desktop/ratio-app-starter into data/starter.tgz
npm run template:build      # builds the E2B template: Node 24, MySQL 9.7, starter deps
npm start                   # control plane on PORT (3000)
cd web && npm run dev       # merchant screen on http://localhost:3001
npm run smoke               # end-to-end test against E2B
```

Control plane settings in the root `.env` (never committed). Every key the repo reads is listed in
[Every .env key](#every-env-key).

| Key | Purpose |
|---|---|
| `CP_MASTER_KEY` | 32 random bytes, base64. Encrypts every stored secret. |
| `E2B_API_KEY` | Sandbox provider key |
| `CP_PUBLIC_URL` | Public address of this service (ngrok or Cloudflare). Sandboxes call the LLM proxy here, and the platform sends callbacks and webhooks here. |
| `ANTHROPIC_API_KEY` | Upstream key for the LLM proxy. Without it, chat turns only save code. |
| `SPEND_CAP_USD` | AI spend limit per app (default 5) |
| `RATIO_DEVELOPER_TOKEN` | Developer portal token. Without it, apps get local placeholder credentials. |
| `DEV_DB_MODE` | `sandbox` (MySQL inside the template) or `external` (schema per project on `DEV_DB_ADMIN_URL`) |
| `SANDBOX_TEMPLATE` | E2B template alias, default `ratio-starter` |
| `IDLE_PAUSE_MINUTES`, `PAUSED_DELETE_HOURS` | Lifecycle timers |
| `APP_ROLE` | `api`, `worker` or `all` |

## The services

| Service | File | Job |
|---|---|---|
| Projects and sessions | `src/server.ts`, `src/db.ts` | App records, chat history, activity log, HTTP API |
| Sandbox adapter | `src/services/sandbox/` | Create, connect, pause, kill, run, preview host. E2B today; other providers plug in behind the same interface. |
| Credential broker | `src/services/credentials.ts` | AES-256-GCM encrypted secrets per project; short-lived session tokens for the LLM proxy |
| Portal client | `src/services/portal.ts` | Creates the app in the developer portal as a private app for one merchant |
| Code store | `src/services/codeStore.ts` | Versioned Git bundles per project. The sandbox never holds Git credentials. |
| Dev database | `src/services/devDb.ts` | A database and user per project, inside the sandbox or on an external MySQL |
| Preview router | `src/services/previewRouter.ts` | `/preview/<project>/...` always reaches the project's current sandbox, resuming or rebuilding it if needed, and adds the sandbox's traffic token so sandbox URLs stay private |
| LLM proxy | `src/services/llmProxy.ts` | Swaps the session token for the real key, meters tokens and cost per project, enforces the spend cap |
| Runner | `src/services/runner.ts` | Bootstrap, agent turn, save, pause, delete, one operation per project at a time |
| Lifecycle | `src/services/lifecycle.ts` | Pauses idle sandboxes, deletes long-paused ones |
| Merchant screen | `web/` | Next.js and shadcn: create an app, chat, preview, pause, resume |

## Measured on E2B (27 Nov 2026)

| Step | Time |
|---|---|
| First start: sandbox from template, app created, migrated, built, running | 30 to 40 s |
| Save after a turn (Git bundle) | about 1 s |
| Pause | 3 s |
| Resume | 2 s |
| Rebuild in a fresh sandbox from the latest bundle | 26 to 27 s |
| Template build (cached rebuild) | 20 s |

The template matters: without it, the default 512 MB sandbox could not build the
app at all.

## Production architecture on Kubernetes

The control plane follows ratio-apps: one image, several roles, state outside
the pods, so every part scales on its own.

```
                         Merchant dashboard (chat screen, preview iframe)
                                         │
                         ALB / ingress  (*.apps.<domain>, api.<domain>)
                                         │
 ┌───────────────────────────── EKS: namespace control-plane ─────────────────────────────┐
 │  api pods (HPA on CPU and requests)   worker pods (lifecycle, publish jobs)            │
 │  preview-router pods                  llm-proxy pods (HPA on requests)                 │
 └─────────┬───────────────┬───────────────────┬──────────────────────┬──────────────────┘
           │               │                   │                      │
   RDS MySQL (control     S3: bundles,     Secrets Manager / KMS   Anthropic API
   plane records)         admin zips        (client secrets,
                                             data keys)
           │
           ▼  sandbox adapter API
 ┌──────────── Sandboxes (untrusted code) ────────────┐     ┌──── Dev databases ────┐
 │ E2B microVMs from the ratio-starter template       │────▶│ RDS MySQL, schema and │
 │ or later self-hosted Firecracker / Kata on EKS     │ TLS │ user per project, via │
 │ no VPN, no Git credentials, short-lived LLM token  │     │ a TLS proxy           │
 └────────────────────────────────────────────────────┘     └───────────────────────┘
                                         │ publish
 ┌──────────────────────── EKS: namespace merchant-apps ───────────────────────────────┐
 │ one Deployment per published app, scaled to zero when idle (KEDA or Knative)        │
 │ own MySQL schema in a shared RDS cluster, own secrets, fixed URL <app>.apps.<domain> │
 └──────────────────────────────────────────────────────────────────────────────────────┘
```

| Part | Local today | Production |
|---|---|---|
| Control plane records | SQLite file | RDS MySQL; same queries |
| Locks per project | In-process | Row lease in MySQL (`SELECT ... FOR UPDATE` with expiry), so any pod can take any project |
| Lifecycle timers | `setInterval` in the process | `APP_ROLE=worker` Deployment, one leader via lease |
| Code store | `data/bundles` folder | S3 with versioning |
| Secrets | AES-GCM in SQLite with `CP_MASTER_KEY` | KMS-wrapped data keys, or Secrets Manager |
| Public address | ngrok or Cloudflare tunnel | ALB with wildcard DNS and TLS |
| Dev database | MySQL inside the template | RDS behind a TLS proxy, schema and user per project |
| Sandboxes | E2B | E2B (Pro for size and concurrency), or self-hosted microVMs on EKS with Kata or Firecracker node pools at high volume |
| Published apps | not built yet | Deployment per app, scale to zero, Kafka and Redis shared as in ratio-apps |
| Observability | events table | OpenTelemetry to SigNoz; metrics per project: sandbox minutes, LLM spend, build failures |

Scaling rules:

- **API, preview router, LLM proxy**: stateless, scale horizontally on request rate.
- **Sandboxes**: one per active project, not per merchant; idle ones pause after 10 minutes and cost only storage.
- **Workers**: scale on queued publish jobs; lifecycle sweeps run on one leader.
- **Merchant apps**: scale to zero; most merchant apps see little traffic.
- **Spend**: LLM cost dominates sandbox cost by roughly 20 to 30 times, so the spend cap and model choice matter more than sandbox pricing.

## Known gaps

- Locks are in-process, so run a single process until the MySQL lease is in.
- Dev data lives inside the sandbox in `sandbox` mode and is lost when a sandbox is deleted; `external` mode needs a reachable MySQL.
- Publishing (checks, image build, admin zip upload, runtime hosting) is not built yet.
- The agent needs `ANTHROPIC_API_KEY`; without it a chat turn only saves the code.

## Every .env key

One root `.env` holds the settings and secrets of every part of this repo. Names only; values never go in git.
`runtime/` reads only its `RUNTIME_*` keys (see `runtime/README.md`), so the whole file can be pasted into Vault
unchanged and each service granted only the keys it reads.

| Read by | Keys |
|---|---|
| Control plane (`npm start`, `src/`) | `CP_MASTER_KEY`, `CP_PUBLIC_URL`, `CP_ADMIN_TOKEN`, `PORT`, `APP_ROLE`, `DATA_DIR`, `E2B_API_KEY`, `ANTHROPIC_API_KEY`, `CLAUDE_CODE_OAUTH_TOKEN`, `ANTHROPIC_UPSTREAM`, `LLM_MODEL`, `LLM_SMALL_MODEL`, `PRICE_IN_PER_MTOK`, `PRICE_OUT_PER_MTOK`, `SPEND_CAP_USD`, `SESSION_TOKEN_MINUTES`, `BUILDER_TOKEN_SECRET`, `RATIO_DEVELOPER_TOKEN`, `RATIO_DEVELOPER_BASE_URL`, `RATIO_API_BASE_URL`, `RATIO_APP_CATEGORY`, `APP_ADMIN_BASE_URL`, `APP_ALLOWED_ORIGINS`, `DEV_DB_MODE`, `DEV_DB_ADMIN_URL`, `DEV_DB_PUBLIC_HOST`, `DEV_DB_TUNNEL_TARGET`, `SANDBOX_TEMPLATE`, `SANDBOX_TEMPLATE_PRIVATE`, `SANDBOX_CPU`, `SANDBOX_MEMORY_MB`, `SANDBOX_TIMEOUT_MINUTES`, `IDLE_PAUSE_MINUTES`, `PAUSED_DELETE_HOURS`, `STARTER_REPO`, `STARTER_REF`, `CODE_STORE`, `S3_ENDPOINT`, `S3_REGION`, `S3_BUCKET`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` |
| Builder memory (`builder-memory/`) | `BUILDER_MEMORY_STORE`, `BUILDER_MEMORY_DIR`, `BUILDER_MEMORY_BUCKET`, plus the `S3_*` and `CODE_STORE` keys above |
| Builder backend and A2A (`builder-backend/`, `a2a/`, loaded by `web/scripts/builder-dev.mts`) | `E2B_API_KEY`, `BUILDER_TOKEN_SECRET`, `BUILDER_PUBLIC_URL`, `BUILDER_LLM_BASE_URL`, `BUILDER_TEMPLATE`, `BUILDER_SANDBOX`, `BUILDER_PUBLISHER`, `BUILDER_PLATFORM_URL`, `BUILDER_ADMIN_TOKEN`, `BUILDER_ADMIN_GATEWAY_URL`, `BUILDER_DASHBOARD_ORIGINS`, `BUILDER_ECOSYSTEM_STATE_DIR`, `BUILDER_PUBLISH_DIR`, `BUILDER_BUDGET_USD`, `BUILDER_BUDGET_TOKENS`, `BUILDER_MODEL_LARGE`, `BUILDER_MODEL_SMALL`, `BUILDER_MODEL_BY_PHASE`, `PUBLIC_BASE_URL`, `WIDGET_CDN_BASE`, `RATIO_BUILDER_DEV_EMAIL`, `RATIO_BUILDER_DEV_PASSWORD`, `RUNTIME_INTERNAL_KEY`, `RUNTIME_PLATFORM_URL`, and the `A2A_*` settings in `a2a/README.md` |
| Publisher (`publisher/`, `npm run publish:live`) | `RATIO_BUILDER_DEV_EMAIL`, `RATIO_BUILDER_DEV_PASSWORD`, `RUNTIME_INTERNAL_KEY`, `RUNTIME_PLATFORM_URL` |
| Merchant screen (`web/`) | `CONTROL_PLANE_URL`, `CP_ADMIN_TOKEN`, `A2A_URL`, `BUILDER_KEYS_FILE`, `BUILDER_TASKS_FILE`, `BUILDER_ADMIN_TOKEN`, `BUILDER_TRACE_URL`, `BUILDER_JWT_ISSUER`, `BUILDER_JWT_AUDIENCE`, `BUILDER_STORE_ID`, `BUILDER_ACTOR_ID` |
| App runtime (`runtime/`, through `dev-up.sh`, `stack-up.sh` and the builder) | `RUNTIME_TICKET_SIGNING_SEED`, `RUNTIME_TICKET_PUBLIC_KEY`, `RUNTIME_SESSION_KEY`, `RUNTIME_INTERNAL_KEY`, `RUNTIME_TOKEN_KEY` |

`runtime/target/debug/platform-api dev-secrets` appends fresh `RUNTIME_*` values to this file when they are missing
(it never overwrites one); `RUNTIME_ENV_FILE` points the runtime scripts at another file.
