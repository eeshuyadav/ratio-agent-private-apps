import { createHash, randomUUID } from 'node:crypto';
import { verifyApproval, type DashboardKey } from './approval.ts';
import type { AppMemory, BuilderBackend, BuilderContext, BuilderInput, MemoryFile } from './backend.ts';
import { type StepEvent, type StepInput, turnIdFor, validateStepEvent } from '../../contract/src/index.ts';
import { artifactOf, CONTRACT_VERSION, dataPart, validateOutput, type ParsedSend } from './contract.ts';
import { A2aError, fail } from './errors.ts';
import type { Repository } from './store.ts';
import { TASK_STATES, TERMINAL, waitingFor, type Message, type Principal, type StreamEvent, type TaskRecord, type TaskState } from './types.ts';

export const IDEMPOTENCY_RETENTION_MS = 30 * 24 * 3_600_000;
export const DEFAULT_PAUSE_AFTER_MS = 30 * 60_000;
export const IN_FLIGHT_MS = 60_000;
export const STEP_INTERVAL_MS = 300;

export interface EngineOptions {
  readonly repo: Repository;
  readonly backend: BuilderBackend;
  readonly dashboardKeys: readonly DashboardKey[];
  readonly metadataKey: string;
  readonly now?: () => number;
  readonly pauseAfterMs?: number;
  readonly stepIntervalMs?: number;
}

export type Listener = (ev: StreamEvent, task: TaskRecord, seq: number | null) => void;

interface StepState {
  seq: number;
  lastLabel: string | null;
  lastAt: number;
  pending: StepInput | null;
  timer: ReturnType<typeof setTimeout> | null;
}

