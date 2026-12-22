# builder-memory

Per-app memory for the private-app Builder agent.

Every Builder turn is a fresh Claude Code session in a fresh E2B sandbox. Nothing carries over between turns, so the builder writes a small set of files for its future self. When the merchant comes back weeks later with "make the popup wait 10 seconds", the next turn loads these files and knows the app, the approved plan, every past answer and the live version without asking again.

This is not the chat transcript. It is one set of files per app, stored in S3 next to the app's code, loaded at the start of every turn and saved at the end.

The package does not depend on the A2A server or on `src/`. It imports the shared STATE.json types, phases, id patterns and file names from the repo's dependency-free `contract/` folder; `contract/schema/state.schema.json` is the JSON Schema of the same shape. A builder backend calls it at turn start and turn end.

## Layout

```
s3://<bucket>/apps/{appId}/
  draft/                 code being changed now (managed elsewhere, listed in the context)
  .builder/
    STATE.json           phase, live version, draft version, open question, kit version, A2A ids, timestamps
    PLAN.md              approved plan, in the merchant's words
    PRD.md               technical spec
    DECISIONS.md         every answer and why (append-only)
    CHANGELOG.md         "1.2.0 (2026-12-01): popup waits 10 s" (append-only)
    conversation.md      rolling summary of past chats, not the transcript
    LEASE.json           single-writer lease (holder turn, expiry, ETags read at turn start)
  releases/<semver>/     frozen releases, e.g. releases/1.2.0/ (read-only, listed in the context)
```

The local backend uses the same keys under a directory (`BUILDER_MEMORY_DIR`, default `data/builder-memory`).

## Schemas

### STATE.json

```json
{
  "schemaVersion": 1,
  "appId": "app-7f3a9c",
  "phase": "live",
  "pausedFrom": null,
  "merchant": { "storeId": "store-1", "mid": "mid-42" },
  "liveVersion": "1.2.0",
  "draftVersion": null,
  "openQuestion": null,
  "kitVersion": "1.4.0",
  "a2a": { "taskId": "task-1", "contextId": "ctx-1" },
  "work": {
    "mode": "change",
    "plan": { "cardId": "plan-4", "hash": "<sha256 hex>", "approvedHash": "<sha256 hex>" },
    "release": { "cardId": "publish-3", "version": "1.2.0", "hash": "<sha256 hex>", "approvedHash": "<sha256 hex>", "testsPassed": true },
    "slices": [{ "id": "S1", "title": "settings and admin", "status": "done" }],
    "attempts": { "turns": 6, "fix": {} }
  },
  "createdAt": "2026-11-20T09:00:00.000Z",
  "updatedAt": "2026-12-01T10:00:00.000Z",
  "lastTurnAt": "2026-12-01T10:00:00.000Z",
  "lastTurnId": "turn-17"
}
```

- `phase` is one of `intake`, `discovery`, `plan_pending`, `building`, `reviewing`, `testing`, `publish_pending`, `publishing`, `live`, `paused`, `failed`. Anything else is rejected.
- `schemaVersion` must be `1`. A future version is rejected rather than guessed at.
- Unknown fields are rejected.
- `openQuestion` is `{ id, text, options: [{ id, label }] (2 to 5, as in the A2A question), askedAt }` or `null`.
- `liveVersion` and `draftVersion` are semver strings `MAJOR.MINOR.PATCH` or `null`, the same version the merchant sees on the publish card (`work.release.version`) and the name of the release folder (`releases/<semver>/`).
- `work` holds the builder kit's working state: `mode` (`new`, `change`, `debug`), the plan gate (`cardId`, `hash`, `approvedHash`), the release gate (`cardId`, `version`, `hash`, `approvedHash`, `testsPassed`), up to 20 build `slices`, and `attempts` (`turns`, `fix` per check). Hashes are sha256 hex from `contract/src/hash.ts`. A gate is open when `approvedHash` equals `hash`.
- `pausedFrom` is set only while `phase` is `paused`, so `resume` can restore it.
- Ids (`storeId`, `mid`, A2A ids, turn ids) are `A-Z a-z 0-9 . _ : -`, at most 128 chars.

### DECISIONS.md

Readable markdown. Each entry is followed by one machine-readable line, which is the source of truth:

```
### D3: How long should the popup wait?
- Answer (verbatim):
  > 10 seconds
- Reason: Merchant said 5 s felt pushy
- Turn: turn-17 at 2026-12-01T10:00:00.000Z
<!-- entry {"id":"D3","question":"...","answer":"10 seconds","reason":"...","at":"...","turnId":"turn-17"} -->
```

