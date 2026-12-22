import type { Ctx, Doc } from "../platform/index.ts";
import type { Settings } from "./settings.ts";
import { type EntityName, type Item, latestVersion, upgrade } from "./shapes.ts";
import { EMPTY_STATS, type RunName, type Stats } from "./stats.ts";

const TABLE: Record<EntityName, string> = { Settings: "settings", Stats: "stats", SeenEvent: "seen_events" };

async function get<T>(ctx: Ctx, entity: EntityName, id: string): Promise<T | null> {
  const doc = await ctx.db[TABLE[entity]].get(id);
  return doc ? (upgrade(entity, doc as Item) as T) : null;
}

async function put<T extends object>(ctx: Ctx, entity: EntityName, id: string, item: T): Promise<T> {
  const stored = { ...item, v: latestVersion(entity) };
  await ctx.db[TABLE[entity]].put(stored as unknown as Doc, id);
  return stored;
}

async function putIfAbsent<T extends object>(ctx: Ctx, entity: EntityName, id: string, item: T): Promise<boolean> {
  if (await ctx.db[TABLE[entity]].get(id)) return false;
  await put(ctx, entity, id, item);
  return true;
}

async function increment(ctx: Ctx, entity: EntityName, id: string, keys: Item, field: string, by: number): Promise<number> {
  const current = (await get<Item>(ctx, entity, id)) ?? keys;
  const next = (typeof current[field] === "number" ? (current[field] as number) : 0) + by;
  await put(ctx, entity, id, { ...current, [field]: next });
  return next;
}

export function data(ctx: Ctx) {
  return {
    Settings: {
      get: () => get<Settings>(ctx, "Settings", "MAIN"),
      put: (settings: Settings) => put(ctx, "Settings", "MAIN", settings),
    },
    Stats: {
      get: async (): Promise<Stats> => {
        const { items } = await ctx.db[TABLE.Stats].list({ limit: 100 });
        const stats: Stats = { ...EMPTY_STATS };
        for (const { id, data: doc } of items) {
          const item = upgrade("Stats", doc as Item);
          if (id === "orders") stats.orders = Number(item.count ?? 0);
          if (id === "lastOrderAt" || id === "lastJobAt" || id === "lastCronAt") stats[id] = typeof item.at === "string" ? item.at : null;
        }
        return stats;
      },
      countOrder: async (at: string): Promise<number> => {
        const orders = await increment(ctx, "Stats", "orders", { name: "orders" }, "count", 1);
        await put(ctx, "Stats", "lastOrderAt", { name: "lastOrderAt", at });
        return orders;
      },
      markRun: (name: RunName, at: string) => put(ctx, "Stats", name, { name, at }),
    },
    SeenEvent: {
      firstTime: (eventId: string) => putIfAbsent(ctx, "SeenEvent", eventId, { eventId, seenAt: new Date().toISOString() }),
    },
  };
}
