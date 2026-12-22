import { MemoryError } from './errors.ts';
import { isSafeId } from './keys.ts';

export const STATE_SCHEMA_VERSION = 1;

export const PHASES = [
  'intake',
  'discovery',
  'plan_pending',
  'building',
  'testing',
  'publish_pending',
  'live',
  'paused',
  'failed',
] as const;

export type Phase = (typeof PHASES)[number];

export type Merchant = { storeId: string; mid: string | null };

export type OpenQuestion = { id: string; text: string; options: string[]; askedAt: string };

export type A2ARefs = { taskId: string | null; contextId: string | null };

export type AppState = {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  appId: string;
  phase: Phase;
  pausedFrom: Phase | null;
  merchant: Merchant;
  liveVersion: number | null;
  draftVersion: number | null;
  openQuestion: OpenQuestion | null;
  kitVersion: string;
  a2a: A2ARefs;
  createdAt: string;
  updatedAt: string;
  lastTurnAt: string | null;
  lastTurnId: string | null;
};

export type StatePatch = Partial<{
  phase: Exclude<Phase, 'paused'>;
  liveVersion: number | null;
  draftVersion: number | null;
  openQuestion: OpenQuestion | null;
  a2a: Partial<A2ARefs>;
  merchant: { mid: string | null };
}>;

export type Decision = { id: string; question: string; answer: string; reason: string; at: string; turnId: string };
export type DecisionInput = { id?: string; question: string; answer: string; reason: string; at?: string };

export type ChangelogEntry = { version: number; summary: string; at: string };
export type ChangelogInput = { version: number; summary: string; at?: string };

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const KIT = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/;

type Obj = Record<string, unknown>;

function fail(path: string, msg: string): never {
  throw new MemoryError('invalid_state', `${path}: ${msg}`, { path });
}

function obj(v: unknown, path: string): Obj {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) fail(path, 'expected an object');
  return v as Obj;
}

function onlyKeys(o: Obj, allowed: readonly string[], path: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail(`${path}.${k}`, 'unknown field');
}

function str(v: unknown, path: string, max: number, opts: { min?: number; oneLine?: boolean } = {}): string {
  if (typeof v !== 'string') fail(path, 'expected a string');
  if (v.length < (opts.min ?? 1)) fail(path, 'too short');
  if (v.length > max) fail(path, `longer than ${max} chars`);
  if (opts.oneLine && /[\r\n]/.test(v)) fail(path, 'must be one line');
  return v;
}

function id(v: unknown, path: string): string {
  if (!isSafeId(v)) fail(path, 'expected an id of A-Z, a-z, 0-9, ., _, : or -');
  return v;
}

function nullableId(v: unknown, path: string): string | null {
  return v === null ? null : id(v, path);
}

function iso(v: unknown, path: string): string {
  if (typeof v !== 'string' || !ISO.test(v) || Number.isNaN(Date.parse(v))) fail(path, 'expected an ISO 8601 UTC timestamp');
  return v;
}

function version(v: unknown, path: string): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 1 || v > 1_000_000) fail(path, 'expected a positive integer');
  return v;
}

function nullableVersion(v: unknown, path: string): number | null {
  return v === null ? null : version(v, path);
}

function phase(v: unknown, path: string): Phase {
  if (typeof v !== 'string' || !(PHASES as readonly string[]).includes(v)) fail(path, `unknown phase ${JSON.stringify(v)}`);
  return v as Phase;
}

export function validateOpenQuestion(v: unknown, path = 'openQuestion'): OpenQuestion | null {
  if (v === null) return null;
  const o = obj(v, path);
  onlyKeys(o, ['id', 'text', 'options', 'askedAt'], path);
  if (!Array.isArray(o.options) || o.options.length > 12) fail(`${path}.options`, 'expected an array of at most 12 strings');
  return {
    id: id(o.id, `${path}.id`),
    text: str(o.text, `${path}.text`, 1000),
    options: o.options.map((x, i) => str(x, `${path}.options[${i}]`, 200, { oneLine: true })),
    askedAt: iso(o.askedAt, `${path}.askedAt`),
  };
}

export function validateMerchant(v: unknown, path = 'merchant'): Merchant {
  const o = obj(v, path);
  onlyKeys(o, ['storeId', 'mid'], path);
  return { storeId: id(o.storeId, `${path}.storeId`), mid: o.mid === undefined ? null : nullableId(o.mid, `${path}.mid`) };
}

export function validateKitVersion(v: unknown, path = 'kitVersion'): string {
  if (typeof v !== 'string' || !KIT.test(v)) fail(path, 'expected a kit version such as 1.4.0');
  return v;
}

const STATE_KEYS = [
  'schemaVersion',
  'appId',
  'phase',
  'pausedFrom',
  'merchant',
  'liveVersion',
  'draftVersion',
  'openQuestion',
  'kitVersion',
  'a2a',
  'createdAt',
  'updatedAt',
  'lastTurnAt',
  'lastTurnId',
] as const;