Fields: `id` (auto `D1`, `D2`, ... when omitted), `question`, `answer` (verbatim, after secret stripping), `reason`, `at`, `turnId`.

### CHANGELOG.md

```
- 1.2.0 (2026-12-01): popup waits 10 s
<!-- entry {"version":"1.2.0","summary":"popup waits 10 s","at":"2026-12-01T10:00:00.000Z"} -->
```

Fields: `version` (semver `MAJOR.MINOR.PATCH`, strictly increasing in semver order, so `1.10.0` is newer than `1.9.0`), `summary` (one line, at most 200 chars, merchant words), `at`.

### Size caps

| File | Cap (chars) |
| --- | --- |
| STATE.json | 16,000 |
| PLAN.md | 12,000 |
| PRD.md | 64,000 |
| DECISIONS.md | 512,000 |
| CHANGELOG.md | 128,000 |
| conversation.md | 12,000 |

A write over the cap fails with `too_large` before anything is written. Caps can be changed with the `caps` option.

## Turn protocol

```ts
const mem = new BuilderMemory({ storage, leaseTtlMs: 15 * 60_000, budgetChars: 12_000 });
```

### `beginTurn(appId, turnId, { budgetChars? })`

1. Validates `appId` and `turnId`, and checks the app exists.
2. Takes the per-app lease. `LEASE.json` is created with `If-None-Match: *`, or replaced with `If-Match: <etag>` when the previous lease is released or expired. A live lease held by another turn fails with `lease_held`.
3. Loads every memory file, lists `draft/` and `releases/`.
4. Writes the ETag of every memory file into the lease (again with `If-Match`), so `endTurn` can run in another process.
5. Returns a context bundle: `state`, `plan`, `prd`, `decisions`, `changelog`, `conversation`, `draftFiles`, `releases`, `kitVersion`, `files` (S3 keys) and `prompt`.

`prompt.markdown` is a ready-to-insert block, wrapped in `<app_memory app=".." kit="..">`, kept within `budgetChars` (default 12,000). When it is over budget, older history goes first, in this order, re-measuring after each step:

1. changelog to the latest 10, draft list to 40 files, conversation summary to its latest 2,000 chars
2. decisions to the latest 10
3. changelog to 3, PRD to its first 2,000 chars, conversation to 600 chars, draft list to 10
4. PRD and conversation omitted (pointer to the file left in place)
5. decisions to 5, changelog to 1, draft list omitted, decisions to 3, changelog omitted, decisions to 1

STATE, the open question and PLAN are never trimmed. Every trim is recorded in `prompt.trimmed` (`{ section, kept, total, unit }`) and listed at the bottom of the block under "Trimmed to fit", so the agent knows to open the full file. Only if STATE plus PLAN plus the latest decision still do not fit is the block cut hard at the budget; `prompt.hardCut` is then `true`.

### `endTurn(appId, turnId, updates)`

```ts
type TurnUpdates = {
  state?: { phase?, liveVersion?, draftVersion?, openQuestion?, a2a?: { taskId?, contextId? }, merchant?: { mid },
            work?: { mode?, plan?: { cardId?, hash? }, release?: { cardId?, version?, hash?, testsPassed? }, slices?, attempts? } };
  decisions?: { id?, question, answer, reason, at? }[];
  changelog?: { version, summary, at? };
  conversationSummary?: string;
  plan?: string;
  prd?: string;
};
```

1. Checks the caller still holds the lease and renews it with `If-Match`. If another turn took it over, the call fails with `lease_lost` and nothing is written.
2. Validates the patch, strips secrets from every free-text field, builds the new files and checks size caps.
3. Preflight: every file it is about to write must still have the ETag recorded at `beginTurn`. Any difference fails with `conflict` before a single write.
4. Writes each file with `If-Match` on that ETag (`If-None-Match: *` for a file that did not exist), STATE last. A precondition failure here also fails with `conflict` and names the file and what was already written.
5. Releases the lease.

Append-only rules for DECISIONS and CHANGELOG: new content is always "every existing entry, unchanged, then the new ones", and is checked before writing. Re-sending an entry with the same id and content is a no-op (safe retries); a different entry under an existing id or version fails with `append_only_violation`. A conflicting update never replaces the file, so earlier entries are never lost.

A `conflict` releases the lease: the backend should start a new turn and redo the work on fresh memory. A validation error keeps the lease, so the same turn can call `endTurn` again with corrected updates.

`STATE.phase` cannot be set to `paused` through a patch, `kitVersion` cannot be changed through a patch, and `work.plan.approvedHash` and `work.release.approvedHash` cannot be set through a patch. `work.plan` and `work.release` merge field by field; `slices` and `attempts` are replaced whole.

