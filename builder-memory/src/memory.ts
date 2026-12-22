import { isDeepStrictEqual } from 'node:util';
import { compareSemver, isSemver } from '../../contract/src/index.ts';
import { type MemorySnapshot, type PromptBlock, buildPromptBlock, DEFAULT_BUDGET_CHARS } from './context.ts';
import { encodeChangelog, encodeDecisions, parseChangelog, parseDecisions } from './entries.ts';
import { MemoryError, PreconditionFailed } from './errors.ts';
import { assertAppId, assertTurnId, draftPrefix, type MemoryFile, memoryKey, releasesPrefix } from './keys.ts';
import {
  type A2ARefs,
  type AppState,
  type ChangelogEntry,
  type ChangelogInput,
  type Decision,
  type DecisionInput,
  type Gate,
  initialWork,
  type Merchant,
  parseState,
  STATE_SCHEMA_VERSION,
  type StatePatch,
  validateChangelogEntry,
  validateDecision,
  validateKitVersion,
  validateMerchant,
  validateState,
  validateStatePatch,
} from './schema.ts';
import { redactSecrets } from './secrets.ts';
import type { MemoryStorage, WriteCondition } from './storage.ts';

export type Caps = Record<Exclude<MemoryFile, 'lease'>, number>;

export const DEFAULT_CAPS: Caps = {
  state: 16_000,
  plan: 12_000,
  prd: 64_000,
  decisions: 512_000,
  changelog: 128_000,
  conversation: 12_000,
};

export type BuilderMemoryOptions = {
  storage: MemoryStorage;
  now?: () => Date;
  leaseTtlMs?: number;
  budgetChars?: number;
  caps?: Partial<Caps>;
  leaseSettleMs?: number;
};

export type TurnUpdates = {
  state?: StatePatch;
  decisions?: DecisionInput[];
  changelog?: ChangelogInput;
  conversationSummary?: string;
  plan?: string;
  prd?: string;
};

type EtagMap = Partial<Record<Exclude<MemoryFile, 'lease'>, string | null>>;

type Lease = { holder: string; acquiredAt: string; expiresAt: string; releasedAt: string | null; etags: EtagMap | null };

type HeldLease = { lease: Lease; etag: string };

export type ContextBundle = MemorySnapshot & {
  appId: string;
  turnId: string;
  kitVersion: string;
  leaseExpiresAt: string;
  files: Record<Exclude<MemoryFile, 'lease'>, string>;
  prompt: PromptBlock;
};

export type TurnResult = { state: AppState; written: string[]; decisionIds: string[]; redactions: number };

type Transform = (s: AppState) => AppState;

const DOC_FILES = ['state', 'plan', 'prd', 'decisions', 'changelog', 'conversation'] as const;

export class BuilderMemory {
  readonly storage: MemoryStorage;
  readonly leaseTtlMs: number;
  readonly budgetChars: number;
  readonly caps: Caps;
  readonly leaseSettleMs: number;
  private readonly now: () => Date;

  constructor(o: BuilderMemoryOptions) {
    this.storage = o.storage;
    this.now = o.now ?? (() => new Date());
    this.leaseTtlMs = o.leaseTtlMs ?? 15 * 60_000;
    this.budgetChars = o.budgetChars ?? DEFAULT_BUDGET_CHARS;
    this.caps = { ...DEFAULT_CAPS, ...o.caps };
    this.leaseSettleMs = o.leaseSettleMs ?? 0;
  }

  private iso(offsetMs = 0): string {
    return new Date(this.now().getTime() + offsetMs).toISOString();
  }

  async createApp(appId: string, merchant: { storeId: string; mid?: string | null }, kitVersion: string, opts: { a2a?: Partial<A2ARefs> } = {}): Promise<AppState> {
    assertAppId(appId);
    const at = this.iso();
    const state = validateState({
      schemaVersion: STATE_SCHEMA_VERSION,
      appId,
      phase: 'intake',
      pausedFrom: null,
      merchant: validateMerchant({ storeId: merchant.storeId, mid: merchant.mid ?? null }) satisfies Merchant,
      liveVersion: null,
      draftVersion: null,
      openQuestion: null,
      kitVersion: validateKitVersion(kitVersion),
      a2a: { taskId: opts.a2a?.taskId ?? null, contextId: opts.a2a?.contextId ?? null },
      work: initialWork(),
      createdAt: at,
      updatedAt: at,
      lastTurnAt: null,
      lastTurnId: null,
    });
    try {
      await this.storage.put(memoryKey(appId, 'state'), `${JSON.stringify(state, null, 2)}\n`, { ifNoneMatch: '*' }, 'application/json');
    } catch (e) {
      if (e instanceof PreconditionFailed) throw new MemoryError('already_exists', `app ${appId} already has memory`);
      throw e;
    }
    return state;
  }

