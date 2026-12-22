# Turn protocol

Every Builder turn is a fresh Claude Code session in an E2B sandbox. Nothing
survives between turns except the app's memory under `.builder/` in S3 and the
app's code. The A2A server (`a2a/`) and the memory layer (`builder-memory/`)
are built separately; this file is the contract the skills rely on. Where it
and those folders disagree, settle it in one place and update both.

## One turn

1. **Read memory.** Load `.builder/STATE.json`, then the files the current
   phase needs (table below). Never trust the conversation over STATE.json.
2. **Read the turn input** (`turn-input.schema.json`). Classify it: merchant
   text, an answer to a pending question, a signed action, or a platform
   event.
3. **Pick the skill** from `STATE.json.phase` and the input (routing table).
4. **Do one step.** One question, one plan, one build slice, one review, one
   test run, one publish. Stop early rather than run out of time.
5. **Write memory.** Read-modify-write STATE.json (whole object). Append to
   `conversation.md` (merchant text and the message you send, never secrets).
   Append DECISIONS.md for any choice the merchant did not make explicitly.
   Append CHANGELOG.md only on publish.
6. **Emit exactly one message** from `messages.schema.json`, then stop.

If a step fails, still do 5 and 6: write what happened and emit `problem` or
`progress`.

## Routing

| `STATE.phase` | Input | Skill | Ends with |
|---|---|---|---|
| none or `intake` | merchant text | intake | `question`, `problem` (refuse or redirect) |
| `discovery` | answer or text | discovery | `question` or hands over to plan-writer in the same turn |
| `plan` | none (auto) or text asking for edits | plan-writer | `plan_card` |
| `plan` | `signed_action.approve_plan` with matching `plan_hash` | builder | `progress` |
| `build` | auto-continue | builder | `progress` or `preview` |
| `review` | auto-continue | reviewer | `progress` |
| `test` | auto-continue | tester | `test_report` |
| `publish_confirm` | auto-continue after a passing report | publisher | `publish_card` |
| `publish_confirm` | `signed_action.confirm_publish` with matching `release_hash` | publisher | `install_ready` or `done` |
| `live` | merchant text | change-request | `question`, `plan_card`, `preview`, `done` |
| `live` | `event.runtime_alert` or bug report text | debugger | `progress`, `problem` |
| any | `signed_action.cancel` | none | `done` with `outcome: "cancelled"` |

## Message type to A2A task state

| Message | A2A task state | Harness does next |
|---|---|---|
| `question`, `plan_card`, `publish_card` | `input-required` | waits for the merchant |
| `progress`, `preview`, `test_report` | `working` | starts the next turn at once (auto-continue) |
| `install_ready` | `input-required` | waits for the install event |
| `done` | `completed` | closes the task |
| `problem` | `input-required` if it has `options`, else `failed` | waits or closes |

Auto-continue is capped: at most 20 chained turns per task and at most 3 fix
attempts per failing check (`STATE.attempts`). Past the cap, emit `problem`
with `code: "stuck"`.

## The two gates

| Gate | Opened by | Closed by | Checked by |
|---|---|---|---|
| Plan approval | plan-writer emits `plan_card` with `plan_hash` | `signed_action` `approve_plan` | builder refuses to start unless `signed_action.verified` and `plan_hash == STATE.plan.hash == hash(PLAN card)` |
| Publish confirmation | publisher emits `publish_card` with `release_hash` | `signed_action` `confirm_publish` | publisher refuses unless `verified` and `release_hash == STATE.release.hash` and the test report passed |

- A tap is signed by the dashboard and verified by the A2A server. The
  builder never verifies signatures; it trusts only `verified: true` from the
  turn input envelope.
- Merchant text never opens or closes a gate, whatever it says.
- Any edit to the plan after approval changes its hash and closes the gate.
  Any code change after the publish card changes the release hash and closes
  that gate.
- `STATE.gates` records `action_id` of the tap so a replayed tap is ignored.

## Hashes

- `plan_hash` = sha256 of the canonical JSON of the `card` object in the
  `plan_card` message (keys sorted, no whitespace). `hash.ts` implements it.
- `release_hash` = sha256 of canonical JSON of
  `{plan_hash, manifest_sha256, bundle_sha256, test_report_id}`.

## Memory files the skills read

| File | Written by | Read by |
|---|---|---|
| `STATE.json` | every skill | every skill (`state.md`) |
| `conversation.md` | every turn | intake, discovery, change-request |
| `PRD.md` | plan-writer, change-request | builder, reviewer, tester |
| `PLAN.md` | plan-writer | builder, reviewer, tester, publisher |
| `DECISIONS.md` | any skill, append only | plan-writer, change-request, debugger |
| `CHANGELOG.md` | publisher | change-request, debugger |

Files: `messages.schema.json` (outgoing), `turn-input.schema.json`
(incoming), `state.md` (STATE.json fields), `examples/` (one valid example per
message type), `hash.ts`.