### Other calls

| Call | What it does |
| --- | --- |
| `createApp(appId, { storeId, mid? }, kitVersion, { a2a? })` | Writes the first STATE (`phase: intake`) with `If-None-Match: *`. Fails with `already_exists`. |
| `abortTurn(appId, turnId)` | Releases the lease without writing. |
| `renewLease(appId, turnId)` | Extends the lease for long turns. Call it every few minutes. |
| `recordDecision(appId, turnId, decision)` | Appends one decision. Works inside the open turn with the same `turnId`, or takes its own short lease. |
| `recordApproval(appId, turnId, gate, { hash, verified, decision })` | Opens the `plan` or `publish` gate: sets `approvedHash`. Refuses unless `verified` is `true`, `decision` is `approve` and `hash` is the current gate hash; the publish gate also needs `testsPassed` and an approved plan. Call it with the A2A `approval` event. |
| `recordRelease(appId, version: string, summary, { turnId? })` | Appends to CHANGELOG, sets `liveVersion`, `phase: live`, clears the open question and a draft version that is now released. The version must be newer than the live one. |
| `pause(appId, { reason?, turnId? })` / `resume(appId, { turnId? })` | `paused` with `pausedFrom`, and back. A reason is recorded as a decision. A paused app refuses phase changes until resumed. |
| `upgradeKit(appId, turnId, kitVersion, reason)` | The only way to change the pinned kit. Records a decision. |
| `readAll(appId)` | Reads memory without a lease (for dashboards and support). |

Errors are `MemoryError` with a `code`: `invalid_app_id`, `invalid_turn_id`, `invalid_path`, `invalid_input`, `invalid_state`, `not_found`, `already_exists`, `lease_held`, `lease_lost`, `conflict`, `too_large`, `append_only_violation`.

## Kit pin

STATE records `kitVersion` at `createApp`. The backend must start every turn with that kit, not the newest one, so a new kit release never silently changes how an existing app is built. Moving an app to a new kit is an explicit `upgradeKit` call, which leaves a decision behind.

## Safety

- `appId` must match `^[a-z0-9][a-z0-9_-]{2,63}$`. Turn ids and other ids have their own pattern.
- Keys are built from validated segments only. `..`, `.`, empty segments, backslashes, NUL and absolute paths are rejected by both backends, and the filesystem backend also checks the resolved path stays under its root. Symlinks in `draft/` are not followed.
- Secrets are stripped from every free-text field before writing, and again from the prompt block when it is built: private key blocks, credentials in URLs, AWS access keys, Anthropic, OpenAI, Stripe, GitHub, GitLab, Slack and Google keys, JWTs, `Bearer` and `Basic` headers, `password=`, `api_key:`, `token=` style pairs, hex runs of 32 or more chars, and long high-entropy base64 strings. Each is replaced with `[REDACTED]` and the count is returned as `redactions`. Memory is loaded into prompts, so it must never hold secrets. The patterns favour over-redaction; prose such as "the password is hunter2" without a separator is not caught, so the agent prompt should still tell the builder never to write credentials to memory.
- Every file has a size cap.

## Using it from the builder backend

```ts
import { memoryFromEnv } from '../builder-memory/src/index.ts';

const mem = memoryFromEnv();

export async function runBuilderTurn(appId: string, turnId: string, merchantMessage: string) {
  const ctx = await mem.beginTurn(appId, turnId);
  const kit = await loadKit(ctx.kitVersion);
  const sandbox = await startSandbox(kit);
  await copyIntoSandbox(sandbox, ctx);
  const keepAlive = setInterval(() => mem.renewLease(appId, turnId).catch(() => undefined), 5 * 60_000);
  try {
    const result = await runClaudeCode(sandbox, {
      systemPrompt: `${kit.systemPrompt}\n\n${ctx.prompt.markdown}`,
      userMessage: merchantMessage,
    });
    return await mem.endTurn(appId, turnId, result.memoryUpdates);
  } catch (e) {
    await mem.abortTurn(appId, turnId).catch(() => undefined);
    throw e;
  } finally {
    clearInterval(keepAlive);
  }
}
```

What the backend has to do:

1. Call `createApp` when Arya hands over a new request, with the merchant's store id and the current kit version.
2. Use one stable `turnId` per turn (for example the A2A message id), so retries are idempotent.
3. At turn start, call `beginTurn`, start the sandbox with `ctx.kitVersion`, put `ctx.prompt.markdown` into the agent's prompt, and copy the full memory files into the sandbox at `.builder/` (the prompt block points there when it trims).
4. Have the agent produce its memory updates as structured output (for example a final JSON file such as `.builder/updates.json` in the sandbox), read it, and pass it to `endTurn`. The agent should not write to S3 itself.
5. Call `renewLease` during long turns, `abortTurn` when the turn dies without results, and on `conflict` or `lease_lost` start a new turn instead of retrying the write.
6. Call `recordRelease` when a version is published, and `pause` or `resume` when the merchant asks.
7. Store `a2a.taskId` and `a2a.contextId` through `state.a2a` so the A2A server can map a returning merchant to the app.

## Configuration

| Env | Default | Meaning |
| --- | --- | --- |
| `BUILDER_MEMORY_STORE` | `CODE_STORE`, else `local` | `local` or `s3` |
| `BUILDER_MEMORY_DIR` | `$DATA_DIR/builder-memory` | Root for the local backend |
| `BUILDER_MEMORY_BUCKET` | `S3_BUCKET` | Bucket for the S3 backend |
| `S3_ENDPOINT`, `S3_REGION`, `S3_ACCESS_KEY`, `S3_SECRET_KEY` | as in `src/config.ts` | Same settings the control plane's code store uses |

With `S3_ENDPOINT` set (local S3), the bucket is created on first use. Against AWS it is not; the bucket must exist.

## S3 conditional writes and the local S3

The lease and every memory write rely on S3 conditional writes (`If-None-Match: *` and `If-Match: <etag>` on `PutObject`). AWS S3 supports both and evaluates them atomically.

Tested locally:

- MinIO: atomic. Eight concurrent conditional puts on one key, 30 rounds: exactly one winner every round.
- SeaweedFS 3.97 (the image in `docker-compose.s3.yml`): the headers are honoured (a stale ETag gets 412), but the check is not atomic. In the same race test every round had several winners. The lease protocol still caught every race in the test suite, because acquiring takes two fenced writes, but that is not a guarantee. For SeaweedFS, set `leaseSettleMs` (for example 300): after acquiring, the lease is re-read after that delay and the turn only proceeds if the stored lease is still its own. This is a best-effort fallback for local development only.

## S3 bucket settings for production

- Versioning on. Every overwrite of a memory file keeps the previous version, so a bad turn can be rolled back and append-only files can be audited.
- Object Lock on the bucket (it must be enabled at creation), with a default retention applied to `releases/` only, in governance or compliance mode. Memory files under `.builder/` must stay overwritable. Because default retention is bucket-wide, either put releases in a separate locked bucket, or set retention per object on upload of `releases/<semver>/*`.
- Block all public access, SSE-KMS encryption, TLS only (`aws:SecureTransport`).
- A lifecycle rule that expires noncurrent versions of `.builder/LEASE.json` after a day, and of other `.builder/` files after 90 days.
- Least-privilege IAM, limited to the control plane role:

```json
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Sid": "MemoryReadWrite",
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject"],
      "Resource": "arn:aws:s3:::<bucket>/apps/*/.builder/*"
    },
    {
      "Sid": "ListDraftAndReleases",
      "Effect": "Allow",
      "Action": "s3:ListBucket",
      "Resource": "arn:aws:s3:::<bucket>",
      "Condition": { "StringLike": { "s3:prefix": ["apps/*/draft/*", "apps/*/releases/*"] } }
    }
  ]
}
```

Attach it to the control plane role only, and add a bucket policy that denies `s3:PutObject` and `s3:DeleteObject` on `apps/*/.builder/*` for every other principal. The E2B sandbox never gets S3 credentials: the backend copies memory in and reads updates out.

## Tests

```
npm run memory:typecheck
npm run memory:test
```

The S3 suite runs when `BUILDER_MEMORY_TEST_S3_ENDPOINT` is set. With a throwaway local S3:

```
docker run -d --rm --name bm-s3 -p 127.0.0.1:19000:9000 \
  -e MINIO_ROOT_USER=bmtestkey -e MINIO_ROOT_PASSWORD=bmtestsecret \
  cgr.dev/chainguard/minio:latest server /tmp/data
BUILDER_MEMORY_TEST_S3_ENDPOINT=http://127.0.0.1:19000 node --test builder-memory/test/memory.s3.test.ts
docker stop bm-s3
```

`BUILDER_MEMORY_TEST_S3_ACCESS_KEY`, `BUILDER_MEMORY_TEST_S3_SECRET_KEY` and `BUILDER_MEMORY_TEST_LEASE_SETTLE_MS` override the defaults.
