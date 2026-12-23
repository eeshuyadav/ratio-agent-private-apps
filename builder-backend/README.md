# builder-backend

The real `BuilderBackend` for the A2A server: it runs the private-app Builder agent on the official Claude Agent SDK (`@anthropic-ai/claude-agent-sdk`, pinned to `0.3.356`), one turn at a time, inside the app's E2B sandbox.

Select it in `a2a` with `BUILDER_BACKEND=sdk` (default `fake`, the scripted backend).

## Shape

```
a2a Engine ── BuilderBackend.handle(event) ──> SdkBuilderBackend (this package, runs next to a2a)
                                                 │  beginTurn (builder-memory), recordApproval, endTurn
                                                 │  checks the kit version once per sandbox, writes one spec per turn
                                                 │  (memory files inside), reads NDJSON from one long-lived runner
                                                 ▼
E2B sandbox (template ratio-private-app, one per app)
  node /opt/builder-runner/src/runner/serve.ts <inbox>     long-lived: one query() per sandbox, one user message per turn
    local proxy 127.0.0.1 ── injects the per-turn token ──> control plane /llm and backend /builder/mcp
  node /opt/builder-runner/src/runner/runner.ts <spec>     fallback: one process per turn, session resume
      sessionStore: HttpSessionStore ───────────────> backend /builder/session/{load,append,close}
      mcpServers.builder (http) ────────────────────> backend /builder/mcp
```

- **Where `query()` runs.** Inside the sandbox, in `src/runner/runner.ts`. The backend writes a per-attempt spec file (tokens, prompt, limits, fence scope) outside the workspace, starts the runner, and reads frames: `start`, `delta`, `tool`, `fence`, `session`, `keepalive`, then exactly one `result` or `error`.
- **Model access.** The claude child gets only `ANTHROPIC_BASE_URL` (the control plane LLM proxy) and `ANTHROPIC_AUTH_TOKEN`, a per-turn HS256 token (audience `llm`, bound to app, task, turn and attempt, carrying the remaining USD budget). `src/services/llmProxy.ts` accepts these tokens when `BUILDER_TOKEN_SECRET` is set (same secret as the backend), records usage under `builder:<app>:<task>:<turn>:<attempt>` and refuses with 403 once the turn budget is spent. Usage is priced from `PRICE_IN_PER_MTOK` and `PRICE_OUT_PER_MTOK`; when either is unset or 0 the proxy uses built-in prices per model (Opus 5.5 $4/$20, Sonnet 5.5 $2/$10, Haiku 5.5 $0.10/$0.50 per MTok, unknown models at the Opus rate, cache writes x1.25, cache reads x0.1) and logs a warning, so the cap always applies. No Anthropic key or OAuth token enters the sandbox.
- **Sessions.** The SDK `SessionStore` is `HttpSessionStore` (runner side) over three routes. Each append carries `appendId` (reused when the SDK retries the same batch) and `appendSeq` (1..n per attempt); the server dedupes on `(app, session, subpath, turn, attempt, appendSeq)` and answers 409 on a different id for a used seq. `close` reports missing sequence numbers. Sessions are keyed by app plus conversation (the A2A task): the session id is derived from both, and the token names the only session it may touch. Storage is behind `SessionRepository` (`src/repo.ts`, SQLite now). The first turn of a task passes `sessionId`, later turns `resume`.
- **Tools.** An HTTP MCP server at `/builder/mcp`, behind a per-turn token (audience `mcp`, bound to app, task, turn, attempt and tool scopes) and refused unless that exact turn is live:
  - `emit_message`: the one A2A message of the turn, validated by `a2a/src/contract.ts`; a second call is refused.
  - `record_memory`: `TurnUpdates` for `endTurn`, validated with builder-memory's patch validator; calls merge.
  - `request_provisioning`: stores a pending action, nothing else.
  - `run_checks`: runs the kit checks inside the sandbox.

  `emit_message` takes an optional `memory` field (same shape as `record_memory` updates). The message and the memory are validated first and applied together or not at all, so a turn ends in one call; the result carries `planHash` for a plan card and `recorded` keys. `record_memory` stays for saves in the middle of a turn.

  The sandbox never holds S3, AWS or Ratio credentials. The backend puts the memory files in the turn spec (one write) and the runner writes them into `.builder/` before the turn; updates are applied after it. `.builder/message.json` and `.builder/updates.json` are read as a fallback.
