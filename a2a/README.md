# Builder A2A server

The A2A 1.0 JSON-RPC server that Arya calls to reach the private-app Builder agent. Arya relays the merchant's
words; the builder asks questions back, gets one plan approved, builds and tests in a sandbox, asks the merchant to
confirm publish, and publishes the app privately to that one store.

The real builder (Claude Code in an E2B sandbox, skills, provisioning) is not built yet. This folder holds the
protocol layer, a durable task store, and a `BuilderBackend` interface with a scripted fake, so the whole
conversation runs end to end today.

## Run

```sh
cd a2a
npm install
npm test                 # node --test, 42 tests
npm run typecheck
npm start                # listens on A2A_HOST:A2A_PORT (127.0.0.1:8787)
```

From the repo root: `npm run a2a:test`, `npm run a2a:typecheck`, `npm run a2a:start`.

Compatibility run against Arya's real client (needs a local checkout of `GoKwik/arya-be`; never part of `npm test`):

```sh
ARYA_BE_DIR=/path/to/arya-be npm run test:arya
```

It imports `src/a2a/a2a-client.ts`, `src/kalp/facade/kalp-caller-auth.ts` and `src/kalp/kalp-auth.ts` from that
checkout through a small loader hook (`test/arya/hooks.mjs`) that transpiles Arya's extensionless TypeScript. One
test drives a full conversation with Arya's own per-call service JWT signer (the path Kalp serves), hanging up on
`input-required` like Arya's relay, resuming a finished task from cursor 0, and checking the replay and `task_ended`
answers. A second test runs the client_credentials path and a 429.

### Environment

| Variable | Default | Meaning |
| --- | --- | --- |
| `A2A_PORT`, `A2A_HOST` | `8787`, `127.0.0.1` | Listen address |
| `A2A_PUBLIC_URL` | listen address | Origin in the agent card. Also the token audience: `<url>/oauth/token` |
| `A2A_DB_PATH` | `a2a/data/a2a.db` | SQLite file (`data/` is gitignored) |
| `A2A_CLIENTS` or `A2A_CLIENTS_FILE` | none | JSON array of OAuth clients, see Auth |
| `A2A_DASHBOARD_JWKS` or `A2A_DASHBOARD_JWKS_FILE` | none | Public Ed25519 JWKS of the dashboard approval signer |
| `A2A_METADATA_KEY` | `builder` | Provider key under `message.metadata` |
| `A2A_CLAIM_PREFIX` | metadata key | Prefix of the store, user and mid claims in the client assertion |
| `A2A_PAUSE_AFTER_MS` | `1800000` | How long `input-required` waits before the task is marked paused |
| `A2A_FAKE_STEP_MS` | `300` | Delay between scripted fake events |
| `A2A_AUTH_MODES` | every configured mode | `service_jwt`, `client_credentials`, or both, comma separated |
| `A2A_JWT_JWKS_URL`, or `A2A_JWT_JWKS` / `A2A_JWT_JWKS_FILE` | none | Arya's JWKS for per-call service JWTs (https, or loopback http) |
| `A2A_JWT_ISSUER`, `A2A_JWT_AUDIENCE` | `arya`, `builder` | Required `iss` and `aud` of a service JWT |
| `A2A_JWT_SCOPES` | `app.build app.edit app.read` | Skills a service JWT gets when it carries no `scope` claim |
| `A2A_ALLOWED_STORES` | all | Stores allowed to call, checked on every request and every 30 s on a stream |
| `A2A_RATE_WRITES_PER_MIN`, `A2A_RATE_READS_PER_MIN` | `60`, `1200` | Per store |
| `A2A_STREAMS_PER_APP` | `3` | Open streams per store and app |
| `A2A_MAX_IN_FLIGHT` | `256` | Requests in flight before the server answers 503 |
| `BUILDER_BACKEND` | `fake` | `fake` (scripted) or `sdk` (the Claude Agent SDK backend in `builder-backend/`, configured by its `BUILDER_*` env) |

## Layout

