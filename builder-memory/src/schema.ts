import {
  type A2ARefs,
  type AppState,
  type Attempts,
  HASH_HEX,
  initialWork,
  ISO_UTC,
  KIT_VERSION,
  MAX_FIX_ATTEMPTS,
  MAX_FIX_KEYS,
  MAX_SLICES,
  MAX_TURNS_PER_TASK,
  type Mode,
  MODES,
  type OpenQuestion,
  type Phase,
  PHASES,
  type PlanGate,
  planGateOpen,
  publishGateOpen,
  type ReleaseGate,
  SEMVER,
  type Slice,
  SLICE_STATUSES,
  type SliceStatus,
  STATE_KEYS,
  STATE_SCHEMA_VERSION,
  type StateMerchant,
  type Work,
} from '../../contract/src/index.ts';
import { MemoryError } from './errors.ts';
import { isSafeId } from './keys.ts';

export { MAX_FIX_ATTEMPTS, MAX_TURNS_PER_TASK, PHASES, STATE_SCHEMA_VERSION, initialWork, planGateOpen, publishGateOpen };
export type { A2ARefs, AppState, Attempts, Mode, OpenQuestion, Phase, PlanGate, ReleaseGate, Slice, Work };
export type Merchant = StateMerchant;

export type WorkPatch = Partial<{
  mode: Mode;
  plan: Partial<Omit<PlanGate, 'approvedHash'>>;
  release: Partial<Omit<ReleaseGate, 'approvedHash'>>;
  slices: Slice[];
  attempts: Attempts;
}>;

export type StatePatch = Partial<{
  phase: Exclude<Phase, 'paused'>;
  liveVersion: number | null;
  draftVersion: number | null;
  openQuestion: OpenQuestion | null;
  a2a: Partial<A2ARefs>;
  merchant: { mid: string | null };
  work: WorkPatch;
}>;

export type Gate = 'plan' | 'publish';

export type Decision = { id: string; question: string; answer: string; reason: string; at: string; turnId: string };
export type DecisionInput = { id?: string; question: string; answer: string; reason: string; at?: string };

export type ChangelogEntry = { version: number; summary: string; at: string };
export type ChangelogInput = { version: number; summary: string; at?: string };

const ISO = ISO_UTC;
const KIT = KIT_VERSION;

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
  if (!Array.isArray(o.options) || o.options.length < 2 || o.options.length > 5) fail(`${path}.options`, 'expected 2 to 5 options of {id, label}');
  const seen = new Set<string>();
  const options = o.options.map((x, i) => {
    const opt = obj(x, `${path}.options[${i}]`);
    onlyKeys(opt, ['id', 'label'], `${path}.options[${i}]`);
    const oid = id(opt.id, `${path}.options[${i}].id`);
    if (seen.has(oid)) fail(`${path}.options[${i}].id`, 'option ids must be unique');
    seen.add(oid);
    return { id: oid, label: str(opt.label, `${path}.options[${i}].label`, 80, { oneLine: true }) };
  });
  return {
    id: id(o.id, `${path}.id`),
    text: str(o.text, `${path}.text`, 1000),
    options,
    askedAt: iso(o.askedAt, `${path}.askedAt`),
  };
}

function nullableHash(v: unknown, path: string): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || !HASH_HEX.test(v)) fail(path, 'expected a lowercase hex sha256 or null');
  return v;
}

function nullableSemver(v: unknown, path: string): string | null {
  if (v === null) return null;
  if (typeof v !== 'string' || !SEMVER.test(v)) fail(path, 'expected a version like 1.2.0 or null');
  return v;
}

function count(v: unknown, path: string, max: number): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < 0 || v > max) fail(path, `expected an integer from 0 to ${max}`);
  return v;
}

function mode(v: unknown, path: string): Mode {
  if (typeof v !== 'string' || !(MODES as readonly string[]).includes(v)) fail(path, `unknown mode ${JSON.stringify(v)}`);
  return v as Mode;
}

function validateSlices(v: unknown, path: string): Slice[] {
  if (!Array.isArray(v) || v.length > MAX_SLICES) fail(path, `expected at most ${MAX_SLICES} slices`);
  return v.map((x, i) => {
    const o = obj(x, `${path}[${i}]`);
    onlyKeys(o, ['id', 'title', 'status'], `${path}[${i}]`);
    if (typeof o.status !== 'string' || !(SLICE_STATUSES as readonly string[]).includes(o.status)) fail(`${path}[${i}].status`, 'expected todo, doing or done');
    return { id: id(o.id, `${path}[${i}].id`), title: str(o.title, `${path}[${i}].title`, 200, { oneLine: true }), status: o.status as SliceStatus };
  });
}