- **Prompt.** The kit's `AGENTS.md` is copied byte-identical as `CLAUDE.md`, the skills as `.claude/skills/*`, loaded by `settingSources: ['project']`. The system prompt is the `claude_code` preset plus a fixed `SYSTEM_APPEND`, with `excludeDynamicSections`, so the cached prefix is the same every turn. The kit folder (protocol, checks, platform types) sits outside the workspace (`/home/user/.kit`, a symlink into the kit store). App memory (the `beginTurn` prompt block) and the turn input go in the user message.
- **Kit in the template.** `npm run kit:pack` writes `data/builder-kit.tgz` and `data/builder-kit.version` (the first 16 hex of the kit content hash). The template build extracts it read-only to `/opt/builder-kit/<version>/` (`CLAUDE.md`, `skills/`, `kit/`, `kit.version`). On the first turn for a sandbox the backend runs one shell command that finds `<version>` under `/opt/builder-kit` or `/home/user/.builder-kit` and points `/home/user/.kit` at it. When the template is older than the repo kit, the backend uploads the kit once as one tar archive to `/home/user/.builder-kit/<version>/`. The version is stored in the `sandboxes` row (`kit_version`), so later turns, and a restarted backend, skip the check. Every turn the runner copies `CLAUDE.md` and the skills from the kit store into the workspace when they differ, which also undoes tampering.

## `query()` options

Built by `src/runner/options.ts`:

| Option | Value | Why |
|---|---|---|
| `cwd` | `/home/user/app` | fixed path, so the SDK project key is stable across sandboxes |
| `settingSources` | `['project']` | loads `CLAUDE.md` and `.claude/skills` from the workspace, never user settings |
| `systemPrompt` | preset `claude_code`, `append: SYSTEM_APPEND`, `excludeDynamicSections: true` | Claude Code behaviour, stable cache prefix |
| `skills` | the 9 kit skills | the listing the model sees; `SYSTEM_APPEND` (`SKILL_TOOL_RULE`) and the user message tell the agent to run each phase by calling the Skill tool by name, never by reading `SKILL.md` |
| `tools` | Read, Write, Edit, Glob, Grep, Bash, Skill, TodoWrite | base set; without `Skill` here the CLI lists the skills but offers no Skill tool, and the fence only allows the 9 kit skills |
| `allowedTools` | the base set plus the 4 `mcp__builder__*` tools | everything else is denied in `dontAsk` |
| `disallowedTools` | WebFetch, WebSearch, Task, Agent, NotebookEdit, KillShell, BashOutput, ExitPlanMode | removed from context |
| `permissionMode` | `dontAsk` | see below |
| `mcpServers` | `builder`: http, bearer token | delivered over stdin, so the token is not in argv or env |
| `strictMcpConfig` | `true` | ignore any `.mcp.json` the agent writes |
| `maxTurns`, `maxBudgetUsd` | 60, remaining task budget | per-query ceilings inside the task budget |
| `model` | `claude-sonnet-5-5` for intake, discovery and plan turns, `claude-opus-5-5` for build, review, test, publish and debug | `BUILDER_MODEL_SMALL`, `BUILDER_MODEL_LARGE`, `BUILDER_SMALL_PHASES`, `BUILDER_MODEL_BY_PHASE` |
| `includePartialMessages` | `true` | text deltas for the trace |
| `env` | allow-list (`src/runner/childEnv.ts`) | only PATH, HOME, locale, CA vars, the proxy URL and token, a per-attempt `CLAUDE_CONFIG_DIR`, `TMPDIR` inside the workspace, `DISABLE_AUTOUPDATER` and retry and telemetry switches |
| `sessionStore`, `sessionId`/`resume`, `loadTimeoutMs` | HTTP store, 15 s | transcripts live in the backend |
| `hooks.PreToolUse` | the fence | deny layer before the permission mode |

**Permission mode.** `bypassPermissions` is never used. The builder needs Write, Edit and Bash, so it runs `dontAsk` with an explicit allow-list: an unlisted tool is denied without a prompt, and nothing can ask a human mid-turn. The PreToolUse fence runs before the permission mode and denies:
- paths outside the workspace (lexical and realpath), `..`, `~`, NUL;
- writes to `CLAUDE.md`, `.claude/`, `.builder/` (except `updates.json` and `message.json`) and the kit folder;
- reads of `.env*`, keys, `.npmrc`, `.netrc`, the spec and config dirs, `/proc`, `/sys`, `~/.ssh`, `~/.aws`;
- unknown tools and unknown arguments, other MCP servers, oversized MCP input;
- risky Bash (below).

