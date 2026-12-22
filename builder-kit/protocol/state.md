# STATE.json fields the skills read and write

The memory layer (`builder-memory/`) owns storage, locking and the file
format. These are the fields the skills depend on. If the memory layer names
them differently, map them there, not in the skills.

```json
{
  "app": "repeat-buyer-discount",
  "mid": "m123",
  "mode": "new",
  "phase": "discovery",
  "runtime": { "data": "tables" },
  "intake": { "restated": "Give returning shoppers 10% off", "fit": "ok", "scopes": ["read_orders", "write_discounts"] },
  "questions": {
    "pending": "q3",
    "asked": [{ "id": "q1", "topic": "who_counts_as_repeat", "answer": { "option_id": "two_orders" } }]
  },
  "plan": { "hash": null, "version": 0 },
  "gates": {
    "plan": { "status": "pending", "hash": null, "action_id": null, "at": null },
    "publish": { "status": "pending", "hash": null, "action_id": null, "at": null }
  },
  "build": { "slices": [{ "id": "S1", "title": "settings and admin", "status": "done" }], "current": "S2" },
  "attempts": { "turns": 4, "fix": { "AC2": 1 } },
  "release": { "version": null, "hash": null, "test_report_id": null, "passed": false },
  "live": { "version": null, "published_at": null },
  "change": { "class": null, "request": null },
  "history": [{ "phase": "intake", "skill": "intake", "turn_id": "t1", "at": "2026-12-23T10:00:00Z", "emitted": "question" }]
}
```

| Field | Values | Rule |
|---|---|---|
| `mode` | `new`, `change`, `debug` | set by intake or change-request |
| `phase` | `intake`, `discovery`, `plan`, `build`, `review`, `test`, `publish_confirm`, `publishing`, `live`, `closed` | each skill advances it on exit |
| `runtime.data` | `tables`, `dynamodb` | read from `docs/runtime-status.md` at intake; decides which data shape the builder writes |
| `gates.*.status` | `pending`, `approved` | only set to `approved` from a verified signed action whose hash matches |
| `attempts.turns` | integer | incremented every turn; at 20 emit `problem` `stuck` |
| `attempts.fix.<id>` | integer | incremented per failed fix of one check; at 3 emit `problem` `stuck` |
| `history` | append only | one entry per turn |

Read-modify-write the whole object. Never drop fields you did not touch.