function validateAttempts(v: unknown, path: string): Attempts {
  const o = obj(v, path);
  onlyKeys(o, ['turns', 'fix'], path);
  const fix = obj(o.fix, `${path}.fix`);
  const keys = Object.keys(fix);
  if (keys.length > MAX_FIX_KEYS) fail(`${path}.fix`, `expected at most ${MAX_FIX_KEYS} entries`);
  return { turns: count(o.turns, `${path}.turns`, 1_000_000), fix: Object.fromEntries(keys.map((k) => [id(k, `${path}.fix key`), count(fix[k], `${path}.fix.${k}`, 1000)])) };
}

function validatePlanGate(v: unknown, path: string): PlanGate {
  const o = obj(v, path);
  onlyKeys(o, ['cardId', 'hash', 'approvedHash'], path);
  return { cardId: nullableId(o.cardId, `${path}.cardId`), hash: nullableHash(o.hash, `${path}.hash`), approvedHash: nullableHash(o.approvedHash, `${path}.approvedHash`) };
}

function validateReleaseGate(v: unknown, path: string): ReleaseGate {
  const o = obj(v, path);
  onlyKeys(o, ['cardId', 'version', 'hash', 'approvedHash', 'testsPassed'], path);
  if (typeof o.testsPassed !== 'boolean') fail(`${path}.testsPassed`, 'expected a boolean');
  return {
    cardId: nullableId(o.cardId, `${path}.cardId`),
    version: nullableSemver(o.version, `${path}.version`),
    hash: nullableHash(o.hash, `${path}.hash`),
    approvedHash: nullableHash(o.approvedHash, `${path}.approvedHash`),
    testsPassed: o.testsPassed,
  };
}

export function validateWork(v: unknown, path = 'work'): Work {
  const o = obj(v, path);
  onlyKeys(o, ['mode', 'plan', 'release', 'slices', 'attempts'], path);
  for (const k of ['mode', 'plan', 'release', 'slices', 'attempts']) if (!(k in o)) fail(`${path}.${k}`, 'missing');
  return {
    mode: mode(o.mode, `${path}.mode`),
    plan: validatePlanGate(o.plan, `${path}.plan`),
    release: validateReleaseGate(o.release, `${path}.release`),
    slices: validateSlices(o.slices, `${path}.slices`),
    attempts: validateAttempts(o.attempts, `${path}.attempts`),
  };
}

export function validateWorkPatch(v: unknown, path = 'statePatch.work'): WorkPatch {
  const o = obj(v, path);
  onlyKeys(o, ['mode', 'plan', 'release', 'slices', 'attempts'], path);
  const out: WorkPatch = {};
  if ('mode' in o) out.mode = mode(o.mode, `${path}.mode`);
  if ('plan' in o) {
    const p = obj(o.plan, `${path}.plan`);
    if ('approvedHash' in p) fail(`${path}.plan.approvedHash`, 'set only by recordApproval from a verified approval');
    onlyKeys(p, ['cardId', 'hash'], `${path}.plan`);
    out.plan = {};
    if ('cardId' in p) out.plan.cardId = nullableId(p.cardId, `${path}.plan.cardId`);
    if ('hash' in p) out.plan.hash = nullableHash(p.hash, `${path}.plan.hash`);
  }
  if ('release' in o) {
    const r = obj(o.release, `${path}.release`);
    if ('approvedHash' in r) fail(`${path}.release.approvedHash`, 'set only by recordApproval from a verified approval');
    onlyKeys(r, ['cardId', 'version', 'hash', 'testsPassed'], `${path}.release`);
    out.release = {};
    if ('cardId' in r) out.release.cardId = nullableId(r.cardId, `${path}.release.cardId`);
    if ('version' in r) out.release.version = nullableSemver(r.version, `${path}.release.version`);
    if ('hash' in r) out.release.hash = nullableHash(r.hash, `${path}.release.hash`);
    if ('testsPassed' in r) {
      if (typeof r.testsPassed !== 'boolean') fail(`${path}.release.testsPassed`, 'expected a boolean');
      out.release.testsPassed = r.testsPassed;
    }
  }
  if ('slices' in o) out.slices = validateSlices(o.slices, `${path}.slices`);
  if ('attempts' in o) out.attempts = validateAttempts(o.attempts, `${path}.attempts`);
  return out;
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
    work: validateWork(o.work, 'state.work'),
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
  onlyKeys(o, ['phase', 'liveVersion', 'draftVersion', 'openQuestion', 'a2a', 'merchant', 'work'], 'statePatch');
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
  if ('work' in o) out.work = validateWorkPatch(o.work);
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