  async beginTurn(appId: string, turnId: string, opts: { budgetChars?: number } = {}): Promise<ContextBundle> {
    assertAppId(appId);
    assertTurnId(turnId);
    if (!(await this.storage.get(memoryKey(appId, 'state')))) throw new MemoryError('not_found', `no memory for app ${appId}`);
    const { held, snapshot } = await this.claimLease(appId, turnId);
    try {
      return {
        ...snapshot,
        appId,
        turnId,
        kitVersion: snapshot.state.kitVersion,
        leaseExpiresAt: held.lease.expiresAt,
        files: Object.fromEntries(DOC_FILES.map((f) => [f, memoryKey(appId, f)])) as ContextBundle['files'],
        prompt: buildPromptBlock(snapshot, opts.budgetChars ?? this.budgetChars),
      };
    } catch (e) {
      await this.releaseIfHeld(appId, turnId);
      throw e;
    }
  }

  async endTurn(appId: string, turnId: string, updates: TurnUpdates): Promise<TurnResult> {
    assertAppId(appId);
    assertTurnId(turnId);
    const held = await this.checkLease(appId, turnId);
    return this.applyAndMaybeRelease(appId, turnId, held, updates, undefined, true);
  }

  async abortTurn(appId: string, turnId: string): Promise<boolean> {
    assertAppId(appId);
    assertTurnId(turnId);
    return this.releaseIfHeld(appId, turnId);
  }

  async renewLease(appId: string, turnId: string): Promise<string> {
    assertAppId(appId);
    assertTurnId(turnId);
    const held = await this.checkLease(appId, turnId);
    const next = await this.writeLease(appId, held, { ...held.lease, expiresAt: this.iso(this.leaseTtlMs) });
    return next.lease.expiresAt;
  }

  async recordDecision(appId: string, turnId: string, decision: DecisionInput): Promise<Decision> {
    const r = await this.mutate(appId, turnId, { decisions: [decision] });
    const { decisions } = await this.readAll(appId);
    const found = decisions.find((d) => d.id === r.decisionIds[0]);
    if (!found) throw new MemoryError('invalid_state', 'decision was not stored');
    return found;
  }

  async recordRelease(appId: string, version: string, summary: string, opts: { turnId?: string } = {}): Promise<AppState> {
    if (!isSemver(version)) throw new MemoryError('invalid_input', 'release version must be MAJOR.MINOR.PATCH');
    const r = await this.mutate(appId, opts.turnId ?? `release-${version}`, { changelog: { version, summary } }, (s) => {
      if (s.phase === 'paused') throw new MemoryError('invalid_input', 'resume the app before recording a release');
      if (s.liveVersion !== null && compareSemver(version, s.liveVersion) <= 0) throw new MemoryError('invalid_input', `version ${version} is not newer than live ${s.liveVersion}`);
      return { ...s, liveVersion: version, draftVersion: s.draftVersion !== null && compareSemver(s.draftVersion, version) <= 0 ? null : s.draftVersion, phase: 'live', openQuestion: null };
    });
    return r.state;
  }

  async recordApproval(appId: string, turnId: string, gate: Gate, approval: { hash: string; verified: boolean; decision: 'approve' | 'reject' }): Promise<AppState> {
    if (approval.verified !== true) throw new MemoryError('invalid_input', 'only a verified approval opens a gate');
    if (approval.decision !== 'approve') throw new MemoryError('invalid_input', 'a rejected card opens no gate');
    const r = await this.mutate(appId, turnId, {}, (s) => {
      if (s.phase === 'paused') throw new MemoryError('invalid_input', 'resume the app before recording an approval');
      if (gate === 'plan') {
        if (s.work.plan.hash === null || approval.hash !== s.work.plan.hash) throw new MemoryError('invalid_input', 'approval hash is not the current plan hash');
        return { ...s, work: { ...s.work, plan: { ...s.work.plan, approvedHash: approval.hash } } };
      }
      if (s.work.plan.approvedHash === null || s.work.plan.approvedHash !== s.work.plan.hash) throw new MemoryError('invalid_input', 'the plan is not approved');
      if (!s.work.release.testsPassed) throw new MemoryError('invalid_input', 'the test report has not passed');
      if (s.work.release.hash === null || approval.hash !== s.work.release.hash) throw new MemoryError('invalid_input', 'approval hash is not the current version hash');
      return { ...s, work: { ...s.work, release: { ...s.work.release, approvedHash: approval.hash } } };
    });
    return r.state;
  }

