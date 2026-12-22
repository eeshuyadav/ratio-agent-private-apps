# Data model guide [TARGET]

One DynamoDB table per app, reached only through the Platform API. Not
implemented in `runtime/` yet (see `runtime-status.md`). The Platform API owns
the physical keys; the app only sees its own entity templates.

## Physical layout the Platform API is expected to use

| Attribute | Value written by the Platform API |
|---|---|
| `PK` | `<mid>#` + rendered `pk` template |
| `SK` | rendered `sk` template |
| `GSI1PK`, `GSI1SK` | `<mid>#` + rendered `gsi1pk`, rendered `gsi1sk` |
| `_e` | entity name |
| `v` | shape version from the item |
| `expiresAt` | now + `ttlDays`, epoch seconds |

This is a proposal for the runtime team; the app must not depend on it.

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
the item's `v` to the latest. Writes always write the latest `v`.