| File | Role |
| --- | --- |
| `src/server.ts` | node:http routes: agent card, token endpoint, JSON-RPC, SSE |
| `src/auth.ts` | Per-call service JWTs from Arya; client_credentials with an EdDSA client assertion; opaque bearer tokens |
| `src/limits.ts` | Per-store rate windows and per-app stream slots |
| `src/contract.ts` | Strict parsing of Arya's messages and validation of every builder output, on the shared `contract/` |
| `src/engine.ts` | Task state machine, idempotency, approvals, pause sweep, events |
| `src/approval.ts` | Dashboard approval signature check |
| `src/store.ts` | `Repository` interface and the SQLite implementation (`node:sqlite`) |
| `src/backend.ts` | `BuilderBackend` interface: events in, events out, per-app memory seam |
| `src/fakeBackend.ts` | Scripted fake that walks the full flow |
| `src/card.ts` | Agent card |

## Protocol

- Agent card: `GET /.well-known/agent-card.json` (ETag, 304 on `If-None-Match`).
- JSON-RPC endpoint: `POST /a2a`, header `A2A-Version: 1.0` required.
- Methods: `SendMessage`, `SendStreamingMessage` (SSE), `GetTask`, `CancelTask`, `ListTasks`, `SubscribeToTask`.
  The four push-config methods answer `-32003 push_unsupported`.
- Body cap 1 MiB (413). Part shape is A2A 1.0: exactly one of `text`, `data`, `url`, `raw`. Roles are `ROLE_USER`
  and `ROLE_AGENT`; states are `TASK_STATE_*`.
- `historyLength: 0` returns no history; absent returns all of it.
- Streams: the first event is the task, then `statusUpdate` and `artifactUpdate` events. Every frame carries
  `id: <seq>`, the task's event sequence; the task frame carries the cursor the stream starts from. The stream stays
  open through `input-required`: a reply re-queues the task and the same stream carries the next events. It closes
  only on a terminal state, the 15 minute lifetime (no frame is written after it), a failed store check (every 30 s),
  a client hang-up, or a write that does not drain in 30 s. A heartbeat comment every 15 s. The first task event of a
  live stream carries no artifacts (read them with `GetTask`); see the Arya notes below.
- Resume: `SubscribeToTask` with `Last-Event-ID: <seq>` or `params.metadata.builder.afterSeq`; the header wins. Events
  after the cursor are replayed in order, then live events follow. If the task has ended but events remain past the
  cursor, the task frame shows `TASK_STATE_WORKING` with `metadata.builder.snapshot: "as-of-cursor"` and the stream
  ends after the replayed terminal status. A terminal task with nothing past the cursor answers `task_ended`.
- Live steps: while a task is `working`, the backend reports what the agent is doing as a `statusUpdate` with
  `status.state: TASK_STATE_WORKING` and `metadata.builder.step: {seq, at, label, kind}` (`contract/schema/step-event.schema.json`).
  Steps are live-only: the frame has no SSE `id`, it is not stored, not replayed on resume, not an artifact and not in
  `history`, so it never counts as the turn's one builder message. A client that reconnects with `Last-Event-ID` gets
  the durable events past its cursor and then only new steps. The engine throttles steps to one per 300 ms per task,
  keeps the latest pending label, drops repeats, drops any label that fails the contract check (including
  secret-looking text), and drops pending steps once the turn emits its message.
- At most 3 open streams per store and app; the fourth is HTTP 429 `too_many_streams` with `Retry-After: 5`.
- A blocking `SendMessage` (no `returnImmediately`) returns as soon as the task is `working`, at most 5 s, well inside
  Arya's 15 s attempt timeout. Questions, plans and progress follow on the stream or through `GetTask`.
- `SendMessage` returns `{task}` with one artifact, `send-result` (`{messageId, taskId, contextId, acceptedAt}`), the
  receipt of that send. The task's own outputs are read with `GetTask` or a stream.
- Rate limits per store: 60 writes (`SendMessage`, `SendStreamingMessage`, `CancelTask`) and 1200 reads per minute;
  over that, HTTP 429 `rate_limited` with `Retry-After` set to the seconds left in the window. Under overload,
  HTTP 503 `unavailable` (reason `overloaded`) with `Retry-After: 5`.

### Task model