  async pause(appId: string, opts: { turnId?: string; reason?: string } = {}): Promise<AppState> {
    const turnId = opts.turnId ?? `pause-${this.now().getTime()}`;
    const updates: TurnUpdates = opts.reason ? { decisions: [{ question: 'Pause this app?', answer: opts.reason, reason: 'App paused on request' }] } : {};
    const r = await this.mutate(appId, turnId, updates, (s) => {
      if (s.phase === 'paused') throw new MemoryError('invalid_input', 'app is already paused');
      return { ...s, phase: 'paused', pausedFrom: s.phase };
    });
    return r.state;
  }

  async resume(appId: string, opts: { turnId?: string } = {}): Promise<AppState> {
    const turnId = opts.turnId ?? `resume-${this.now().getTime()}`;
    const r = await this.mutate(appId, turnId, {}, (s) => {
      if (s.phase !== 'paused' || !s.pausedFrom) throw new MemoryError('invalid_input', 'app is not paused');
      return { ...s, phase: s.pausedFrom, pausedFrom: null };
    });
    return r.state;
  }

  async upgradeKit(appId: string, turnId: string, kitVersion: string, reason: string): Promise<AppState> {
    validateKitVersion(kitVersion);
    const r = await this.mutate(
      appId,
      turnId,
      {},
      (s) => ({ ...s, kitVersion }),
      (s) => [{ question: `Move this app from kit ${s.kitVersion} to kit ${kitVersion}?`, answer: kitVersion, reason }],
    );
    return r.state;
  }

  async readAll(appId: string): Promise<MemorySnapshot> {
    assertAppId(appId);
    return (await this.load(appId)).snapshot;
  }