**Bash fence.** The command is split into simple commands (quotes, `;`, `&&`, `||`, pipes, redirections) and each is judged:
- writes must land inside the workspace and outside the protected files: redirection targets (`>`, `>>`, `2>`, `&>`), `tee`, `mkdir`, `touch`, `rm`, `truncate`, `chmod`, the destination of `cp`, `mv`, `install`, `ln` (and `-t`), `dd of=`, `sed -i` files. `/tmp` is outside, like any other path; absolute paths outside the workspace are denied even for reads, except `/usr/`, `/bin/` and `/dev/null`;
- `..` path components, `~`, `cd` out of the workspace (or bare `cd`, `cd -`);
- network tools (`curl`, `wget`, `nc`, `ssh`, `scp`, `rsync`, `openssl` and others), also behind `command`, `timeout`, `nohup` or an absolute path; `git clone/fetch/pull/push/remote/config`, `git -c`; `npx` of anything but local dev tools (`tsc`, `tsx`, `vitest`, `biome`, `eslint`, `prettier`, `vite`); `npm publish/config/login/token`;
- env and session reads: `env`, `printenv`, `set`, `export -p`, `declare`, `compgen`, `/proc/*/environ`, `CLAUDE_CONFIG_DIR`, any `.claude` path, the spec and config dirs, `.env*`, `~/.ssh`, `~/.aws`;
- constructs text matching cannot follow, denied outright: `$(...)`, backticks, any `$VAR` or `${...}` expansion, process substitution, every shell binary (`bash`, `sh`, `zsh` and others, so `bash -c` and `| sh` too), `eval`, `exec`, `source`, `.`, `xargs`, `find -exec`, `awk` with `system()` or pipes, inline code (`node -e/-p`, `python -c`, `perl -e`), `node` reading a script from stdin, `base64 -d`, `xxd -r`, unterminated quotes, and assignments to `PATH`, `TMPDIR`, `LD_*`, `NODE_OPTIONS`, `GIT_*`, `npm_config_*`.

Allowed: `npm run check`, `npm test`, `npm run build`, `node <script>`, `node --test`, `npx tsc`, `git status`, `git diff`, `git log`, and ordinary file commands inside the workspace. The child env sets `TMPDIR` to `.builder/tmp` in the workspace (created by the runner, excluded from the frozen build), so tools that need temp space stay inside.

Every denial lands in the turn trace. The fence is still a tripwire, not a boundary: a script the agent writes in the workspace and runs with `node` or `npm test` can do anything the sandbox user can. **The E2B sandbox per app remains the real boundary**: one app per sandbox, no credentials inside, and the tokens it could steal are short-lived and bound to one turn attempt.

## Limits and failures

- **Per task**, scaled by the intent: a first build gets 600 tool calls and 3 h of active time, an edit 200 and 30 min (`BUILDER_BUILD_*`, `BUILDER_EDIT_*`). USD budget $17.50 and 20M tokens (`BUILDER_BUDGET_USD`, `BUILDER_BUDGET_TOKENS`). Hitting one **pauses** the task: the backend emits `problem` with `code: "budget_exceeded"`, `limit: "budget"` and `retrying: false`, and the A2A task waits in `input-required` for `continue`. The `continue` input grants another window; cancelling the task stops it. After `BUILDER_MAX_LIMIT_GRANTS` (2) the task fails with `problem` code `budget_exceeded` (or `timeout`) and no `limit`. The agent cannot set `limit` itself.
- **Per turn**: watchdog 3 min for intake, discovery and plan turns, 15 min for build, review, test and publish turns (`BUILDER_WATCHDOG_SHORT_MS`, `BUILDER_WATCHDOG_LONG_MS`), `maxTurns`, and the runner's own deadline. A2A cancel aborts the runner and kills the sandbox.
- **Taxonomy** (`src/errors.ts`): every failure has a kind, terminal or transient, and a certainty (`did_not_run`, `ran`, `indeterminate`). A turn is retried once, and only when the earlier attempt provably did not start. `(turnId, attempt)` is claimed in the database first, so a redelivered turn never runs twice; a crash after start is reported as "may have run". Model overload (429, 529, `overloaded`) is requeued with backoff up to `BUILDER_BUSY_RETRIES` (10 x 30 s), separately from that rule. A turn that ends without `emit_message` is nudged once, then fails with `no_message`.
- **Gates by code**: before a build turn the plan gate is checked; before a publish turn the release gate, the test report, the approval hash, a frozen build whose tree hash still matches, and the kit checks on that frozen build. The backend, not the agent, sets gate hashes, `openQuestion` and `testsPassed` from the emitted message.
- **Freeze**: when the agent emits a `publish_card`, the backend copies the workspace (minus memory, kit, instructions, `node_modules`, `.env*`) to `/home/user/.frozen/<semver>/`, hashes it, and replaces `versionHash` with `versionHash(planHash, version, manifestSha256, bundleSha256)` of that copy. On approval the `Publisher` deploys only that copy (default `RecordingPublisher` stores a pending `publish` action).

