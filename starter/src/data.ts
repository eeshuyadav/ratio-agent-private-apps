import type { Ctx, Item as StoredItem } from "../platform/index.ts";
import type { Settings } from "./settings.ts";
import { type EntityName, type Item, latestVersion, upgrade } from "./shapes.ts";
import { EMPTY_STATS, type RunName, type Stats } from "./stats.ts";

const read = <T>(entity: EntityName, item: StoredItem | null): T | null => (item ? (upgrade(entity, item as Item) as T) : null);
const stamp = <T extends object>(entity: EntityName, item: T): StoredItem => ({ ...item, v: latestVersion(entity) }) as unknown as StoredItem;

export function data(ctx: Ctx) {
  return {
    Settings: {
      get: async () => read<Settings>("Settings", await ctx.db.Settings.get({})),
      put: async (settings: Settings): Promise<Settings> => {
        const item = stamp("Settings", settings);
        await ctx.db.Settings.put(item);
        return item as unknown as Settings;
      },
    },
    Stats: {
      get: async (): Promise<Stats> => {
        const { items } = await ctx.db.Stats.query({ limit: 100 });
        const stats: Stats = { ...EMPTY_STATS };
        for (const raw of items) {
          const item = upgrade("Stats", raw as Item);
          if (item.name === "orders") stats.orders = Number(item.count ?? 0);
          if (item.name === "lastOrderAt" || item.name === "lastJobAt" || item.name === "lastCronAt") {
            stats[item.name] = typeof item.at === "string" ? item.at : null;
          }
        }
        return stats;
      },
      countOrder: async (at: string): Promise<number> => {
        const { value } = await ctx.db.Stats.increment({ name: "orders" }, "count", 1);
        await ctx.db.Stats.put(stamp("Stats", { name: "lastOrderAt", at }));
        return value;
      },
      markRun: async (name: RunName, at: string) => {
        await ctx.db.Stats.put(stamp("Stats", { name, at }));
      },
    },
    SeenEvent: {
      firstTime: async (eventId: string): Promise<boolean> => {
        const { ok } = await ctx.db.SeenEvent.putIf(stamp("SeenEvent", { eventId, seenAt: new Date().toISOString() }), { ifNotExists: true });
        return ok;
      },
    },
  };
}