  private async load(appId: string): Promise<{ snapshot: MemorySnapshot; etags: EtagMap }> {
    const [objs, draft, rel] = await Promise.all([
      Promise.all(DOC_FILES.map((f) => this.storage.get(memoryKey(appId, f)))),
      this.storage.list(draftPrefix(appId), 2000),
      this.storage.list(releasesPrefix(appId), 5000),
    ]);
    const by = Object.fromEntries(DOC_FILES.map((f, i) => [f, objs[i]])) as Record<(typeof DOC_FILES)[number], { body: string; etag: string } | null>;
    if (!by.state) throw new MemoryError('not_found', `no memory for app ${appId}`);
    const etags: EtagMap = Object.fromEntries(DOC_FILES.map((f) => [f, by[f]?.etag ?? null]));
    const dp = draftPrefix(appId);
    const releases = [...new Set(rel.map((k) => /^([^/]+)\//.exec(k.slice(releasesPrefix(appId).length))?.[1]).filter((v): v is string => isSemver(v)))].sort(compareSemver);
    return {
      etags,
      snapshot: {
        state: parseState(by.state.body),
        plan: by.plan?.body ?? null,
        prd: by.prd?.body ?? null,
        decisions: parseDecisions(by.decisions?.body ?? null),
        changelog: parseChangelog(by.changelog?.body ?? null),
        conversation: by.conversation?.body ?? null,
        draftFiles: draft.map((k) => k.slice(dp.length)).filter(Boolean),
        releases,
      },
    };
  }

  private parseLease(body: string): Lease {
    try {
      const l = JSON.parse(body) as Lease;
      if (typeof l.holder === 'string' && typeof l.expiresAt === 'string') return l;
    } catch {}
    throw new MemoryError('invalid_state', 'LEASE.json is corrupt');
  }

  private async peekLease(appId: string): Promise<HeldLease | null> {
    const cur = await this.storage.get(memoryKey(appId, 'lease'));
    return cur ? { lease: this.parseLease(cur.body), etag: cur.etag } : null;
  }

  private active(l: Lease): boolean {
    return l.releasedAt === null && Date.parse(l.expiresAt) > this.now().getTime();
  }

  private async acquireLease(appId: string, turnId: string): Promise<HeldLease> {
    const cur = await this.peekLease(appId);
    if (cur && this.active(cur.lease) && cur.lease.holder !== turnId) {
      throw new MemoryError('lease_held', `app ${appId} is busy with turn ${cur.lease.holder}`, { holder: cur.lease.holder, expiresAt: cur.lease.expiresAt });
    }
    const lease: Lease = { holder: turnId, acquiredAt: this.iso(), expiresAt: this.iso(this.leaseTtlMs), releasedAt: null, etags: null };
    const cond: WriteCondition = cur ? { ifMatch: cur.etag } : { ifNoneMatch: '*' };
    let etag: string;
    try {
      etag = await this.storage.put(memoryKey(appId, 'lease'), JSON.stringify(lease), cond, 'application/json');
    } catch (e) {
      if (e instanceof PreconditionFailed) throw new MemoryError('lease_held', `app ${appId} lease was taken by another writer`);
      throw e;
    }
    if (this.leaseSettleMs > 0) {
      await new Promise((r) => setTimeout(r, this.leaseSettleMs));
      const after = await this.peekLease(appId);
      if (!after || after.etag !== etag || after.lease.holder !== turnId) {
        throw new MemoryError('lease_held', `app ${appId} lease was taken by another writer`, { holder: after?.lease.holder ?? null });
      }
    }
    return { lease, etag };
  }

  private async claimLease(appId: string, turnId: string): Promise<{ held: HeldLease; snapshot: MemorySnapshot }> {
    const first = await this.acquireLease(appId, turnId);
    try {
      const { etags, snapshot } = await this.load(appId);
      return { held: await this.writeLease(appId, first, { ...first.lease, etags }), snapshot };
    } catch (e) {
      await this.releaseIfHeld(appId, turnId);
      if (e instanceof MemoryError && e.code === 'lease_lost') throw new MemoryError('lease_held', `app ${appId} lease was taken by another writer`);
      throw e;
    }
  }

  private async writeLease(appId: string, held: HeldLease, next: Lease): Promise<HeldLease> {
    try {
      const etag = await this.storage.put(memoryKey(appId, 'lease'), JSON.stringify(next), { ifMatch: held.etag }, 'application/json');
      return { lease: next, etag };
    } catch (e) {
      if (e instanceof PreconditionFailed) throw new MemoryError('lease_lost', `turn ${held.lease.holder} lost the lease on ${appId}`);
      throw e;
    }
  }

  private async checkLease(appId: string, turnId: string): Promise<HeldLease> {
    const cur = await this.peekLease(appId);
    if (!cur || cur.lease.holder !== turnId || cur.lease.releasedAt !== null || !cur.lease.etags) {
      throw new MemoryError('lease_lost', `turn ${turnId} does not hold the lease on ${appId}`, { holder: cur?.lease.holder ?? null });
    }
    return cur;
  }

  private async releaseIfHeld(appId: string, turnId: string): Promise<boolean> {
    const cur = await this.peekLease(appId).catch(() => null);
    if (!cur || cur.lease.holder !== turnId || cur.lease.releasedAt !== null) return false;
    try {
      await this.writeLease(appId, cur, { ...cur.lease, releasedAt: this.iso() });
      return true;
    } catch {
      return false;
    }
  }

  private async mutate(appId: string, turnId: string, updates: TurnUpdates, transform?: Transform, extraDecisions?: (s: AppState) => DecisionInput[]): Promise<TurnResult> {
    assertAppId(appId);
    assertTurnId(turnId);
    const cur = await this.peekLease(appId);
    if (cur && cur.lease.holder === turnId && cur.lease.releasedAt === null && cur.lease.etags) {
      return this.applyAndMaybeRelease(appId, turnId, cur, updates, transform, false, extraDecisions, false);
    }
    if (!(await this.storage.get(memoryKey(appId, 'state')))) throw new MemoryError('not_found', `no memory for app ${appId}`);
    const { held } = await this.claimLease(appId, turnId);
    return this.applyAndMaybeRelease(appId, turnId, held, updates, transform, true, extraDecisions, true);
  }

  private async applyAndMaybeRelease(
    appId: string,
    turnId: string,
    held: HeldLease,
    updates: TurnUpdates,
    transform: Transform | undefined,
    release: boolean,
    extraDecisions?: (s: AppState) => DecisionInput[],
    releaseOnAnyError = false,
  ): Promise<TurnResult> {
    let lease = await this.writeLease(appId, held, { ...held.lease, expiresAt: this.iso(this.leaseTtlMs) });
    try {
      const { result, etags } = await this.apply(appId, turnId, lease.lease.etags ?? {}, updates, transform, extraDecisions);
      lease = await this.writeLease(appId, lease, { ...lease.lease, etags, releasedAt: release ? this.iso() : null });
      return result;
    } catch (e) {
      if (releaseOnAnyError || (e instanceof MemoryError && (e.code === 'conflict' || e.code === 'invalid_state'))) {
        await this.writeLease(appId, lease, { ...lease.lease, releasedAt: this.iso() }).catch(() => undefined);
      }
      throw e;
    }
  }

  private async apply(
    appId: string,
    turnId: string,
    begin: EtagMap,
    updates: TurnUpdates,
    transform?: Transform,
    extraDecisions?: (s: AppState) => DecisionInput[],
  ): Promise<{ result: TurnResult; etags: EtagMap }> {
    if (typeof updates !== 'object' || updates === null) throw new MemoryError('invalid_input', 'updates must be an object');
    const allowed = ['state', 'decisions', 'changelog', 'conversationSummary', 'plan', 'prd'];
    for (const k of Object.keys(updates)) if (!allowed.includes(k)) throw new MemoryError('invalid_input', `unknown update field ${k}`);
    const patch = updates.state === undefined ? {} : this.wrapInvalid(() => validateStatePatch(updates.state));
    let redactions = 0;
    const clean = (s: string) => {
      const r = redactSecrets(s);
      redactions += r.count;
      return r.text;
    };

    const current = Object.fromEntries(
      await Promise.all(DOC_FILES.map(async (f) => [f, await this.storage.get(memoryKey(appId, f))] as const)),
    ) as Record<(typeof DOC_FILES)[number], { body: string; etag: string } | null>;
    if (!current.state) throw new MemoryError('not_found', `no memory for app ${appId}`);

    const writes = new Map<(typeof DOC_FILES)[number], string>();
    const now = this.iso();
    const prevState = parseState(current.state.body);

    let state: AppState = structuredClone(prevState);
    if (patch.phase && state.phase === 'paused') throw new MemoryError('invalid_input', 'app is paused, resume it before changing phase');
    if (patch.phase) state.phase = patch.phase;
    if (patch.liveVersion !== undefined) state.liveVersion = patch.liveVersion;
    if (patch.draftVersion !== undefined) state.draftVersion = patch.draftVersion;
    if (patch.openQuestion !== undefined) {
      state.openQuestion = patch.openQuestion && { ...patch.openQuestion, text: clean(patch.openQuestion.text), options: patch.openQuestion.options.map((o) => ({ id: o.id, label: clean(o.label) })) };
    }
    if (patch.a2a) state.a2a = { ...state.a2a, ...patch.a2a };
    if (patch.merchant) state.merchant = { ...state.merchant, mid: patch.merchant.mid };
    if (patch.work) {
      const w = patch.work;
      state.work = {
        mode: w.mode ?? state.work.mode,
        plan: { ...state.work.plan, ...w.plan },
        release: { ...state.work.release, ...w.release },
        slices: w.slices ?? state.work.slices,
        attempts: w.attempts ?? state.work.attempts,
      };
    }
    if (transform) state = transform(state);

    const decisionInputs = [...(updates.decisions ?? []), ...(extraDecisions ? extraDecisions(prevState) : [])];
    const decisionIds: string[] = [];
    if (decisionInputs.length) {
      const existing = parseDecisions(current.decisions?.body ?? null);
      const next = [...existing];
      let n = existing.reduce((m, d) => Math.max(m, Number(/^D(\d+)$/.exec(d.id)?.[1] ?? 0)), 0);
      for (const [i, input] of decisionInputs.entries()) {
        if (typeof input !== 'object' || input === null) throw new MemoryError('invalid_input', `decisions[${i}] must be an object`);
        const d = this.wrapInvalid(() =>
          validateDecision(
            {
              id: input.id ?? `D${++n}`,
              question: clean(String(input.question ?? '')),
              answer: clean(String(input.answer ?? '')),
              reason: clean(String(input.reason ?? '')),
              at: input.at ?? now,
              turnId,
            },
            `decisions[${i}]`,
          ),
        );
        const dup = next.find((x) => x.id === d.id);
        if (dup) {
          if (dup.question === d.question && dup.answer === d.answer) {
            decisionIds.push(dup.id);
            continue;
          }
          throw new MemoryError('append_only_violation', `decision ${d.id} already exists with different content`);
        }
        next.push(d);
        decisionIds.push(d.id);
      }
      this.assertPrefix(existing, next, 'DECISIONS.md');
      if (next.length > existing.length) writes.set('decisions', encodeDecisions(next));
    }

    if (updates.changelog !== undefined) {
      const existing = parseChangelog(current.changelog?.body ?? null);
      const c = updates.changelog;
      if (typeof c !== 'object' || c === null) throw new MemoryError('invalid_input', 'changelog must be an object');
      const entry: ChangelogEntry = this.wrapInvalid(() => validateChangelogEntry({ version: c.version, summary: clean(String(c.summary ?? '')), at: c.at ?? now }));
      const same = existing.find((x) => x.version === entry.version);
      if (same && same.summary !== entry.summary) throw new MemoryError('append_only_violation', `changelog already has ${entry.version}`);
      const max = existing.reduce<string | null>((m, x) => (m === null || compareSemver(x.version, m) > 0 ? x.version : m), null);
      if (!same) {
        if (max !== null && compareSemver(entry.version, max) <= 0) throw new MemoryError('invalid_input', `changelog version ${entry.version} must be newer than ${max}`);
        const next = [...existing, entry];
        this.assertPrefix(existing, next, 'CHANGELOG.md');
        writes.set('changelog', encodeChangelog(next));
      }
    }

    for (const [field, file] of [
      ['plan', 'plan'],
      ['prd', 'prd'],
      ['conversationSummary', 'conversation'],
    ] as const) {
      const v = updates[field];
      if (v === undefined) continue;
      if (typeof v !== 'string') throw new MemoryError('invalid_input', `${field} must be a string`);
      writes.set(file, `${clean(v).trim()}\n`);
    }

    state.updatedAt = now;
    state.lastTurnAt = now;
    state.lastTurnId = turnId;
    state = this.wrapInvalid(() => validateState(state));
    if (state.kitVersion !== prevState.kitVersion && !transform) throw new MemoryError('invalid_input', 'kitVersion is pinned, use upgradeKit');
    writes.set('state', `${JSON.stringify(state, null, 2)}\n`);

    for (const [file, body] of writes) {
      if (body.length > this.caps[file]) throw new MemoryError('too_large', `${file} would be ${body.length} chars, cap is ${this.caps[file]}`, { file });
    }
    for (const file of writes.keys()) {
      const was = begin[file] ?? null;
      const is = current[file]?.etag ?? null;
      if (was !== is) throw new MemoryError('conflict', `${file} changed since this turn began`, { file, written: [] });
    }

    const etags: EtagMap = { ...begin };
    const written: string[] = [];
    const order = ['decisions', 'changelog', 'plan', 'prd', 'conversation', 'state'] as const;
    for (const file of order) {
      const body = writes.get(file);
      if (body === undefined) continue;
      const was = etags[file] ?? null;
      try {
        etags[file] = await this.storage.put(
          memoryKey(appId, file),
          body,
          was === null ? { ifNoneMatch: '*' } : { ifMatch: was },
          file === 'state' ? 'application/json' : 'text/markdown; charset=utf-8',
        );
        written.push(file);
      } catch (e) {
        if (e instanceof PreconditionFailed) throw new MemoryError('conflict', `${file} was changed by another writer`, { file, written });
        throw e;
      }
    }
    return { result: { state, written, decisionIds, redactions }, etags };
  }

  private assertPrefix<T>(before: T[], after: T[], file: string): void {
    if (after.length < before.length || !before.every((x, i) => isDeepStrictEqual(x, after[i]))) {
      throw new MemoryError('append_only_violation', `${file} would lose earlier entries`);
    }
  }

  private wrapInvalid<T>(fn: () => T): T {
    try {
      return fn();
    } catch (e) {
      if (e instanceof MemoryError && e.code === 'invalid_state') throw new MemoryError('invalid_input', e.message, e.details);
      throw e;
    }
  }
}