## Publishing

On a verified publish approval the backend re-checks the gates in code (plan and release hashes, test report, a frozen build whose tree hash still matches, kit checks on that copy), then calls the `Publisher` with the frozen build, the merchant, `publishedVersion` and the approved plan's scopes. A publisher that returns a `PublishOutcome` owns the rest of the turn: the backend emits `install_ready` then `done` for the first version, `done` after, without running the agent, and records the release (`recordRelease`). Pending manual steps and publish details go in the provider metadata of those messages (`metadata.builder.publish {version, pendingSteps, details}` on the artifact and the status message). A publisher that returns nothing (`RecordingPublisher`) leaves Turn B to the agent, as before.

`BUILDER_PUBLISHER` picks the publisher:

| Mode | What it does |
|---|---|
| `recording` (default) | stores a pending `publish` action |
| `local` | `LocalRuntimePublisher`: builds the admin zip and widget inside the sandbox from a copy of the frozen tree (`.frozen/<v>-publish`, with the starter's own `zip-admin.ts` and `build-widget.ts`), exports it to `BUILDER_PUBLISH_DIR/<appId>/<v>/`, runs `runtime/scripts/bundle.ts` on a staged copy and refuses on failure, copies `manifest.json`, `app.ts`, `src/`, `platform/` into `RUNTIME_DIR/apps/<slug>/` (with `platform/errors.ts` re-exporting the shim's `HttpError`), restarts the runtime, stores dev credentials for the slug in the Platform API if it has none (`PlatformCredentials.ensure`: `GET`, then `PUT /internal/apps/{slug}/credentials` with `dev-<slug>` and a random secret) and calls `POST /internal/webhooks/sync/{app}/{mid}` when the merchant is installed. The admin zip upload is returned as a pending `upload_admin_zip` step (path, version, sha256) |
| `ecosystem` | builds the admin zip the same way and uploads it with `EcosystemPublisher` (private app, merchant allowlist, upload-build, webhook defaults). Credentials go to the Platform API through `PlatformSecretSink`. Wired, not used yet |
| `local+ecosystem` | `local`, plus the ecosystem upload before the runtime install. The app credentials go to the Platform API through `PlatformSecretSink` (`PUT /internal/apps/{slug}/credentials`), the redirect URI and webhook URL use `PUBLIC_BASE_URL`, and there is no manual step |

Developer API auth for the ecosystem modes: the service account in `RATIO_BUILDER_DEV_EMAIL` and `RATIO_BUILDER_DEV_PASSWORD`, read from the root `.env` locally and from Vault in production.