export function validateState(v: unknown): AppState {
  const o = obj(v, 'state');
  onlyKeys(o, STATE_KEYS, 'state');
  for (const k of STATE_KEYS) if (!(k in o)) fail(`state.${k}`, 'missing');
  if (o.schemaVersion !== STATE_SCHEMA_VERSION) fail('state.schemaVersion', `unsupported version ${JSON.stringify(o.schemaVersion)}`);
  const a2a = obj(o.a2a, 'state.a2a');
  onlyKeys(a2a, ['taskId', 'contextId'], 'state.a2a');
  const st: AppState = {
    schemaVersion: STATE_SCHEMA_VERSION,
    appId: id(o.appId, 'state.appId'),
    phase: phase(o.phase, 'state.phase'),
    pausedFrom: o.pausedFrom === null ? null : phase(o.pausedFrom, 'state.pausedFrom'),
    merchant: validateMerchant(o.merchant, 'state.merchant'),
    liveVersion: nullableVersion(o.liveVersion, 'state.liveVersion'),
    draftVersion: nullableVersion(o.draftVersion, 'state.draftVersion'),
    openQuestion: validateOpenQuestion(o.openQuestion, 'state.openQuestion'),
    kitVersion: validateKitVersion(o.kitVersion, 'state.kitVersion'),
    a2a: { taskId: nullableId(a2a.taskId ?? null, 'state.a2a.taskId'), contextId: nullableId(a2a.contextId ?? null, 'state.a2a.contextId') },
    createdAt: iso(o.createdAt, 'state.createdAt'),
    updatedAt: iso(o.updatedAt, 'state.updatedAt'),
    lastTurnAt: o.lastTurnAt === null ? null : iso(o.lastTurnAt, 'state.lastTurnAt'),
    lastTurnId: nullableId(o.lastTurnId, 'state.lastTurnId'),
  };
  if (st.phase === 'paused' && (st.pausedFrom === null || st.pausedFrom === 'paused')) fail('state.pausedFrom', 'a paused app must record the phase it was paused from');
  if (st.phase !== 'paused' && st.pausedFrom !== null) fail('state.pausedFrom', 'only a paused app may have pausedFrom');
  return st;
}

export function validateStatePatch(v: unknown): StatePatch {
  const o = obj(v, 'statePatch');
  onlyKeys(o, ['phase', 'liveVersion', 'draftVersion', 'openQuestion', 'a2a', 'merchant'], 'statePatch');
  const out: StatePatch = {};
  if ('phase' in o) {
    const p = phase(o.phase, 'statePatch.phase');
    if (p === 'paused') fail('statePatch.phase', 'use pause() to pause an app');
    out.phase = p;
  }
  if ('liveVersion' in o) out.liveVersion = nullableVersion(o.liveVersion, 'statePatch.liveVersion');
  if ('draftVersion' in o) out.draftVersion = nullableVersion(o.draftVersion, 'statePatch.draftVersion');
  if ('openQuestion' in o) out.openQuestion = validateOpenQuestion(o.openQuestion, 'statePatch.openQuestion');
  if ('a2a' in o) {
    const a = obj(o.a2a, 'statePatch.a2a');
    onlyKeys(a, ['taskId', 'contextId'], 'statePatch.a2a');
    out.a2a = {};
    if ('taskId' in a) out.a2a.taskId = nullableId(a.taskId, 'statePatch.a2a.taskId');
    if ('contextId' in a) out.a2a.contextId = nullableId(a.contextId, 'statePatch.a2a.contextId');
  }
  if ('merchant' in o) {
    const m = obj(o.merchant, 'statePatch.merchant');
    onlyKeys(m, ['mid'], 'statePatch.merchant');
    out.merchant = { mid: nullableId(m.mid, 'statePatch.merchant.mid') };
  }
  return out;
}

export function validateDecision(v: unknown, path = 'decision'): Decision {
  const o = obj(v, path);
  onlyKeys(o, ['id', 'question', 'answer', 'reason', 'at', 'turnId'], path);
  return {
    id: id(o.id, `${path}.id`),
    question: str(o.question, `${path}.question`, 1000),
    answer: str(o.answer, `${path}.answer`, 4000),
    reason: str(o.reason, `${path}.reason`, 2000),
    at: iso(o.at, `${path}.at`),
    turnId: id(o.turnId, `${path}.turnId`),
  };
}

export function validateChangelogEntry(v: unknown, path = 'changelog'): ChangelogEntry {
  const o = obj(v, path);
  onlyKeys(o, ['version', 'summary', 'at'], path);
  return { version: version(o.version, `${path}.version`), summary: str(o.summary, `${path}.summary`, 200, { oneLine: true }), at: iso(o.at, `${path}.at`) };
}

export function parseState(body: string): AppState {
  let raw: unknown;
  try {
    raw = JSON.parse(body);
  } catch {
    throw new MemoryError('invalid_state', 'STATE.json is not valid JSON');
  }
  return validateState(raw);
}
