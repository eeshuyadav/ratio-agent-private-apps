import type { DataBlock, EntityDef, Item, Stored } from "./types.ts";

const ENTITY = /^[A-Z][A-Za-z0-9]{0,39}$/;
const FIELD = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const LITERAL = /^[A-Za-z0-9#_.:-]+$/;
const KEYS = new Set(["pk", "sk", "gsi1pk", "gsi1sk", "ttlDays"]);
export const MAX_ENTITIES = 50;
export const MAX_TTL_DAYS = 3650;

export function templateFields(t: string): string[] {
  return [...t.matchAll(/\{([^}]*)\}/g)].map((m) => m[1]);
}

export function templateErrors(t: unknown, where: string): string[] {
  if (typeof t !== "string" || t.length < 1 || t.length > 200) return [`${where} must be a string of 1 to 200 characters`];
  const errors: string[] = [];
  let rest = t;
  let lastWasField = false;
  while (rest.length) {
    if (rest[0] === "{") {
      const end = rest.indexOf("}");
      if (end < 0) return [...errors, `${where}: unclosed placeholder`];
      const name = rest.slice(1, end);
      if (!FIELD.test(name) || name === "v") errors.push(`${where}: invalid placeholder {${name}}`);
      if (lastWasField) errors.push(`${where}: two placeholders must be separated by a literal`);
      lastWasField = true;
      rest = rest.slice(end + 1);
    } else {
      const end = rest.indexOf("{") < 0 ? rest.length : rest.indexOf("{");
      if (!LITERAL.test(rest.slice(0, end))) errors.push(`${where} may only use letters, digits, #_-.: and {field}`);
      lastWasField = false;
      rest = rest.slice(end);
    }
  }
  return errors;
}

export function validateData(data: unknown): string[] {
  if (data === undefined) return [];
  if (!data || typeof data !== "object" || Array.isArray(data)) return ["data must be an object"];
  const extra = Object.keys(data).filter((k) => k !== "entities");
  if (extra.length) return [`data has unknown keys ${extra.join(", ")}`];
  const entities = (data as DataBlock).entities ?? {};
  if (typeof entities !== "object" || Array.isArray(entities)) return ["data.entities must be an object"];
  const names = Object.keys(entities);
  const errors: string[] = names.length > MAX_ENTITIES ? [`more than ${MAX_ENTITIES} entities`] : [];
  for (const name of names) {
    const e = entities[name] as EntityDef;
    if (!ENTITY.test(name)) errors.push(`invalid entity name ${name}: PascalCase letters and digits, up to 40`);
    if (!e || typeof e !== "object") {
      errors.push(`${name} must be an object`);
      continue;
    }
    for (const k of Object.keys(e)) if (!KEYS.has(k)) errors.push(`${name} has unknown key ${k}`);
    errors.push(...templateErrors(e.pk, `${name}.pk`), ...templateErrors(e.sk, `${name}.sk`));
    if ((e.gsi1pk === undefined) !== (e.gsi1sk === undefined)) errors.push(`${name}: gsi1pk and gsi1sk go together`);
    if (e.gsi1pk !== undefined) errors.push(...templateErrors(e.gsi1pk, `${name}.gsi1pk`), ...templateErrors(e.gsi1sk, `${name}.gsi1sk`));
    if (e.ttlDays !== undefined && (!Number.isInteger(e.ttlDays) || e.ttlDays < 1 || e.ttlDays > MAX_TTL_DAYS)) {
      errors.push(`${name}.ttlDays must be 1 to ${MAX_TTL_DAYS}`);
    }
  }
  return errors;
}

export type Upgrade = (item: Stored<Item>) => Stored<Item>;

export function upgrade<T extends Item>(item: Stored<Item>, steps: Upgrade[]): Stored<T> {
  let current = item;
  for (let v = current.v ?? 1; v <= steps.length; v = current.v) {
    const next = steps[v - 1](current);
    if (!(next.v > v)) throw new Error(`upgrade step ${v} must raise v`);
    current = next;
  }
  return current as Stored<T>;
}

export function latestVersion(steps: Upgrade[]): number {
  return steps.length + 1;
}
