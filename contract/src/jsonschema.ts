export type Schema = boolean | { readonly [k: string]: unknown };

type Node = Record<string, unknown>;

const SUPPORTED = new Set([
  '$schema',
  '$id',
  '$defs',
  '$ref',
  '$comment',
  'title',
  'description',
  'examples',
  'type',
  'const',
  'enum',
  'properties',
  'required',
  'additionalProperties',
  'items',
  'minItems',
  'maxItems',
  'uniqueItems',
  'minLength',
  'maxLength',
  'pattern',
  'minimum',
  'maximum',
  'oneOf',
  'anyOf',
  'allOf',
  'not',
  'if',
  'then',
  'propertyNames',
  'maxProperties',
]);

function typeOf(v: unknown): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (typeof v === 'number') return Number.isInteger(v) ? 'integer' : 'number';
  return typeof v;
}

function matchesType(v: unknown, t: string): boolean {
  const actual = typeOf(v);
  return actual === t || (t === 'number' && actual === 'integer');
}

function deepEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}

export function validate(root: Schema, value: unknown, start: Schema = root): string[] {
  const errors: string[] = [];
  const resolve = (ref: string): Schema => {
    if (!ref.startsWith('#/')) throw new Error(`only local refs are supported: ${ref}`);
    let cur: unknown = root;
    for (const seg of ref.slice(2).split('/')) cur = (cur as Node)[seg];
    if (cur === undefined) throw new Error(`unresolved ref ${ref}`);
    return cur as Schema;
  };
  const walk = (s: Schema, v: unknown, at: string): void => {
    if (s === true) return;
    if (s === false) {
      errors.push(`${at} is not allowed`);
      return;
    }
    const n = s as Node;
    for (const k of Object.keys(n)) if (!SUPPORTED.has(k)) throw new Error(`schema keyword ${k} is not supported`);
    if (typeof n.$ref === 'string') walk(resolve(n.$ref), v, at);
    if (n.type !== undefined) {
      const types = Array.isArray(n.type) ? (n.type as string[]) : [n.type as string];
      if (!types.some((t) => matchesType(v, t))) {
        errors.push(`${at} must be ${types.join(' or ')}`);
        return;
      }
    }
    if ('const' in n && !deepEqual(v, n.const)) errors.push(`${at} must be ${JSON.stringify(n.const)}`);
    if (Array.isArray(n.enum) && !n.enum.some((e) => deepEqual(e, v))) errors.push(`${at} must be one of ${JSON.stringify(n.enum)}`);
    if (typeof v === 'string') {
      if (typeof n.minLength === 'number' && [...v].length < n.minLength) errors.push(`${at} is shorter than ${n.minLength}`);
      if (typeof n.maxLength === 'number' && [...v].length > n.maxLength) errors.push(`${at} is longer than ${n.maxLength}`);
      if (typeof n.pattern === 'string' && !new RegExp(n.pattern, 'u').test(v)) errors.push(`${at} does not match ${n.pattern}`);
    }
    if (typeof v === 'number') {
      if (typeof n.minimum === 'number' && v < n.minimum) errors.push(`${at} is below ${n.minimum}`);
      if (typeof n.maximum === 'number' && v > n.maximum) errors.push(`${at} is above ${n.maximum}`);
    }
    if (Array.isArray(v)) {
      if (typeof n.minItems === 'number' && v.length < n.minItems) errors.push(`${at} needs at least ${n.minItems} items`);
      if (typeof n.maxItems === 'number' && v.length > n.maxItems) errors.push(`${at} allows at most ${n.maxItems} items`);
      if (n.uniqueItems === true && new Set(v.map((x) => JSON.stringify(x))).size !== v.length) errors.push(`${at} items must be unique`);
      if (n.items !== undefined) v.forEach((x, i) => walk(n.items as Schema, x, `${at}[${i}]`));
    }
    if (typeOf(v) === 'object') {
      const o = v as Node;
      const props = (n.properties ?? {}) as Record<string, Schema>;
      for (const k of (n.required ?? []) as string[]) if (!(k in o)) errors.push(`${at}.${k} is required`);
      if (typeof n.maxProperties === 'number' && Object.keys(o).length > n.maxProperties) errors.push(`${at} has more than ${n.maxProperties} keys`);
      for (const [k, x] of Object.entries(o)) {
        if (n.propertyNames !== undefined) walk(n.propertyNames as Schema, k, `${at} key ${k}`);
        if (k in props) walk(props[k] as Schema, x, `${at}.${k}`);
        else if (n.additionalProperties === false) errors.push(`${at}.${k} is not allowed`);
        else if (n.additionalProperties !== undefined && n.additionalProperties !== true) walk(n.additionalProperties as Schema, x, `${at}.${k}`);
      }
    }
    for (const sub of (n.allOf ?? []) as Schema[]) walk(sub, v, at);
    if (Array.isArray(n.anyOf) && !n.anyOf.some((sub) => validate(root, v, sub as Schema).length === 0)) errors.push(`${at} matches none of anyOf`);
    if (Array.isArray(n.oneOf)) {
      const hits = n.oneOf.filter((sub) => validate(root, v, sub as Schema).length === 0).length;
      if (hits !== 1) errors.push(`${at} matches ${hits} of oneOf, expected exactly 1`);
    }
    if (n.not !== undefined && validate(root, v, n.not as Schema).length === 0) errors.push(`${at} matches a forbidden shape`);
    if (n.if !== undefined && validate(root, v, n.if as Schema).length === 0 && n.then !== undefined) walk(n.then as Schema, v, at);
  };
  walk(start, value, '$');
  return errors;
}