One A2A task per app conversation. `contextId` is the `appId`. A `new_request` without `appId` creates a new app and
a fresh `appId`. A `new_request` with an `appId` opens a new task in the same context, so the builder reaches the same
app memory. An app has at most one open task: a second `new_request` while one is open is refused with `app_busy`,
whose `data.taskId` names the open task.

Every task snapshot carries `metadata.contractVersion` and `metadata.builder`:
`{ appId, storeId, mid?, intent, paused, pausedAt?, open: {kind, id} | null, waitingFor?, snapshot? }`.
`waitingFor` is set while `input-required`: `answer` (a question), `approval` (a plan or publish card) or
`continue` (a budget pause). An `input-required` status update carries the same `waitingFor` in
`metadata.builder`.

## Contract

The message types, limits, turn input, STATE.json shape and hashes live in the
repo's shared `contract/` folder (`contract/README.md`). `src/types.ts`
re-exports the message types from there, `src/contract.ts` takes its limits,
id patterns and `planHash` from there, and `src/approval.ts` signs over its
`approvalMessage`. `contract/schema/messages.schema.json` describes the same
shapes as JSON Schema; `contract/test/consistency.test.ts` checks that this
server and the schema accept and refuse the same examples.

### Arya to builder

Each message has exactly one part. Typed messages are a data part `{ "data": { "kind": ... } }`.

| kind | Fields | Needs |
| --- | --- | --- |
| `new_request` | `text` (merchant words, up to 4000 characters), `storeFacts` (object, up to 8 KiB), `appId` (optional) | no `taskId`; scope `app.build`, or `app.edit` with `appId` |
| `answer` | `questionId`, `optionIds` (list), `text` (typed text, verbatim, optional) | `taskId`; the open question |
| `approval` | `cardId`, `hash` (plan hash or version hash), `decision` (`approve` or `reject`), `signature` `{kid?, signedAt, value}` | `taskId`; the open card |
| `cancel` | `reason` (optional) | `taskId` |

A plain text part with no `taskId` is read as a `new_request`. A plain text part on a task waiting for `continue`
resumes it (the backend gets a `continue` event). Any other plain text on an existing task is refused:
`approval_signature_required` while a card waits for approval, `typed_part_required` otherwise. Text such as "yes" or
"approve" never counts as approval.

Provider metadata, required on every message, under `message.metadata.builder`:

```json
{ "storeId": "store-0001", "mid": "optional", "actor": { "userId": "user-0001" }, "channel": "web",
  "chatRef": "optional", "language": "optional", "traceparent": "optional" }
```

Any other key, in the block or beside it, is refused with `invalid_request`. `storeId` and `mid` use the memory id
charset `A-Za-z0-9._:-` (at most 128, no `..`), in the metadata and in the token's `builder_store` and `builder_mid`
claims.

### Builder to Arya

Each output is one artifact with a single JSON data part (`mediaType: application/json`) and `metadata.kind`. Outputs
that change the state are also sent as the task's `status.message`.

