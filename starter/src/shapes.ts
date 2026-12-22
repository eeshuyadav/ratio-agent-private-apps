export type Item = { v?: number; [key: string]: unknown };
export type Upgrade = (item: Item) => Item;

export const SHAPES = {
  Settings: [] as Upgrade[],
  Stats: [] as Upgrade[],
  SeenEvent: [] as Upgrade[],
};

export type EntityName = keyof typeof SHAPES;

export function latestVersion(entity: EntityName): number {
  return SHAPES[entity].length + 1;
}

export function upgrade(entity: EntityName, item: Item): Item {
  const steps = SHAPES[entity];
  let current: Item = { ...item, v: typeof item.v === "number" && item.v >= 1 ? item.v : 1 };
  while ((current.v as number) <= steps.length) {
    const step = steps[(current.v as number) - 1];
    current = { ...step(current), v: (current.v as number) + 1 };
  }
  return current;
}
