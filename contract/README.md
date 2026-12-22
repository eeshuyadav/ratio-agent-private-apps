# Builder contract

One contract for the A2A server (`a2a/`), the per-app memory
(`builder-memory/`) and the builder kit (`builder-kit/`). Dependency-free: only
`node:crypto` from the standard library.

| Contract | TypeScript | JSON Schema | Enforced in code by |
|---|---|---|---|
| Messages, Arya to builder and builder to Arya | `src/messages.ts` | `schema/messages.schema.json` (`$defs/AryaInput`, `$defs/BuilderOutput`) | `a2a/src/contract.ts` (`parseSend`, `validateOutput`) |
| Turn input handed to `BuilderBackend` | `src/turn.ts` (`BuilderInput`, `TurnInput`, `toTurnInput`) | `schema/turn-input.schema.json` | `a2a/src/engine.ts` builds it |
| Backend input events: `runtime_alert`, `install_result` (internal, never A2A) | `src/events.ts` (`BackendEvent`, `validateBackendEvent`) | `schema/backend-events.schema.json` | the builder backend, before it runs a turn for one |
| Live step events, backend to client (live-only, never A2A messages) | `src/progress.ts` (`StepEvent`, `validateStepEvent`) | `schema/step-event.schema.json` | `a2a/src/engine.ts` before it streams a step |
| STATE.json | `src/state.ts` | `schema/state.schema.json` | `builder-memory/src/schema.ts` (`validateState`, `validateStatePatch`) |
| Plan hash, version hash, approval bytes, turn ids | `src/hash.ts` | none | `a2a/src/contract.ts` recomputes `planHash`; `a2a/src/approval.ts` verifies over `approvalMessage` |
| Id patterns, limits, semver order | `src/ids.ts` (`compareSemver`, `PLAN_SCOPE`), `LIMITS` | inlined as `pattern` and `maxLength` | both packages import them |

`src/jsonschema.ts` is a small validator for the subset of JSON Schema these
files use. It throws on any keyword it does not know, so a schema cannot
silently grow past what is checked.

## Sources of truth

For each contract the rule was: what is enforced in code and tested first,
then what Arya's client needs, then the kit docs; the stricter option where
behaviour changes.

- **Messages**: `a2a` (enforced, tested against Arya's real client). The kit's
  earlier `type`/snake_case envelope was replaced by the A2A kinds and fields.
  The A2A validator was tightened to match the schema: unknown fields are
  refused, hashes are lowercase sha256 hex, versions are `MAJOR.MINOR.PATCH`,
  `expiresAt` is ISO UTC, `screenshots` is required, a passed report cannot
  hold a failing item.
- **Budget pause**: `problem` has an optional `limit: "budget"`, allowed only with `code: "budget_exceeded"` and
  `retrying: false`. The A2A server then pauses the task waiting for `continue` instead of failing it, and the
  merchant's reply reaches the backend as the `continue` event, also a `BuilderInput`. A `budget_exceeded` problem
  without `limit` is terminal: the task fails.
- **STATE.json and phases**: `builder-memory` (enforced, tested). Two phases
  the kit needs were added (`reviewing`, `publishing`); the kit's gate, slice
  and attempt fields became a strict `work` block. `openQuestion.options` now
  carries `{id, label}` like the A2A question, so an answer's option ids can
  be resolved from STATE alone.
- **Hashes**: the kit's canonical JSON and sha256, applied to the A2A card
  fields. `planHash` covers exactly what the merchant sees on the card, and the
  A2A server refuses a card whose `planHash` is not that hash.
- **Turn input**: what the A2A engine passes. Approvals carry `verified: true`
  (always true: unverified approvals never reach the backend), and the context
  carries a stable `turnId` usable as the memory turn id.

## Version 2.0.0

- Versions are semver `MAJOR.MINOR.PATCH` everywhere: publish card, STATE
  `liveVersion` and `draftVersion`, CHANGELOG entries, `releases/<semver>/`.
  `compareSemver` orders them.
- `plan_card` carries `title`, `acceptance` (`{id: AC1.., text}`) and the
  requested `scopes`; `planHash` covers them.
- `problem` carries a `code` (`PROBLEM_CODES`) and optional `options` shaped
  like a question's options.
- Runtime alerts and install results are backend input events, not A2A
  messages. They are valid `TurnEvent`s, so a backend can run a turn for one.
- Store and merchant ids use the memory charset `A-Za-z0-9._:-` in `a2a` too.

## How each package uses it

- `a2a` imports it by relative path (`../../contract/src/index.ts`).
- `builder-memory` imports it by relative path.
- `builder-kit/protocol/hash.ts` re-exports `src/hash.ts`. The kit keeps
  byte-identical copies of the four schemas in `builder-kit/protocol/`,
  because those are files the agent reads inside the sandbox;
  `builder-kit/protocol/protocol.test.ts` and `test/consistency.test.ts` fail
  on drift.

Relative imports work because every package runs under Node 24 type stripping
with `allowImportingTsExtensions`, and TypeScript follows imports outside a
package's `include`. Nothing is published to npm, so a workspace package would
add tooling without adding safety.

## Commands

```bash
npm run contract:typecheck
npm run contract:test
```

`test/consistency.test.ts` checks that every example in `examples/` passes
both the JSON Schema and the A2A validator, that every file in
`examples/invalid/` is refused by both, that the kit's examples and schema
copies match, that every file in `examples/events/` passes the events schema,
`validateBackendEvent` and the turn input schema while `examples/events/invalid/`
is refused, that STATE.json written by `builder-memory` matches the schema
at each step, that the kit's hash and the A2A approval check agree, and runs
the scripted fake through the A2A engine end to end, checking every output,
turn input and STATE.json against the schemas.

## Changing the contract

1. Change `src/` and `schema/` together, and add or adjust an example.
2. Copy `schema/*.json` into `builder-kit/protocol/`.
3. Update `a2a/src/contract.ts` or `builder-memory/src/schema.ts` if the
   change is enforced there.
4. Bump `CONTRACT_VERSION` in `src/ids.ts` when Arya would see the change.