| kind | artifactId | Fields | State |
| --- | --- | --- | --- |
| `question` | `question-<questionId>` | `questionId`, `text`, `options` (2 to 5 of `{id, label}`), `allowFreeText`, `multiSelect?`, `why` | `input-required` |
| `plan_card` | `plan-<cardId>` | `cardId`, `planHash` (sha256 hex, see Hashes), `title`, `shopperSees[]`, `merchantControls[]`, `storeData {reads[], changes[]}`, `wontDo[]`, `acceptance[] {id: AC1.., text}`, `scopes[]` (`read_*`/`write_*`) | `input-required` |
| `progress` | `progress` | `text` (one line) | `working` |
| `preview` | `preview` | `url`, `expiresAt` | `working` |
| `test_report` | `test-report` | `passed`, `items[] {name, type: screen or flow, result: pass or fail, screenshots[], note?}` | `working` |
| `publish_card` | `publish-<cardId>` | `cardId`, `version` (`MAJOR.MINOR.PATCH`), `versionHash` (sha256 hex), `goesLive[]`, `canAccess[]` | `input-required` |
| `install_ready` | `install-ready` | `version`, `installUrl?` (first publish only) | `working` |
| `done` | `done` | `summary` (merchant's words), `changes[]`, `version` (semver or `null`) | `completed` |
| `problem` | `problem` | `code` (`out_of_scope`, `needs_info`, `build_failed`, `test_failed`, `platform_error`, `budget_exceeded`, `timeout`, `canceled`, `internal`), `what`, `next`, `retrying`, `limit?` (`budget`), optional `options[] {id, label}` (2 to 5) | `failed`, `working` if `retrying`, or `input-required` waiting for `continue` with `limit: budget` |

A backend that hits a cost, time or turn budget emits `problem` with `code: "budget_exceeded"`, `limit: "budget"` and
`retrying: false`. The task is paused, not failed: it waits for `continue`, as Kalp does with `waitingFor: continue`.

### Rules the server enforces

- One open question or card at a time. A backend that emits a second one gets an error.
- An answer must name the open `questionId` and only offered option ids (one, unless `multiSelect`); free text only
  when `allowFreeText`.
- An approval is valid only with a dashboard signature that verifies and a hash equal to the open card's hash.
- Incoming text is at most 4000 characters (`text_too_long`); 4000 is accepted.
- Idempotent on `messageId` per client and store for 30 days, the way Kalp does it. The fingerprint is the message as
  sent (parts, `taskId`, `contextId`, provider metadata without `traceparent`); `configuration` is not part of it. A
  replay with the same body returns the first `send-result` byte for byte, with the task as it is now, and starts
  nothing. A different body is `idempotency_conflict`. A send still in flight holds its `messageId` for 60 s: a retry
  in that window gets `in_progress` (retryable, 2 s); after 60 s a claim left by a crashed send is taken over.
  Refusals release the claim, so a corrected resend is decided again.
- A task in `input-required` for 30 minutes is marked `paused` (persisted; the backend gets a `pause` event to release
  its sandbox). The next answer or approval clears it and reaches the backend with `resumed: true`.
- `install_ready` only for an approved publish of that version, and only when the app has never been published.
- Every output is validated (lengths, list sizes, https links, no unknown fields) before it reaches Arya.
- A `plan_card` is refused unless `planHash` equals `planHash(card)` from `contract/src/hash.ts`, so the hash the
  dashboard signs is always the hash of what the merchant saw. `versionHash` must be a sha256 hex string.
- A `test_report` with `passed: true` and a failing item is refused.

### Hashes

- `planHash` = sha256 hex of the canonical JSON (keys sorted, no whitespace) of
  `{title, shopperSees, merchantControls, storeData: {reads, changes}, wontDo, acceptance, scopes}`, so the merchant
  approves exactly what the app may do.
- `versionHash` = sha256 hex of the canonical JSON of `{planHash, version, manifestSha256, bundleSha256}`. The server
  cannot recompute it; the backend must.

### Errors

HTTP 200 unless noted. `error.data` is `{ code, reason?, retryable, retryAfterSeconds?, taskId? }`. Application
errors use JSON-RPC code `-32050`, as Kalp does; the spec's own codes are used where the spec has one. `error.message`
is a fixed string per code and never carries request text or detail. `Retry-After` is sent whenever
`retryAfterSeconds` is set.

| data.code | JSON-RPC code | When |
| --- | --- | --- |
| `parse_error`, `invalid_envelope`, `method_not_found` | -32700, -32600, -32601 | Bad JSON-RPC |
| `payload_too_large` | -32600, HTTP 413 | Body over 1 MiB |
| `version_not_supported` | -32009 | `A2A-Version` missing or not 1.0 |
| `unauthorized` | -32050, HTTP 401 | No valid bearer; `WWW-Authenticate: Bearer` |
| `forbidden` (reason `scope`, `merchant` or `store_unavailable`) | -32050, HTTP 403 | Missing scope; store, user or mid not in the token; store not allowed |
| `invalid_request` | -32050 | Unknown field, bad shape |
| `text_too_long` | -32050 | Text over 4000 characters |
| `typed_part_required` | -32050 | Plain text on an existing task |
| `idempotency_conflict` | -32050 | `messageId` reused with another body |
| `in_progress` | -32050, retryable, 2 s | The first send with this `messageId` has not finished |
| `not_found` | -32001 | Unknown task, or another store's task |
| `not_cancelable` | -32002 | Cancel of a terminal task |
| `push_unsupported` | -32003 | Push config |
| `task_ended` | -32050, with `taskId` | Message to a terminal task, or subscribe to one with nothing to replay |
| `app_not_found`, `app_busy` | -32050 | `appId` not of this store; app has an open task |
| `question_closed`, `stale_question`, `invalid_option` | -32050 | No open question; wrong question id; bad options |
| `card_closed` | -32050 | No open card with that id |
| `approval_signature_required` | -32050 | Text or unsigned approval |
| `approval_invalid` (reason `signature`, `expired`, `future`, `no_key`) | -32050 | Signature does not verify |
| `hash_mismatch` | -32050 | Signed hash is not the open card's |
| `rate_limited` | -32050, HTTP 429, retryable | Store over its per-minute writes or reads |
| `too_many_streams` | -32050, HTTP 429, retryable, 5 s | Fourth open stream for one store and app |
| `unavailable` (reason `overloaded` when busy) | -32050, HTTP 503, retryable, 5 s | Overload, or Arya's JWKS cannot be fetched |
| `internal` | -32603, HTTP 500 | Unexpected failure; retry with the same `messageId` |

`task_ended` follows Kalp. The A2A spec's code for this case is `-32004` (`UnsupportedOperationError`); a client that
keys on spec codes should read `data.code` instead.

## Auth

Two modes, each behind config (`A2A_AUTH_MODES`). Both can be on at once.

### Per-call service JWT (the path Kalp serves)

Arya signs a fresh EdDSA JWT for every call and sends it as `Authorization: Bearer <JWT>`; it is verified against
Arya's JWKS (`A2A_JWT_JWKS_URL`). Checks, in order:

- header members only `alg`, `kid`, `typ`; `alg: EdDSA`; `typ`, when present, `JWT`; the key found by `kid`;
- `iss` equals `A2A_JWT_ISSUER`, `aud` equals `A2A_JWT_AUDIENCE` (a string or a one-element list);
- `iat` and `exp` are integers, `exp - iat` at most 300 s, `iat` not in the future (30 s skew), not expired;
- `sub` equals the `store` claim or the `mid` claim; the store is `store`, or `sub` when only `mid` is sent;
- `jti` (16 to 128 of `[A-Za-z0-9._:-]`) works once. Spent jtis are persisted, so a token is refused on a restart too.

`scope` is optional. Without it the token gets the skills in `A2A_JWT_SCOPES`; with it, every scope must be in that
list. There is no user claim: the user is `actor.userId` from the message metadata. A JWKS that cannot be fetched is
HTTP 503 `unavailable` with `Retry-After: 5`, not 401. The store is checked against `A2A_ALLOWED_STORES` on every
request and every 30 s on an open stream.

### client_credentials

OAuth 2 `client_credentials` with a JWT client assertion (RFC 7523), Ed25519 only, at `POST /oauth/token`:

```
grant_type=client_credentials
client_assertion_type=urn:ietf:params:oauth:client-assertion-type:jwt-bearer
client_assertion=<JWT>
scope=app.build app.read
```

Assertion header `{alg: EdDSA, kid}`; claims `iss = sub = clientId`, `aud = <public url>/oauth/token`, `iat`,
`exp` (at most 300 s after `iat`), a unique `jti` (replays refused), `scope` (space separated, equal to the form
`scope` when sent), `builder_store`, `builder_user`, and optionally `builder_mid`. This is the shape Arya's
`signKalpAssertion` already produces, with `kalp_` claims; set `A2A_CLAIM_PREFIX=kalp` to accept those unchanged.

The reply is `{access_token, token_type: "Bearer", expires_in: 900, scope}`. Tokens are opaque, stored hashed, and
carry the client, store, user, optional mid and scopes. Errors: 400 `invalid_grant`, `invalid_scope`,
`unsupported_grant_type`; 401 `invalid_client`.

Scopes:

| Scope | Allows |
| --- | --- |
| `app.build` | `new_request` without `appId`, and every answer, approval and cancel on build tasks |
| `app.edit` | `new_request` with `appId`, and every answer, approval and cancel on edit tasks |
| `app.read` | `GetTask`, `ListTasks`, `SubscribeToTask` |

Client config (`A2A_CLIENTS`):

```json
[{ "clientId": "arya-prod", "jwksUrl": "https://arya.example/.well-known/jwks.json", "scopes": ["app.build", "app.edit", "app.read"] }]
```

`jwks` (inline) may replace `jwksUrl`. A remote JWKS is cached for an hour and refetched at most once a minute for an
unknown kid.

### Merchant identity

The token decides the merchant. `message.metadata.builder.storeId` and `actor.userId` must equal the token's store
and user; `mid` is accepted only when it equals the token's `builder_mid` claim. Tasks, lists and reads are scoped
to the token's client and store. The task keeps `storeId`, `mid` and `userId`.

### Approvals: stricter than Kalp

Kalp lets any text reply wake a waiting run; the model reads it and decides whether it was approval. Only acts with a
real-world effect (publishing, adopting a brand) must trace back to a message the store owner typed in Kalp's own UI,
so a "yes" relayed by Arya cannot publish there either, but it can approve a plan.

This server keeps signed approvals for both gates. The plan card and the publish card each need a dashboard
signature over the card id, the hash of what the merchant saw, the decision and the store. Text never approves
either gate, whoever relays it: "yes", "approve", "Yes, make the store live" and "continue" on a card all answer
`approval_signature_required` and leave the card open (`test/rules.test.ts`, `test/kalp.test.ts`). The one place
text wakes a task is a budget pause waiting for `continue`, which approves nothing.

### Dashboard approval signature

The dashboard (not Arya) signs, with Ed25519, the UTF-8 bytes of:

```
ratio-builder-approval/v1\n<cardId>\n<hash>\n<decision>\n<storeId>\n<signedAt>
```

`signature.value` is the base64url signature, `signature.signedAt` the ISO time it was signed (accepted for 10
minutes, 60 s skew), `signature.kid` the key id in `A2A_DASHBOARD_JWKS`. `storeId` is the task's store, so a
signature for one store never approves another.

## What Arya must configure

1. Egress allowlist entry for the builder origin (card URL, `/a2a`, and `/oauth/token` if client_credentials is used).
2. Per-call service JWTs, as for Kalp: Arya's `ServiceJwtCallerAuth` with `aud: builder` (or our configured
   audience), and Arya's JWKS URL set here as `A2A_JWT_JWKS_URL`. No token exchange is needed.
