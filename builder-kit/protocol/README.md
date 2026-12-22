# Turn protocol

Every Builder turn is a fresh Claude Code session in an E2B sandbox. Nothing
survives between turns except the app's memory under `.builder/` in S3 and the
app's code.

The contract is shared with the A2A server (`a2a/`) and the memory layer
(`builder-memory/`). It lives in `contract/` at the repo root:

| What | Source of truth | Copy here |
|---|---|---|
| Messages to and from Arya | `contract/schema/messages.schema.json`, enforced by `a2a/src/contract.ts` | `messages.schema.json` |
| Turn input | `contract/schema/turn-input.schema.json`, built by `a2a/src/engine.ts` | `turn-input.schema.json` |
| Backend input events (runtime alerts, install results; not A2A) | `contract/schema/backend-events.schema.json`, `validateBackendEvent` in `contract/src/events.ts` | `backend-events.schema.json` |
| STATE.json | `contract/schema/state.schema.json`, enforced by `builder-memory/src/schema.ts` | `state.schema.json`, fields in `state.md` |
| Plan and version hashes | `contract/src/hash.ts` | `hash.ts` re-exports it |

The copies here are what the sandbox reads; `protocol.test.ts` fails if they
drift from `contract/`. Change `contract/` first, then copy.

## One turn

1. **Read memory.** The harness puts `<app_memory>` in the prompt and the full
   files in `.builder/`. `STATE.json` wins over the conversation.
2. **Read the turn input** (`turn-input.schema.json`, at `.builder/turn.json`).
   `event.kind` is one of `new_request`, `answer`, `approval`, `cancel`,
   `pause`, `continue` (a chained turn the backend starts itself, or the
   merchant continuing after a budget pause),
   `runtime_alert` or `install_result` (backend events from the runtime and
   the installer, never from Arya).
3. **Pick the skill** from `STATE.phase` and the event (routing table).
4. **Do one step.** One question, one plan, one build slice, one review, one
   test run, one publish. Stop early rather than run out of time.
5. **End the turn with one call**: `mcp__builder__emit_message` with
   `message` (exactly one message from `messages.schema.json`) and `memory`
   (the memory layer's `TurnUpdates`: `state` patch, `decisions`, `plan`,
   `prd`, `conversationSummary`). The message and the memory are applied
   together or not at all; the tool validates both and refuses a second
   message. Then stop. `.builder/message.json` is the fallback. A turn that
   ends without a message is nudged once, then fails.
6. **Save mid-turn only when needed** with `mcp__builder__record_memory`
   (same `TurnUpdates`, calls merge with each other and with the `memory` of
   `emit_message`): for a long turn you might not finish, or when the updates
   plus the message would pass about 48 KB. Memory is written only through
   these two tools; `.builder/` is read-only to the agent. Never edit
   `.builder/STATE.json` in place: the backend applies the patch with
   `endTurn`, which validates it.

The kit itself (this folder, the checks and the platform types) sits outside
the app workspace, at the path given in `<kit_dir>` in the user message, and
is read-only. `mcp__builder__run_checks` runs the checks on the workspace.

The backend, not the agent, owns these fields: the gate hashes from the cards
you emit (`work.plan`, `work.release`), `openQuestion` from a question,
`testsPassed` from a test report, and the `versionHash` on a publish card,
which it recomputes from a frozen copy of the build. Publish deploys only that
frozen copy, and every gate is checked again by code before a build or a
publish step runs.

If a step fails, still do 5 and 6: record what happened and write `problem`
or `progress`.

## Routing

| `STATE.phase` | Event | Skill | Ends with |
|---|---|---|---|
| `intake` | `new_request` | intake | `question`, or `problem` (refuse or redirect) |
| `discovery` | `answer` | discovery | `question`, or hands over to plan-writer in the same turn |
| `plan_pending` | `continue` | plan-writer | `plan_card` |
| `plan_pending` | `approval`, `cardKind: plan_card`, `decision: reject` | discovery | `question` asking what to change |
| `plan_pending` | `approval`, `cardKind: plan_card`, `decision: approve` | builder | `progress` |
| `building` | `continue` | builder | `progress` or `preview` |
| `reviewing` | `continue` | reviewer | `progress` |
| `testing` | `continue` | tester | `test_report` |
| `publish_pending` | `continue` after a passing report | publisher | `publish_card` |
| `publish_pending` | `approval`, `cardKind: publish_card`, `decision: approve` | publisher | `install_ready` then `done`, or `done` |
| `publish_pending` | `approval`, `cardKind: publish_card`, `decision: reject` | publisher | `done` with the version still private |
| `live` | `new_request` (edit task) | change-request or debugger | `question`, `plan_card`, `progress`, `done` |
| `live` | `runtime_alert` | debugger | `progress`, `plan_card` or `problem` |
| `publishing`, `live` | `install_result` with `ok: false` | publisher | `problem` with code `platform_error` |
| `publishing`, `live` | `install_result` with `ok: true` | none | no message; save memory only |
| any | `cancel` | none | no message; save memory only |
| any | `pause` | none | no message; save memory only |

