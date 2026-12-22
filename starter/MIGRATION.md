# Switch to one DynamoDB table per app

Status: **done.** The runtime now gives each app one DynamoDB table behind the Platform API, entities declared in a manifest `data` block, and `ctx.db.<Entity>` with `get`, `put`, `putIf`, `query`, `delete` and `increment`. The starter follows the steps below; `put` and `putIf` return `{ ok }` and `increment` returns `{ value }`, which `src/data.ts` unwraps. This file is kept as the record of the switch.

The starter is already shaped for it:

- handlers never touch `ctx.db`; they call `data(ctx).<Entity>.<method>()` from `src/data.ts` (`npm run static` enforces this);
- every stored item carries `v` and is upgraded on read by `src/shapes.ts`; writes always stamp the latest `v`;
- stats are one item per counter or timestamp, so `increment` maps one to one;
- webhook idempotency is `SeenEvent.firstTime(id)`, which becomes `putIf(ifNotExists)`.

## What changes

| File | Owner | Change |
|---|---|---|
| `src/data.ts` | app | storage calls move from tables to entities (below). Exported surface unchanged |
| `manifest.json` | app | `tables` replaced by `data.entities` |
| `platform/` | platform | re-pinned with the entity `ctx.db` types |
| `test/fake-ctx.ts`, `scripts/check-static.ts` | starter tooling | fake entity store; check entity names against `data.entities` instead of `TABLE` against `tables` |

Handlers, `src/shapes.ts`, `src/settings.ts`, the admin and the widget do not change.

## Assumed entity API

Taken from the builder kit contract. Confirm against the Platform API when it lands; only `src/data.ts` depends on it.

```ts
interface Entity<T> {
  get(keys: Partial<T>): Promise<T | null>;
  put(item: T): Promise<void>;
  putIf(item: T, cond: { ifNotExists: true } | { ifVersion: number }): Promise<boolean>;
  query(q: { pk?: Partial<T>; skPrefix?: string; limit?: number; after?: string; desc?: boolean }): Promise<{ items: T[]; next: string | null }>;
  delete(keys: Partial<T>): Promise<void>;
  increment(keys: Partial<T>, field: keyof T & string, by: number): Promise<number>;
}
```

The Platform API prefixes every pk with the merchant id. Templates never contain the mid.

## manifest.json after

```json
{
  "slug": "starter",
  "name": "Starter App",
  "data": {
    "entities": {
      "Settings": { "pk": "SETTINGS", "sk": "MAIN" },
      "Stats": { "pk": "STATS", "sk": "{name}" },
      "SeenEvent": { "pk": "EVT#{eventId}", "sk": "SEEN", "ttlDays": 7 }
    }
  },
  "routes": { "...": "unchanged" },
  "webhooks": { "...": "unchanged" },
  "jobs": { "...": "unchanged" },
  "cron": { "...": "unchanged" },
  "onInstall": "onInstall",
  "fetch": [],
  "limits": { "concurrency": 10, "rps": 20, "timeoutMs": 10000, "memoryMb": 256 }
}
```

Today's ids map to keys: `settings/MAIN` is `Settings` `SETTINGS/MAIN`; `stats/<name>` is `Stats` `STATS/<name>`; `seen_events/<id>` is `SeenEvent` `EVT#<id>/SEEN`, now with a TTL.

## src/data.ts after

```ts
import type { Ctx } from "../platform/index.ts";
import type { Settings } from "./settings.ts";
import { type EntityName, type Item, latestVersion, upgrade } from "./shapes.ts";
import { EMPTY_STATS, type RunName, type Stats } from "./stats.ts";

const read = <T>(entity: EntityName, item: Item | null): T | null => (item ? (upgrade(entity, item) as T) : null);
const stamp = <T extends object>(entity: EntityName, item: T) => ({ ...item, v: latestVersion(entity) });

export function data(ctx: Ctx) {
  return {
    Settings: {
      get: async () => read<Settings>("Settings", await ctx.db.Settings.get({})),
      put: async (settings: Settings) => {
        const item = stamp("Settings", settings);
        await ctx.db.Settings.put(item);
        return item;
      },
    },
    Stats: {
      get: async (): Promise<Stats> => {
        const { items } = await ctx.db.Stats.query({ limit: 100 });
        const stats: Stats = { ...EMPTY_STATS };
        for (const raw of items) {
          const item = upgrade("Stats", raw);
          if (item.name === "orders") stats.orders = Number(item.count ?? 0);
          if (item.name === "lastOrderAt" || item.name === "lastJobAt" || item.name === "lastCronAt") {
            stats[item.name] = typeof item.at === "string" ? item.at : null;
          }
        }
        return stats;
      },
      countOrder: async (at: string): Promise<number> => {
        const orders = await ctx.db.Stats.increment({ name: "orders" }, "count", 1);
        await ctx.db.Stats.put(stamp("Stats", { name: "lastOrderAt", at }));
        return orders;
      },
      markRun: (name: RunName, at: string) => ctx.db.Stats.put(stamp("Stats", { name, at })),
    },
    SeenEvent: {
      firstTime: (eventId: string) =>
        ctx.db.SeenEvent.putIf(stamp("SeenEvent", { eventId, seenAt: new Date().toISOString() }), { ifNotExists: true }),
    },
  };
}
```

What this fixes compared with today:

- `countOrder` becomes atomic (today it is read, add, write, so two deliveries at the same instant can lose a count);
- `SeenEvent.firstTime` becomes a conditional put (today it is get then put, so two concurrent deliveries of the same event could both pass);
- seen events expire after 7 days instead of growing forever.

## Steps

1. Platform re-pins `platform/` with the entity types and bumps `platform/pin.json`.
2. Replace `tables` with the `data.entities` block above in `manifest.json`.
3. Replace `src/data.ts` with the version above.
4. Update `test/fake-ctx.ts` and `scripts/check-static.ts` (starter tooling, done once for all apps).
5. `npm run check`, then `npm run stack:test` against a runtime that has the DynamoDB data layer.

Existing MySQL rows are not migrated by the app. Today's items already carry the key fields the templates need (`name` on Stats, `eventId` on SeenEvent) and items without `v` read as `v: 1`, so a one-off copy job on the platform side can move rows across unchanged.