**Runtime reload.** The gateway, Platform API and runner load the app registry at startup, so a new slug needs a restart with `runtime/scripts/dev-up.sh` (it also provisions every app's table). App credentials live in DynamoDB behind the Platform API and the gateway fetches them on demand (cached about 60 s), so storing credentials needs no restart. Fixed runtime secrets come from `RUNTIME_*` env values in the root `.env` (`RUNTIME_ENV_FILE`), which `dev-up.sh` reads. If the Platform API is not reachable when a publish starts, the publisher restarts the runtime first.

| Env | Default |
|---|---|
| `RUNTIME_DIR` | `../runtime` |
| `RUNTIME_INTERNAL_KEY` | Platform API internal key, required by every mode but `recording` (root `.env`) |
| `RUNTIME_PLATFORM_URL`, `BUILDER_PLATFORM_URL` | Platform API URL; `BUILDER_PLATFORM_URL` wins, default `http://127.0.0.1:$PLATFORM_PORT` |
| `GATEWAY_PORT`, `PLATFORM_PORT`, `RUNNER_PORT`, `DYNAMODB_PORT` | `4000`, `4100`, `4200`, `8010` (passed to `dev-up.sh`) |
| `PUBLIC_BASE_URL` | public https URL of the gateway; required by the ecosystem modes |
| `BUILDER_ADMIN_GATEWAY_URL` | gateway URL compiled into the admin; `PUBLIC_BASE_URL`, else `http://127.0.0.1:$GATEWAY_PORT` |
| `BUILDER_DASHBOARD_ORIGINS` | `VITE_DASHBOARD_ORIGINS` for the admin build; empty means the admin refuses sessions |
| `WIDGET_CDN_BASE` | `http://127.0.0.1:8080/cdn` |
| `BUILDER_NODE_MODULES` | fallback `node_modules` for the build when the sandbox workspace has none (`starter/node_modules`) |
| `BUILDER_PUBLISH_DIR` | `builder-backend/data/publish` |

## Full local run

`scripts/e2e-local.ts` starts the A2A server in process with the SDK backend and `BUILDER_PUBLISHER=local`, plays Arya (per-call service JWTs, dashboard-signed approvals), answers each question with the first option (`BUILDER_E2E_PICK` picks another index), approves the plan and publish cards, then checks that every output validates, the app is in `runtime/apps`, the bundle check passed, and the gateway serves the app's read-only admin routes (200 with an app store session token minted from the app's credentials, read through `GET /internal/apps/{slug}/credentials` with `RUNTIME_INTERNAL_KEY`, 401 without).

```
cd runtime && ./scripts/dev-up.sh                     # once, so the runtime exists
cd builder-backend && npm run e2e:local               # fake query, local sandbox, no cost
```

Live (real SDK in E2B, costs money): the same tunnel and control plane as the live smoke (`BUILDER_PUBLIC_URL`, `BUILDER_LLM_BASE_URL`, `E2B_API_KEY`, `BUILDER_TOKEN_SECRET`), then `BUILDER_LIVE=1 npm run e2e:local`. The sandbox is killed at the end.

Tests: `test/publish.test.ts` runs the whole flow with the fake query against a temp runtime with the restart mocked and a fake Platform API for credentials. `BUILDER_E2E_RUNTIME=1` also runs it against real gateway, Platform API and runner processes on free ports with a throwaway DynamoDB Local container (needs `runtime/target/debug` binaries or `RUNTIME_BIN_DIR`, and Docker). It generates throwaway `RUNTIME_*` values with `platform-api dev-secrets` into the temp runtime's `.local/test.env`.

## Traces

Each turn attempt stores a timeline (`src/trace.ts`): events with milliseconds from the start, tool counts, fence denials, usage and cost, outcome and failure kind. `GET /builder/traces/<appId>` and `/builder/traces/<turnId>/<attempt>` with `Authorization: Bearer $BUILDER_ADMIN_TOKEN`. OTel export is not wired.

## Lifecycle

One sandbox per app, created from `ratio-private-app`. While a conversation is active the backend keeps the connected handle and does not pause, kill or reconnect between turns; it only extends the E2B timeout (`BUILDER_SANDBOX_TIMEOUT_MS`) in the background. It pauses after 30 minutes idle (`BUILDER_IDLE_PAUSE_MS`, defaults to `A2A_PAUSE_AFTER_MS`) and on the A2A pause event, which also pauses memory; the next answer resumes both. State lives in the `sandboxes` table, so a restarted backend reconnects (resuming a paused sandbox) instead of creating one; a sandbox that is gone is recreated. Cancel kills it. Each turn logs `sandbox_ready` (ms from turn start, `warm`, `resumed` or `created`, and `kit:cached|baked|present|uploaded`) and marks it in the trace.

### Long-lived runner

`src/runner/serve.ts` runs once per sandbox and keeps one Agent SDK `query()` open with streaming input; each turn is a new user message, so there is no new `claude` process and no session reload after the first turn. The backend writes each turn spec into the runner's inbox (`.turns/live/<runnerId>/`), the runner validates it, runs the turn with the same `runTurn` code (fence, watchdog, tool cap, budget, nudge, step frames) and reports `ready` when it can take the next one. Model changes go through `setModel`; the SDK's cumulative `total_cost_usd` is turned back into a per-turn figure.