3. Or, for client_credentials: an OAuth client id registered here, with Arya's JWKS URL and the scopes
   `app.build app.edit app.read`, and token intents build = `app.build app.read`, edit = `app.edit app.read`.
4. Provider metadata key `builder` (`message.metadata.builder`).
5. A builder profile beside Kalp's: data parts allowed outbound (Kalp's profile is text only), the artifact kinds
   above, `contextId = appId` for edits, and the error table above (including `-32050` application errors on HTTP 200,
   which the generic client reports as `unknown` until a profile reads `data.code`).
6. The dashboard approval flow: the card id and hash shown to the merchant, signed by the dashboard key.

## A2A spec and Arya's client

Checked against a2a-protocol.org (v1.0) and `GoKwik/arya-be`. Where they differ:

1. **status.message.** The spec puts the agent's prompt for `input-required` in `status.message`. Arya's codec
   (`decodeTask`) reads only `status.state`, so every typed output is also an artifact, the way Kalp does it.
2. **Stream close on input-required.** The spec requires closing on terminal states and says nothing for interrupted
   ones. Kalp keeps the stream open and so does this server; Arya's stream machine passes the `input-required`
   status through and keeps reading.
3. **Artifacts in the first stream event.** Arya treats artifacts on a live task snapshot as unfinished bases, so a
   later terminal event fails with `incomplete-artifacts`. The first task event of a live stream therefore carries no
   artifacts. The spec does not forbid them.