export interface SendOutcome {
  readonly task: TaskRecord;
  readonly duplicate: boolean;
  readonly snapshot: Record<string, unknown>;
  readonly answer: string;
  readonly cursor: number;
  readonly off?: () => void;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const iso = (ms: number): string => new Date(ms).toISOString();

export function fingerprint(m: Message): string {
  const meta = isRec(m.metadata) ? Object.fromEntries(Object.entries(m.metadata).map(([k, v]) => [k, isRec(v) ? Object.fromEntries(Object.entries(v).filter(([f]) => f !== 'traceparent')) : v])) : null;
  return createHash('sha256').update(canonical({ parts: m.parts, taskId: m.taskId ?? null, contextId: m.contextId ?? null, metadata: meta })).digest('hex');
}

function sendResult(messageId: string, t: TaskRecord, at: number): string {
  const data = { messageId, taskId: t.id, contextId: t.appId, acceptedAt: iso(at) };
  return JSON.stringify({ artifactId: 'send-result', name: 'send-result', parts: [{ data, mediaType: 'application/json' }], metadata: { kind: 'send-result' } });
}

function canonical(v: unknown): string {
  if (Array.isArray(v)) return `[${v.map(canonical).join(',')}]`;
  if (isRec(v)) return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`;
  return JSON.stringify(v);
}

export class Engine {
  readonly repo: Repository;
  private readonly backend: BuilderBackend;
  private readonly keys: readonly DashboardKey[];
  private readonly metaKey: string;
  private readonly now: () => number;
  private readonly pauseAfterMs: number;
  private queue: Promise<unknown> = Promise.resolve();
  private readonly listeners = new Map<string, Set<Listener>>();
  private readonly controllers = new Map<string, AbortController>();
  private readonly running = new Map<string, Promise<void>>();
  private readonly stepIntervalMs: number;
  private readonly steps = new Map<string, StepState>();

  constructor(o: EngineOptions) {
    this.repo = o.repo;
    this.backend = o.backend;
    this.keys = o.dashboardKeys;
    this.metaKey = o.metadataKey;
    this.now = o.now ?? Date.now;
    this.pauseAfterMs = o.pauseAfterMs ?? DEFAULT_PAUSE_AFTER_MS;
    this.stepIntervalMs = o.stepIntervalMs ?? STEP_INTERVAL_MS;
  }

  private serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.queue.then(fn, fn);
    this.queue = run.catch(() => undefined);
    return run;
  }

  subscribe(taskId: string, fn: Listener): () => void {
    const set = this.listeners.get(taskId) ?? new Set<Listener>();
    set.add(fn);
    this.listeners.set(taskId, set);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(taskId);
    };
  }

  private async emit(task: TaskRecord, ev: StreamEvent): Promise<void> {
    const seq = await this.repo.appendEvent(task.id, this.now(), ev);
    for (const fn of [...(this.listeners.get(task.id) ?? [])]) fn(ev, task, seq);
  }

  step(taskId: string, input: StepInput): void {
    const st = this.steps.get(taskId) ?? { seq: 0, lastLabel: null, lastAt: -Infinity, pending: null, timer: null };
    this.steps.set(taskId, st);
    if (input.label === (st.pending?.label ?? st.lastLabel)) return;
    const wait = st.lastAt + this.stepIntervalMs - Date.now();
    if (wait <= 0 && !st.timer) return void this.sendStep(taskId, st, input);
    st.pending = input;
    st.timer ??= setTimeout(() => {
      st.timer = null;
      const next = st.pending;
      st.pending = null;
      if (next) void this.sendStep(taskId, st, next);
    }, Math.max(0, wait));
  }

  private dropSteps(taskId: string, forget: boolean): void {
    const st = this.steps.get(taskId);
    if (!st) return;
    if (st.timer) clearTimeout(st.timer);
    st.timer = null;
    st.pending = null;
    st.lastLabel = null;
    if (forget) this.steps.delete(taskId);
  }

  private async sendStep(taskId: string, st: StepState, input: StepInput): Promise<void> {
    st.lastAt = Date.now();
    st.lastLabel = input.label;
    const listeners = this.listeners.get(taskId);
    if (!listeners || listeners.size === 0) return;
    let step: StepEvent;
    try {
      step = validateStepEvent({ seq: st.seq + 1, at: input.at, label: input.label, kind: input.kind });
    } catch {
      return;
    }
    st.seq = step.seq;
    const t = await this.repo.getTask(taskId).catch(() => null);
    if (!t || t.state !== 'TASK_STATE_WORKING' || t.open) return;
    const ev: StreamEvent = { statusUpdate: { taskId: t.id, contextId: t.appId, status: { state: t.state, timestamp: step.at }, metadata: { [this.metaKey]: { step } } } };
    for (const fn of [...(this.listeners.get(taskId) ?? [])]) fn(ev, t, null);
  }

  private statusEvent(task: TaskRecord, metadata?: Rec): StreamEvent {
    const waiting = task.state === 'TASK_STATE_INPUT_REQUIRED' && task.open ? { [this.metaKey]: { waitingFor: waitingFor(task.open), ...((metadata?.[this.metaKey] as Rec | undefined) ?? {}) } } : metadata;
    return { statusUpdate: { taskId: task.id, contextId: task.appId, status: this.status(task), ...(waiting ? { metadata: waiting } : {}) } };
  }

  private status(task: TaskRecord): Rec {
    return { state: task.state, timestamp: iso(task.updatedAt), ...(task.statusMessage ? { message: task.statusMessage } : {}) };
  }

  async idle(): Promise<void> {
    while (this.running.size > 0) await Promise.all([...this.running.values()]);
    await this.queue;
  }

  private checkMerchant(p: Principal, parsed: ParsedSend): void {
    const m = parsed.meta;
    if (m.storeId !== p.storeId || (p.userId !== null && m.userId !== p.userId)) fail('forbidden', { reason: 'merchant', detail: 'metadata store or user does not match the token' });
    if (m.mid !== null && m.mid !== p.mid) fail('forbidden', { reason: 'merchant', detail: 'mid is not in the token' });
  }

  private needScope(p: Principal, scope: string): void {
    if (!p.scopes.includes(scope)) fail('forbidden', { reason: 'scope', detail: `scope ${scope} is required` });
  }

  private async ownTask(p: Principal, id: string): Promise<TaskRecord> {
    const t = await this.repo.getTask(id);
    if (!t || t.storeId !== p.storeId || t.clientId !== p.clientId) return fail('not_found');
    return t;
  }

  async taskFor(p: Principal, id: unknown): Promise<TaskRecord> {
    this.needScope(p, 'app.read');
    if (typeof id !== 'string') fail('invalid_request', { detail: 'id is required' });
    return this.ownTask(p, id as string);
  }

  async send(p: Principal, parsed: ParsedSend, listener?: Listener): Promise<SendOutcome> {
    this.checkMerchant(p, parsed);
    const hash = fingerprint(parsed.message);
    const now = this.now();
    const claim = await this.repo.claimIdempotency(p.clientId, p.storeId, parsed.messageId, hash, now, now - IN_FLIGHT_MS, now - IDEMPOTENCY_RETENTION_MS);
    if (!claim.claimed) {
      const seen = claim.existing;
      if (seen.hash !== hash) fail('idempotency_conflict');
      if (seen.state === 'pending') fail('in_progress');
      return this.serial(async () => {
        const task = (await this.repo.getTask(seen.taskId)) as TaskRecord;
        const off = listener ? this.subscribe(task.id, listener) : undefined;
        const answer = seen.answer ?? sendResult(parsed.messageId, task, seen.createdAt);
        const snapshot = await this.snapshot(task, { historyLength: parsed.historyLength, includeArtifacts: !!listener && TERMINAL.has(task.state) });
        return { task, duplicate: true, snapshot, answer, cursor: await this.repo.lastSeq(task.id), off };
      });
    }
    return this.serial(async () => {
      let accepted: { task: TaskRecord; input: BuilderInput | null; answer: string };
      try {
        accepted = await this.repo.tx(() => this.accept(p, parsed, hash));
      } catch (e) {
        await this.repo.releaseIdempotency(p.clientId, p.storeId, parsed.messageId, now);
        throw e;
      }
      const { task, input, answer } = accepted;
      const off = listener ? this.subscribe(task.id, listener) : undefined;
      const snapshot = await this.snapshot(task, { historyLength: parsed.historyLength, includeArtifacts: !!listener && TERMINAL.has(task.state) });
      const cursor = await this.repo.lastSeq(task.id);
      if (input) setImmediate(() => this.dispatch(task.id, input, turnIdFor(parsed.messageId)));
      return { task, duplicate: false, snapshot, answer, cursor, off };
    });
  }

  private async accept(p: Principal, parsed: ParsedSend, hash: string): Promise<{ task: TaskRecord; input: BuilderInput | null; answer: string }> {
    const now = this.now();
    const input = parsed.input;
    let task: TaskRecord;
    let next: BuilderInput | null;
    if (input.kind === 'new_request' || (input.kind === 'text' && parsed.taskId === null)) {
      if (parsed.taskId !== null) fail('invalid_request', { detail: 'new_request starts a task: send it without taskId' });
      const req = input.kind === 'text' ? { kind: 'new_request' as const, text: input.text, storeFacts: {}, appId: null } : input;
      let appId = req.appId;
      if (appId !== null) {
        this.needScope(p, 'app.edit');
        const app = await this.repo.getApp(appId);
        if (!app || app.storeId !== p.storeId) fail('app_not_found');
        if (parsed.contextId !== null && parsed.contextId !== appId) fail('invalid_request', { detail: 'contextId must equal appId' });
        const open = await this.repo.openTaskForApp(appId);
        if (open) fail('app_busy', { taskId: open.id });
      } else {
        this.needScope(p, 'app.build');
        if (parsed.contextId !== null) fail('invalid_request', { detail: 'a new app has no contextId: the builder assigns the appId' });
        appId = `app_${randomUUID()}`;
        await this.repo.putApp({ appId, storeId: p.storeId, mid: p.mid, createdAt: now, publishedVersion: null });
      }
      task = {
        id: `task_${randomUUID()}`,
        appId,
        clientId: p.clientId,
        storeId: p.storeId,
        mid: p.mid,
        userId: parsed.meta.userId,
        intent: req.appId === null ? 'app.build' : 'app.edit',
        state: 'TASK_STATE_SUBMITTED',
        open: null,
        paused: false,
        pausedAt: null,
        stateSince: now,
        statusMessage: null,
        approvedPublish: null,
        createdAt: now,
        updatedAt: now,
      };
      next = { kind: 'new_request', text: req.text, storeFacts: req.storeFacts, isNewApp: req.appId === null };
    } else {
      if (parsed.taskId === null) fail('invalid_request', { detail: `${input.kind} needs a taskId` });
      task = await this.ownTask(p, parsed.taskId as string);
      if (parsed.contextId !== null && parsed.contextId !== task.appId) fail('invalid_request', { detail: 'contextId does not match the task' });
      this.needScope(p, task.intent);
      if (TERMINAL.has(task.state)) fail('task_ended', { taskId: task.id });
      next = this.continueWith(task, input, p);
    }
    await this.repo.putTask(task);
    await this.repo.appendMessage(task.id, { ...parsed.message, taskId: task.id, contextId: task.appId });
    const answer = sendResult(parsed.messageId, task, now);
    await this.repo.putIdempotency(p.clientId, p.storeId, parsed.messageId, { hash, taskId: task.id, createdAt: now, state: 'sent', answer });
    if (task.state === 'TASK_STATE_WORKING' || task.state === 'TASK_STATE_CANCELED') await this.emit(task, this.statusEvent(task));
    return { task, input: next, answer };
  }

  private continueWith(task: TaskRecord, input: Exclude<ParsedSend['input'], { kind: 'new_request' }>, p: Principal): BuilderInput | null {
    const open = task.open;
    const resumed = task.paused;
    if (input.kind === 'text') {
      if (open?.kind === 'continue') {
        this.markWorking(task);
        return { kind: 'continue' };
      }
      if (open && open.kind !== 'question') fail('approval_signature_required');
      return fail('typed_part_required');
    }
    if (input.kind === 'cancel') {
      this.markCanceled(task);
      return { kind: 'cancel', reason: input.reason };
    }
    if (input.kind === 'answer') {
      if (!open || open.kind !== 'question') return fail('question_closed');
      if (input.questionId !== open.id) fail('stale_question');
      const q = open.question;
      const valid = new Set(q.options.map((o) => o.id));
      if (input.optionIds.some((o) => !valid.has(o)) || new Set(input.optionIds).size !== input.optionIds.length) fail('invalid_option');
      if (!q.multiSelect && input.optionIds.length > 1) fail('invalid_option', { detail: 'this question takes one option' });
      if (input.text !== null && !q.allowFreeText) fail('invalid_option', { detail: 'this question takes no free text' });
      if (input.optionIds.length === 0 && input.text === null) fail('invalid_option', { detail: 'choose an option or type an answer' });
      this.markWorking(task);
      return { kind: 'answer', questionId: input.questionId, optionIds: input.optionIds, text: input.text, resumed };
    }
    if (!open || (open.kind !== 'plan_card' && open.kind !== 'publish_card') || open.id !== input.cardId) return fail('card_closed');
    const verdict = verifyApproval(input, p.storeId, this.keys, this.now());
    if (!verdict.ok) fail('approval_invalid', { reason: verdict.reason });
    if (input.hash !== open.hash) fail('hash_mismatch');
    task.approvedPublish = open.kind === 'publish_card' && input.decision === 'approve' ? { cardId: open.id, version: open.version } : null;
    this.markWorking(task);
    return { kind: 'approval', cardKind: open.kind, cardId: open.id, hash: open.hash, decision: input.decision, verified: true, resumed };
  }

  private markWorking(t: TaskRecord): void {
    const now = this.now();
    t.state = 'TASK_STATE_WORKING';
    t.open = null;
    t.paused = false;
    t.pausedAt = null;
    t.statusMessage = null;
    t.stateSince = now;
    t.updatedAt = now;
  }

  private markCanceled(t: TaskRecord): void {
    const now = this.now();
    t.state = 'TASK_STATE_CANCELED';
    t.open = null;
    t.statusMessage = null;
    t.stateSince = now;
    t.updatedAt = now;
    this.controllers.get(t.id)?.abort();
  }

  private memory(appId: string): AppMemory {
    return {
      read: (name: MemoryFile) => this.repo.readMemory(appId, name),
      write: (name: MemoryFile, content: string) => this.repo.writeMemory(appId, name, content, this.now()),
    };
  }

  private dispatch(taskId: string, input: BuilderInput, turnId: string): void {
    const prior = this.running.get(taskId) ?? Promise.resolve();
    const run = prior.then(() => this.runBackend(taskId, input, turnId));
    this.running.set(taskId, run);
    void run.finally(() => {
      if (this.running.get(taskId) === run) this.running.delete(taskId);
    });
  }

  private async runBackend(taskId: string, input: BuilderInput, turnId: string): Promise<void> {
    const ctrl = input.kind === 'cancel' ? new AbortController() : (this.controllers.get(taskId) ?? new AbortController());
    if (input.kind !== 'cancel') this.controllers.set(taskId, ctrl);
    const started = await this.serial(async () => {
      const t = await this.repo.getTask(taskId);
      if (!t) return null;
      if (TERMINAL.has(t.state) && input.kind !== 'cancel') return null;
      if (t.state === 'TASK_STATE_SUBMITTED') {
        t.state = 'TASK_STATE_WORKING';
        t.stateSince = t.updatedAt = this.now();
        await this.repo.putTask(t);
        await this.emit(t, this.statusEvent(t));
      }
      const app = await this.repo.getApp(t.appId);
      return { t, published: app?.publishedVersion ?? null };
    });
    if (!started) return;
    const { t, published } = started;
    const ctx: BuilderContext = {
      taskId,
      turnId,
      appId: t.appId,
      merchant: { storeId: t.storeId, mid: t.mid, userId: t.userId },
      intent: t.intent,
      publishedVersion: published,
      memory: this.memory(t.appId),
      signal: ctrl.signal,
      emit: (out, meta) => {
        this.dropSteps(taskId, false);
        return this.serial(() => this.applyOutput(taskId, out, meta));
      },
      progress: (step) => {
        if (!ctrl.signal.aborted) this.step(taskId, step);
      },
    };
    try {
      await this.backend.handle(input, ctx);
    } catch (e) {
      if (ctrl.signal.aborted || input.kind === 'cancel') return;
      const what = e instanceof Error ? e.message.slice(0, 200) : 'the builder stopped';
      await this.serial(() => this.applyOutput(taskId, { kind: 'problem', code: 'internal', what: `The builder hit an error: ${what}`, next: 'Nothing was published. Ask again to retry.', retrying: false })).catch(() => undefined);
    }
  }

  private agentMessage(t: TaskRecord, out: unknown, meta?: Rec): Message {
    return { messageId: `msg_${randomUUID()}`, role: 'ROLE_AGENT', parts: [dataPart(out as never)], taskId: t.id, contextId: t.appId, ...(meta ? { metadata: { [this.metaKey]: meta } } : {}) };
  }

  private async applyOutput(taskId: string, raw: unknown, meta?: Readonly<Record<string, unknown>>): Promise<void> {
    const out = validateOutput(raw);
    const extra = meta && Object.keys(meta).length ? (JSON.parse(JSON.stringify(meta)) as Rec) : undefined;
    await this.repo.tx(async () => {
      const t = (await this.repo.getTask(taskId)) as TaskRecord;
      if (TERMINAL.has(t.state)) throw new Error('the task has ended');
      const now = this.now();
      const before = t.state;
      let statusChanged = false;
      if (out.kind === 'question' || out.kind === 'plan_card' || out.kind === 'publish_card') {
        if (t.open) throw new Error('only one open question or card at a time');
        t.open =
          out.kind === 'question'
            ? { kind: 'question', id: out.questionId, question: out }
            : out.kind === 'plan_card'
              ? { kind: 'plan_card', id: out.cardId, hash: out.planHash }
              : { kind: 'publish_card', id: out.cardId, hash: out.versionHash, version: out.version };
        t.state = 'TASK_STATE_INPUT_REQUIRED';
        statusChanged = true;
      } else if (out.kind === 'done') {
        if (t.open) throw new Error('done while a question or card is open');
        const app = await this.repo.getApp(t.appId);
        if (app && t.approvedPublish && out.version === t.approvedPublish.version) await this.repo.putApp({ ...app, publishedVersion: out.version });
        t.state = 'TASK_STATE_COMPLETED';
        statusChanged = true;
      } else if (out.kind === 'problem' && out.limit === 'budget') {
        if (t.open) throw new Error('only one open question or card at a time');
        t.open = { kind: 'continue', id: `continue-${randomUUID()}` };
        t.state = 'TASK_STATE_INPUT_REQUIRED';
        statusChanged = true;
      } else if (out.kind === 'problem') {
        t.state = out.retrying ? 'TASK_STATE_WORKING' : 'TASK_STATE_FAILED';
        if (!out.retrying) t.open = null;
        statusChanged = true;
      } else if (out.kind === 'install_ready') {
        const app = await this.repo.getApp(t.appId);
        if (!t.approvedPublish || t.approvedPublish.version !== out.version) throw new Error('install_ready needs an approved publish of that version');
        if (app?.publishedVersion) throw new Error('install_ready is for the first publish only');
      }
      if (statusChanged) {
        t.statusMessage = this.agentMessage(t, out, extra);
        await this.repo.appendMessage(t.id, t.statusMessage);
      }
      if (t.state !== before) t.stateSince = now;
      t.updatedAt = now;
      await this.repo.putTask(t);
      const base = artifactOf(out);
      const artifact = extra ? { ...base, metadata: { ...base.metadata, [this.metaKey]: extra } } : base;
      await this.repo.putArtifact(t.id, artifact);
      await this.emit(t, { artifactUpdate: { taskId: t.id, contextId: t.appId, artifact, append: false, lastChunk: true } });
      if (statusChanged) await this.emit(t, this.statusEvent(t));
      if (TERMINAL.has(t.state)) this.dropSteps(t.id, true);
    });
  }

  async snapshot(t: TaskRecord, o: { historyLength?: number; includeArtifacts?: boolean; asOfCursor?: boolean } = {}): Promise<Rec> {
    const block: Rec = {
      appId: t.appId,
      storeId: t.storeId,
      ...(t.mid ? { mid: t.mid } : {}),
      intent: t.intent,
      paused: t.paused,
      ...(t.pausedAt ? { pausedAt: iso(t.pausedAt) } : {}),
      open: t.open ? { kind: t.open.kind, id: t.open.id } : null,
      ...(t.open && t.state === 'TASK_STATE_INPUT_REQUIRED' ? { waitingFor: waitingFor(t.open) } : {}),
      ...(o.asOfCursor ? { snapshot: 'as-of-cursor' } : {}),
    };
    const status = o.asOfCursor ? { state: 'TASK_STATE_WORKING', timestamp: iso(t.updatedAt) } : this.status(t);
    const out: Rec = { id: t.id, contextId: t.appId, status, metadata: { contractVersion: CONTRACT_VERSION, [this.metaKey]: block } };
    if (o.includeArtifacts !== false) {
      const artifacts = await this.repo.artifacts(t.id);
      if (artifacts.length > 0) out.artifacts = artifacts;
    }
    if (o.historyLength !== 0) {
      const all = await this.repo.messages(t.id);
      const history = o.historyLength === undefined ? all : all.slice(-o.historyLength);
      if (history.length > 0) out.history = history;
    }
    return out;
  }

  async getTask(p: Principal, params: unknown): Promise<Rec> {
    this.needScope(p, 'app.read');
    const prm = this.params(params, ['id', 'historyLength', 'tenant']);
    if (typeof prm.id !== 'string') fail('invalid_request', { detail: 'id is required' });
    const historyLength = this.historyLength(prm.historyLength);
    return this.snapshot(await this.ownTask(p, prm.id as string), { historyLength });
  }

  cancel(p: Principal, params: unknown): Promise<Rec> {
    return this.serial(async () => {
      const prm = this.params(params, ['id', 'metadata', 'tenant']);
      if (typeof prm.id !== 'string') fail('invalid_request', { detail: 'id is required' });
      const t = await this.ownTask(p, prm.id as string);
      this.needScope(p, t.intent);
      if (TERMINAL.has(t.state)) fail('not_cancelable', { taskId: t.id });
      await this.repo.tx(async () => {
        this.markCanceled(t);
        this.dropSteps(t.id, true);
        await this.repo.putTask(t);
        await this.emit(t, this.statusEvent(t));
      });
      setImmediate(() => this.dispatch(t.id, { kind: 'cancel', reason: null }, `cancel-${t.id}`));
      return this.snapshot(t, { historyLength: 0 });
    });
  }

  async listTasks(p: Principal, params: unknown): Promise<Rec> {
    this.needScope(p, 'app.read');
    const prm = this.params(params ?? {}, ['contextId', 'status', 'pageSize', 'pageToken', 'historyLength', 'statusTimestampAfter', 'includeArtifacts', 'tenant']);
    const pageSize = prm.pageSize ?? 50;
    if (!Number.isInteger(pageSize) || (pageSize as number) < 1 || (pageSize as number) > 100) fail('invalid_request', { detail: 'pageSize must be 1 to 100' });
    if (prm.status !== undefined && !TASK_STATES.includes(prm.status as TaskState)) fail('invalid_request', { detail: 'unknown status' });
    if (prm.contextId !== undefined && typeof prm.contextId !== 'string') fail('invalid_request', { detail: 'contextId must be a string' });
    if (prm.includeArtifacts !== undefined && typeof prm.includeArtifacts !== 'boolean') fail('invalid_request', { detail: 'includeArtifacts must be a boolean' });
    let after: number | undefined;
    if (prm.statusTimestampAfter !== undefined) {
      after = Date.parse(String(prm.statusTimestampAfter));
      if (Number.isNaN(after)) fail('invalid_request', { detail: 'statusTimestampAfter must be a timestamp' });
    }
    let offset = 0;
    if (prm.pageToken !== undefined && prm.pageToken !== '') {
      const m = /^o:(\d{1,9})$/.exec(Buffer.from(String(prm.pageToken), 'base64url').toString());
      if (!m) fail('invalid_request', { detail: 'pageToken is not valid' });
      offset = Number((m as RegExpExecArray)[1]);
    }
    const historyLength = this.historyLength(prm.historyLength);
    const { tasks, total } = await this.repo.listTasks({
      storeId: p.storeId,
      ...(prm.contextId !== undefined ? { contextId: prm.contextId as string } : {}),
      ...(prm.status !== undefined ? { state: prm.status as TaskState } : {}),
      ...(after !== undefined ? { updatedAfter: after } : {}),
      offset,
      limit: pageSize as number,
    });
    const own = tasks.filter((t) => t.clientId === p.clientId);
    const next = offset + (pageSize as number) < total ? Buffer.from(`o:${offset + (pageSize as number)}`).toString('base64url') : '';
    return {
      tasks: await Promise.all(own.map((t) => this.snapshot(t, { historyLength, includeArtifacts: prm.includeArtifacts === true }))),
      nextPageToken: next,
      pageSize,
      totalSize: total,
    };
  }

  private params(v: unknown, allowed: readonly string[]): Rec {
    if (!isRec(v)) return fail('invalid_request', { detail: 'params must be an object' });
    for (const k of Object.keys(v)) if (!allowed.includes(k)) fail('invalid_request', { detail: `unknown field ${k} in params` });
    return v;
  }

  private historyLength(v: unknown): number | undefined {
    if (v === undefined) return undefined;
    if (!Number.isInteger(v) || (v as number) < 0) fail('invalid_request', { detail: 'historyLength must be a non-negative integer' });
    return v as number;
  }

  sweep(): Promise<number> {
    return this.serial(async () => {
      const now = this.now();
      const due = await this.repo.waitingSince(now - this.pauseAfterMs);
      for (const t of due) {
        await this.repo.tx(async () => {
          t.paused = true;
          t.pausedAt = now;
          t.updatedAt = now;
          await this.repo.putTask(t);
          await this.emit(t, this.statusEvent(t, { [this.metaKey]: { paused: true, pausedAt: iso(now) } }));
        });
        setImmediate(() => this.dispatch(t.id, { kind: 'pause' }, `pause-${t.id}-${now}`));
      }
      return due.length;
    });
  }

  async waitStarted(taskId: string, timeoutMs: number): Promise<void> {
    const t = await this.repo.getTask(taskId);
    if (!t || t.state !== 'TASK_STATE_SUBMITTED') return;
    await new Promise<void>((resolve) => {
      const timer = setTimeout(done, timeoutMs);
      const off = this.subscribe(taskId, (_ev, task) => {
        if (task.state !== 'TASK_STATE_SUBMITTED') done();
      });
      function done(): void {
        clearTimeout(timer);
        off();
        resolve();
      }
    });
  }
}

export { A2aError };