Tokens rotate per turn without restarting the child: the `claude` child is pointed at a local proxy inside the runner (`ANTHROPIC_BASE_URL=http://127.0.0.1:<port>/llm`, MCP at `/mcp`) and holds only a random per-process secret. The proxy forwards to the control plane and the backend with the current turn's LLM and MCP tokens, and answers 503 between turns. Session appends and the fence hook are delegated to the current turn the same way.

The runner exits, and the next turn starts a fresh one that resumes the session from the store, when a turn fails or is aborted, when an interrupt does not settle within 3 s, when the remaining budget grows (a `continue` grant), when another runner takes over the sandbox, or after `BUILDER_RUNNER_IDLE_MS` (the idle pause). If the runner cannot start, the turn runs in a per-turn `runner.ts` process as before. `BUILDER_LIVE_RUNNER=0` turns it off.

Security trade-off: the SDK cannot change the child's env or MCP headers mid-session, so instead of putting tokens in the child the runner injects them. The real per-turn tokens never enter the `claude` process or the agent's Bash children (an improvement on the per-turn mode, where the child env held the LLM token). What stays: the child process, its memory and its local secret live across turns, so a process the agent starts during one turn can keep running and use the proxy during a later turn of the same app, with that later turn's budget and scopes. The sandbox is per app, so this never crosses apps or merchants, and the proxy refuses everything between turns.

## Configuration

| Env | Meaning |
|---|---|
| `BUILDER_TOKEN_SECRET` | 32+ bytes; signs session, MCP and LLM turn tokens. Set the same value in the control plane |
| `BUILDER_PUBLIC_URL` | https URL that reaches the callback server from E2B (load balancer or tunnel) |
| `BUILDER_CALLBACK_PORT`, `BUILDER_CALLBACK_HOST` | callback server bind, default `127.0.0.1:8790` |
| `BUILDER_LLM_BASE_URL` | control plane LLM proxy, for example `https://cp.example.com/llm` |
| `BUILDER_SANDBOX` | `e2b` (default) or `local` |
| `E2B_API_KEY`, `BUILDER_TEMPLATE` | E2B, default template `ratio-private-app` |
| `BUILDER_DB_PATH` | SQLite for sessions, attempts, traces, spend, frozen builds |
| `BUILDER_KIT_DIR` | default `../builder-kit` |
| `BUILDER_LIVE_RUNNER` | `0` uses one runner process per turn; default on |
| `BUILDER_SMALL_PHASES` | phases on `BUILDER_MODEL_SMALL`, default `intake,discovery,plan_pending` (approval events always use the large model) |
| `BUILDER_SANDBOX_TIMEOUT_MS` | E2B sandbox timeout, extended every turn, default 60 min |
| `BUILDER_MEMORY_*` | see builder-memory |

The template needs the runner and the kit: `npm run runner:pack` (writes `data/builder-runner.tgz`), `npm run kit:pack` (writes `data/builder-kit.tgz`), then `npm run template:build:private`. Rebuild after any kit change, or every new sandbox pays one kit upload.

`node scripts/turn-timing.ts [--rtt=100] [--baked]` measures turn start to sandbox ready and runner ready for three turns on the local sandbox with the fake query; `--rtt` adds a delay to every sandbox call to stand in for E2B round trips. The build installs the SDK with the `linux-x64` platform package into `/opt/builder-runner` and runs `claude --version` there, so an arch or libc mismatch fails the build.

## Tests

```
cd builder-backend && npm install && npm test && npm run typecheck
```

No test spends money: the sandbox is `LocalProcessSandboxProvider` (a temp dir per app, seeded from `starter/`, the real runner as a child process) and the SDK is `fakeQuery`, which replays scripted message streams and makes real calls to the MCP server and the session store.

### Live smoke test (opt-in, costs money)

```
BUILDER_LIVE=1 npm run smoke:live
```

One real intake turn in E2B with a real model. Needs `E2B_API_KEY`, `BUILDER_TOKEN_SECRET`, `BUILDER_PUBLIC_URL` (an https tunnel to `BUILDER_CALLBACK_PORT`), `BUILDER_LLM_BASE_URL` (a running control plane with `BUILDER_TOKEN_SECRET` and an upstream `ANTHROPIC_API_KEY` or `CLAUDE_CODE_OAUTH_TOKEN`), and the template built with the runner. Cost: the model budget is capped at `BUILDER_LIVE_BUDGET_USD` (default $1); an intake turn is expected to cost well under that. The sandbox runs for a few minutes and is killed at the end.