A merchant who comes back to a live app starts a new A2A task (`intent:
app.edit`, same `appId`), so the event is `new_request`. Bug reports go to
debugger, everything else to change-request.

## Message kind to A2A task state

The A2A server sets the task state from the message (`taskStateAfter` in
`contract/src/messages.ts`):

| Message | Task state | Harness does next |
|---|---|---|
| `question`, `plan_card`, `publish_card` | `input-required` | waits for the merchant |
| `progress`, `preview`, `test_report` | stays `working` | starts the next turn at once (`continue`) |
| `install_ready` | stays `working` | finishes the publish turn, then `done` |
| `done` | `completed` | closes the task |
| `problem` with `retrying: true` | `working` | retries |
| `problem` with `retrying: false` | `failed` | closes the task |

Every `problem` carries a `code`: `out_of_scope` (refuse or redirect),
`needs_info`, `build_failed`, `test_failed`, `platform_error`,
`budget_exceeded`, `timeout`, `canceled` or `internal`. It may carry
`options`, 2 to 5 `{id, label}` next steps shaped like a question's options,
for Arya to offer the merchant. The task state still follows `retrying`.
Never set `limit`: the backend alone adds `limit: "budget"` when a task hits
its spending, step or time limit, and the task then waits for `continue`.

Only one question or card is open at a time; the server refuses a second one.
`install_ready` is accepted only after an approved `publish_card` for that
version, and only for the app's first publish. After `cancel` the task is
already canceled: any message is refused, so write memory only.

Auto-continue is capped: at most 20 chained turns per task
(`STATE.work.attempts.turns`) and at most 3 fix attempts per failing check
(`STATE.work.attempts.fix.<id>`). Past the cap, write `problem` with
`retrying: false` and say in `next` what the merchant can do.

## The two gates

| Gate | Opened by | Closed by | Checked by |
|---|---|---|---|
| Plan approval | plan-writer writes `plan_card`; `planHash = planHash(card)`; patch `work.plan = {cardId, hash}` | an `approval` event, `cardKind: plan_card`, `decision: approve` | the backend calls `recordApproval(appId, turnId, "plan", event)`; builder refuses unless `work.plan.approvedHash == work.plan.hash` |
| Publish confirmation | publisher writes `publish_card`; patch `work.release = {cardId, version, hash, testsPassed}` | an `approval` event, `cardKind: publish_card`, `decision: approve` | `recordApproval(..., "publish", ...)` needs a passing report and the plan still approved; publisher refuses unless `work.release.approvedHash == work.release.hash` |

- The dashboard signs a tap; the A2A server verifies the signature, the store,
  the age, and that the signed hash equals the open card's hash. Only then
  does an `approval` event reach the builder, always with `verified: true`.
  The builder never verifies signatures.
- `approvedHash` cannot be set through `updates.json`; only `recordApproval`
  sets it, and only to the current hash.
- Merchant text never opens or closes a gate, whatever it says. Plain text on a
  task with an open card is refused by the server.
- Any edit to the plan card changes `planHash`, so `approvedHash` no longer
  matches and the gate is closed. Any code change after the publish card
  changes `versionHash` the same way.
- A replayed tap is dropped by the server's idempotency on `messageId`.

## Hashes

`contract/src/hash.ts`, re-exported by `hash.ts`:

- `canonicalJson`: keys sorted, no whitespace, `undefined` keys dropped.
- `planHash(card)` = sha256 hex of `canonicalJson({title, shopperSees,
  merchantControls, storeData: {reads, changes}, wontDo, acceptance: [{id,
  text}], scopes})`, everything the merchant sees on the card, including the
  acceptance items `AC1..ACn` and the Ratio scopes the app may use. The
  merchant approves exactly what the app may do. The A2A server recomputes it and refuses a
  `plan_card` whose `planHash` does not match.
- `versionHash` = sha256 hex of `canonicalJson({planHash, version,
  manifestSha256, bundleSha256})`. Versions are semver `MAJOR.MINOR.PATCH`
  everywhere: the publish card, `STATE.liveVersion`, `STATE.draftVersion`,
  CHANGELOG entries and the release folder `releases/<semver>/`.
- The dashboard signs `ratio-builder-approval/v1\n<cardId>\n<hash>\n<decision>\n<storeId>\n<signedAt>`
  (`approvalMessage`).

```bash
node protocol/hash.ts plan examples/plan_card.json
```

## Memory files the skills read

| File | Written by | Read by |
|---|---|---|
| `STATE.json` | backend, from `updates.json` `state` | every skill (`state.md`) |
| `conversation.md` | `conversationSummary` every turn | intake, discovery, change-request |
| `PRD.md` | plan-writer, change-request (`prd`) | builder, reviewer, tester |
| `PLAN.md` | plan-writer (`plan`) | builder, reviewer, tester, publisher |
| `DECISIONS.md` | any skill (`decisions`), append only | plan-writer, change-request, debugger |
| `CHANGELOG.md` | backend `recordRelease` after publish | change-request, debugger |

Files here: `messages.schema.json`, `turn-input.schema.json`,
`state.schema.json`, `backend-events.schema.json`, `state.md`, `examples/` (one valid message per kind),
`hash.ts`.
