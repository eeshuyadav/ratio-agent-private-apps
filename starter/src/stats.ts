export interface Stats {
  orders: number;
  lastOrderAt: string | null;
  lastJobAt: string | null;
  lastCronAt: string | null;
}

export const EMPTY_STATS: Stats = { orders: 0, lastOrderAt: null, lastJobAt: null, lastCronAt: null };

export type RunName = "lastJobAt" | "lastCronAt";
