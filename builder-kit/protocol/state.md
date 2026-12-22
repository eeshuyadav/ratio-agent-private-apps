# STATE.json fields the skills read and write

`builder-memory/` owns storage, locking and validation. The schema is
`contract/schema/state.schema.json` (copy: `state.schema.json`). Unknown fields
are rejected, so the skills use exactly these names. Skills never write the
file: they send a patch under `state` in the `memory` field of `emit_message`
(or with the `record_memory` tool to save in the middle of a turn).

```json
{
  "schemaVersion": 1,
  "appId": "app_7f3a9c",
  "phase": "discovery",
  "pausedFrom": null,
  "merchant": { "storeId": "store-0001", "mid": "m123" },
  "liveVersion": null,
  "draftVersion": null,
  "openQuestion": {
    "id": "q1",
    "text": "Who should count as a repeat buyer?",
    "options": [{ "id": "one_prior", "label": "Ordered at least once before" }, { "id": "two_prior", "label": "Ordered at least twice before" }],
    "askedAt": "2026-12-23T10:00:00.000Z"
  },
  "kitVersion": "0.1.0",
  "a2a": { "taskId": "task_01", "contextId": "app_7f3a9c" },
  "work": {
    "mode": "new",
    "plan": { "cardId": null, "hash": null, "approvedHash": null },
    "release": { "cardId": null, "version": null, "hash": null, "approvedHash": null, "testsPassed": false },
    "slices": [{ "id": "S1", "title": "settings and admin", "status": "done" }],
    "attempts": { "turns": 4, "fix": { "AC2": 1 } }
  },
  "createdAt": "2026-12-23T09:58:00.000Z",
  "updatedAt": "2026-12-23T10:00:00.000Z",
  "lastTurnAt": "2026-12-23T10:00:00.000Z",
  "lastTurnId": "turn-4"
}
```

| Field | Values | Who sets it |
|---|---|---|
| `phase` | `intake`, `discovery`, `plan_pending`, `building`, `reviewing`, `testing`, `publish_pending`, `publishing`, `live`, `paused`, `failed` | each skill advances it on exit; `paused` only through the backend's `pause` |
| `openQuestion` | `{id, text, options: [{id, label}] (2 to 5), askedAt}` or `null` | discovery, the same question it sends; cleared when answered |
| `liveVersion`, `draftVersion` | semver `MAJOR.MINOR.PATCH` (release folder `releases/<semver>/`) or `null` | backend `recordRelease` |
| `kitVersion` | pinned at `createApp` | backend `upgradeKit` only |
| `work.mode` | `new`, `change`, `debug` | intake, change-request, debugger |
| `work.plan.cardId`, `work.plan.hash` | the last `plan_card` sent and its `planHash` | plan-writer |
| `work.plan.approvedHash` | equals `hash` once approved | backend `recordApproval` only |
| `work.release.cardId`, `version`, `hash` | the last `publish_card`, its semver and `versionHash` | publisher |
| `work.release.testsPassed` | `true` only after a passing `test_report` for this build | tester; reset to `false` by builder on any code change |
| `work.release.approvedHash` | equals `hash` once confirmed | backend `recordApproval` only |
| `work.slices` | at most 20 `{id, title, status: todo, doing, done}` | plan-writer creates, builder advances |
| `work.attempts.turns` | integer | incremented every turn; at 20 write `problem` |
| `work.attempts.fix.<id>` | integer, at most 50 keys | incremented per failed fix of one check; at 3 write `problem` |

Rules:

- A gate is open when `approvedHash` equals `hash` and is not `null`.
- The publish gate also needs the plan gate open and `testsPassed`.
- Patches merge one level deep under `work`: `{"work": {"release":
  {"testsPassed": true}}}` keeps the other release fields. `slices` and
  `attempts` are replaced whole.
- Things that do not fit a field (intake restatement, scopes, the runtime
  data choice, asked questions, change class) go to `DECISIONS.md` or
  `PRD.md`, not STATE.json.