4. **`final` on status updates.** Removed in v1.0; Kalp's fake still sends it. This server does not.
5. **Messages to a terminal task.** The spec says `UnsupportedOperationError` (-32004); Kalp uses `-32050 task_ended`,
   and so does this server, with `data.taskId`.
6. **Application errors.** `-32050` is outside the spec's named codes (allowed in the server range). Arya's generic
   client classes it as `unknown` for a write; only a provider profile makes it definite.
7. **Missing A2A-Version.** The spec reads a missing header as 0.3 and requires `VersionNotSupportedError`; this
   server follows that. Arya always sends `1.0`.
8. **Approval proof.** Arya's existing publish assertion signs only `{iat, exp, nonce}` with Arya's own key; it does
   not bind card, hash, decision or merchant, and it is Arya's signature, not the dashboard's. This contract needs
   the dashboard signature above.
9. **Idempotency** is not in the spec; it follows Kalp: the first answer replayed byte for byte with the current task,
   no duplicate flag.

The official JS SDK (`@a2a-js/sdk` 1.3) was considered and not used: it brings Express and its own task store and
executor model, and the hard parts here (idempotency, typed errors, signed approvals, Arya's stream rules) sit
outside it. The wire shapes follow the spec and are checked against Arya's real client.

## Open questions for the Arya team

1. How does a GoKwik `storeId` map to a Ratio `mid`? Can the token carry the Ratio mid (`builder_mid`), and who is
   the source of truth for that mapping?
2. Can the dashboard sign approvals (key custody, `kid` rotation, where the JWKS is published), and can Arya pass the
   signature through untouched?
3. Will Arya add a builder profile that sends data parts, or should the builder accept structured text?
4. Our audience for service JWTs: `builder`, or another literal?
5. Claim names in the client assertion: neutral (`store`, `user`, `mid`) or provider prefixed?
6. Any admission limits beyond Kalp's 60 writes and 1200 reads per store per minute (per user, per service)?
7. Should `answer` carry a question `revision`, as Kalp's questions do?
8. How should Arya show `preview` links and screenshots, which Kalp never projects?
9. Message id format: Arya sends UUIDv7 to Kalp; should we require it?

## Plugging in the real builder

`BuilderBackend.handle(input, ctx)` receives one event (`new_request`, `answer`, `approval`, `cancel`, `pause`,
`continue`) and
calls `ctx.emit(output)` for each output. `ctx` carries the task id, a `turnId`, `appId`, merchant, intent, the
published version, an `AbortSignal` (aborted on cancel), and `ctx.memory`, the per-app memory seam for
`.builder/STATE.json`, `.builder/PLAN.md` and `.builder/DECISIONS.md` (SQLite today). The event plus those fields is
the shared turn input (`contract/schema/turn-input.schema.json`, `toTurnInput`).

- `turnId` is the A2A `messageId` when it is a safe memory id, otherwise `msg-<sha256 prefix>`; pause and cancel get
  `pause-<taskId>-<ms>` and `cancel-<taskId>`. It is stable across retries, so it can be the `builder-memory` turn id.
- An `approval` event reaches the backend only after the signature, store, age and hash checks, and always carries
  `verified: true` and the open card's hash. The backend should then call `builder-memory`'s `recordApproval`.
- On a budget limit, emit `problem` with `limit: "budget"`; the merchant's `continue` comes back as a `continue` event.
- The scripted fake writes a STATE.json that matches `contract/schema/state.schema.json` and computes both hashes with
  the shared functions.

Next steps:

1. Implement `AppMemory` over S3 (`s3://<bucket>/apps/<appId>/.builder/STATE.json`, `PLAN.md`, `DECISIONS.md`).
2. Write a `ClaudeCodeBackend`: on `new_request`, start or resume an E2B sandbox and a Claude Code session for the
   `appId` (reuse `src/services/runner.ts`), load memory, and map the session's structured outputs to the output
   kinds above; on `pause`, persist memory and pause the sandbox; on `cancel`, stop the session.
3. Compute `planHash` with `contract/src/hash.ts` from the card and `versionHash` from the plan hash, version,
   manifest and bundle, so the signed hash pins exactly what was approved; publish through the developer portal only
   after an approved `publish_card`.
4. Swap `SqliteRepository` for Postgres or DynamoDB behind `Repository`, and run the engine's serial queue per task
   with a row lock or conditional write when there is more than one instance.
5. Select the backend by env in `src/main.ts`.
