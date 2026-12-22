# Data model guide

One DynamoDB table per app (`pa-<slug>`), reached only through the Platform
API (`runtime/crates/platform-api/src/db.rs`, `keys.rs`). The Platform API
owns the physical keys; the app only sees its own entity templates.

## Physical layout the Platform API writes

| Attribute | Value |
|---|---|
| `PK` | `M#<mid>#` + rendered `pk` template (mid from the ticket, never from the app) |
| `SK` | rendered `sk` template |
| `GSI1PK`, `GSI1SK` | `M#<mid>#` + rendered `gsi1pk`, rendered `gsi1sk` |
| `type` | entity name; reads, queries, deletes and increments only match their own entity |
| `v` | the item's shape version (default 1), returned to the app |
| `ttl` | now + `ttlDays`, epoch seconds |
| `data` | the app's fields |

Key values are strings or integers of 1 to 128 letters, digits or
`_-.:@+=`, so a value cannot forge a `#` prefix. The app must not depend on
this layout; it is here so a reviewer can reason about isolation.

Manifest shape: `data` holds only `entities`; each entity holds only `pk`,
`sk`, optional `gsi1pk` with `gsi1sk`, and optional `ttlDays` (1 to 3650).
Templates use letters, digits, `#_.:-` and `{field}` placeholders, two
placeholders never touch, and `{v}` is not a placeholder.

## Step by step

1. Write the access patterns as a table in PRD.md:

   | # | Who reads | Question | Entity | Key used |
   |---|---|---|---|---|
   | A1 | widget (public route) | is rule X active for this cart | Rule | get `RULE#{ruleId}` / `META` |
   | A2 | admin | hits per rule, newest first | Hit | query pk `RULE#{ruleId}`, sk prefix `HIT#`, desc |
   | A3 | cron | all hits for a day | Hit | query GSI1 `DAY#{day}` |

2. Pick entities so every pattern is one `get` or one `query`.
3. Write the `data.entities` block. Each placeholder must be a field the
   handler sets before `put`.
4. Add `ttlDays` to anything written per event.
5. Count writes per shopper action. Over 25 a second at the merchant's peak:
   batch into a job, shard, or drop the per-event write.

## Patterns

| Need | Pattern |
|---|---|
| Settings | `Settings: { pk: "SETTINGS", sk: "MAIN" }` |
| List of things the merchant manages | `Rule: { pk: "RULE#{ruleId}", sk: "META" }` plus `gsi1pk: "RULES"`, `gsi1sk: "{createdAt}"` to list them |
| Per-customer record | `Customer: { pk: "CUST#{customerId}", sk: "META" }`; store the Ratio id only |
| Event log with expiry | `Hit: { pk: "RULE#{ruleId}", sk: "HIT#{ts}", ttlDays: 90 }` |
| Daily counter | `Count: { pk: "COUNT#{day}", sk: "{metric}#{shard}" }` + `increment` |
| Exactly once per webhook | `Seen: { pk: "EVT#{eventId}", sk: "SEEN", ttlDays: 7 }` + `putIf(ifNotExists)` |

## Shape versions

```ts
export const SHAPES = {
  Rule: [
    (i: Item) => ({ ...i, v: 2, pages: i.pages ?? ["product"] }),
  ],
};
```

`SHAPES.Rule[n - 1]` upgrades `v: n` to `v: n + 1`. Reads run every step from
the item's `v` to the latest. Writes always write the latest `v`. The shim
exports the same idea as `upgrade(item, steps)` and `latestVersion(steps)`;
the starter keeps its own copy in `src/shapes.ts`.

## API results

`put` and `putIf` return `{ ok }` (`ok: false` when the condition failed),
`get` returns the item with `v` or `null`, `query` returns `{ items, next }`
with at most 100 items, `delete` returns `{ deleted }`, `increment` returns
`{ value }` and creates the item with its key fields when it is missing.
