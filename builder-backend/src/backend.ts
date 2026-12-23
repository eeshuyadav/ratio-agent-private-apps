import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import type { BuilderBackend, BuilderContext, BuilderInput } from '../../a2a/src/backend.ts';
import { type AppState, type BackendEvent, type BuilderOutput, validateBackendEvent, MEMORY_DIR, MEMORY_FILES, type Problem, planGateOpen, publishGateOpen, type TurnEvent, toTurnInput, versionHash } from '../../contract/src/index.ts';
import { MemoryError } from '../../builder-memory/src/errors.ts';
import { memoryKey } from '../../builder-memory/src/keys.ts';
import type { BuilderMemory, TurnUpdates } from '../../builder-memory/src/memory.ts';
import type { StatePatch } from '../../builder-memory/src/schema.ts';
import type { MemoryStorage } from '../../builder-memory/src/storage.ts';
import { TurnFailure } from './errors.ts';
import { freezeWorkspace, frozenDir, hashTree } from './freeze.ts';
import { buildUserMessage, type Kit, SYSTEM_APPEND } from './kit.ts';
import { installKit } from './kitInstall.ts';
import { LiveRunner } from './liveRunner.ts';
import type { BuilderRepository, FrozenBuild, Spend } from './repo.ts';
import { type FakeScript, type Frame, MCP_TOOLS, type RunResult, RUNNER_PROTOCOL, type SpecFile, type TurnSpec, type Usage } from './runner/protocol.ts';
import { type BuilderSandbox, type RunnerProcess, SandboxGone, type SandboxProvider } from './sandbox.ts';
import { TraceRecorder, type TurnTrace } from './trace.ts';
import type { TurnTokens } from './tokens.ts';
import { acceptMessage, type CheckResult, type LiveTurn, mergeUpdates, type ProvisioningRequest, type TurnRegistry } from './turnRegistry.ts';

export interface WatchdogConfig {
  readonly shortMs: number;
  readonly longMs: number;
  readonly graceMs: number;
}

export interface ModelConfig {
  readonly small: string;
  readonly large: string;
  readonly byPhase: Readonly<Record<string, string>>;
  readonly smallPhases?: readonly string[];
}

export interface RunCaps {
  readonly toolCalls: number;
  readonly wallMs: number;
}

export interface BusyRetry {
  readonly retries: number;
  readonly backoffMs: number;
}

export interface PublishRequest {
  readonly appId: string;
  readonly taskId: string;
  readonly version: string;
  readonly versionHash: string;
  readonly frozen: FrozenBuild;
  readonly sandbox: BuilderSandbox;
  readonly merchant: { readonly storeId: string; readonly mid: string | null };
  readonly publishedVersion: string | null;
  readonly plan: { readonly title: string; readonly scopes: readonly string[] } | null;
}

export interface PendingStep {
  readonly kind: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface PublishOutcome {
  readonly kind: 'install_ready' | 'done';
  readonly version: string;
  readonly installUrl?: string;
  readonly summary?: string;
  readonly changes?: readonly string[];
  readonly pendingSteps: readonly PendingStep[];
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface Publisher {
  publish(r: PublishRequest): Promise<PublishOutcome | void>;
}

export interface Emission {
  readonly message: BuilderOutput;
  readonly meta?: Readonly<Record<string, unknown>>;
}

export function publishEmissions(o: PublishOutcome, frozen: FrozenBuild, publishedVersion: string | null): Emission[] {
  const meta = { publish: { version: o.version, pendingSteps: o.pendingSteps, ...(o.details ? { details: o.details } : {}) } };
  const changes = (o.changes ?? frozen.goesLive ?? []).slice(0, 20).map((c) => c.slice(0, 500));
  const first = publishedVersion === null && o.kind === 'install_ready';
  const summary = (o.summary ?? (first ? `Version ${o.version} of your app is ready to install on your store.` : `Version ${o.version} of your app is live on your store.`)).slice(0, 1000);
  const done: Emission = { message: { kind: 'done', summary, changes: changes.length ? changes : [`Version ${o.version}`], version: o.version }, meta };
  if (!first) return [done];
  return [{ message: { kind: 'install_ready', version: o.version, ...(o.installUrl ? { installUrl: o.installUrl } : {}) }, meta }, done];
}

export const SMALL_PHASES: readonly string[] = ['intake', 'discovery', 'plan_pending'];
export const DEFAULT_MODELS: ModelConfig = { small: 'claude-sonnet-5-5', large: 'claude-opus-5-5', byPhase: {}, smallPhases: SMALL_PHASES };

export function modelFor(m: ModelConfig, phase: string, event: TurnEvent): string {
  const pinned = m.byPhase[phase];
  if (pinned) return pinned;
  return (m.smallPhases ?? SMALL_PHASES).includes(phase) && event.kind !== 'approval' ? m.small : m.large;
}

export interface FakeTurnContext {
  readonly appId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly chain: number;
  readonly event: TurnEvent;
  readonly phase: string;
}

export interface SdkBackendOptions {
  readonly repo: BuilderRepository;
  readonly memory: BuilderMemory;
  readonly storage: MemoryStorage;
  readonly sandboxes: SandboxProvider;
  readonly tokens: TurnTokens;
  readonly registry: TurnRegistry;
  readonly kit: Kit;
  readonly callbackBaseUrl: string;
  readonly llmBaseUrl: string;
  readonly models?: Partial<ModelConfig>;
  readonly maxTurns?: number;
  readonly maxChainedTurns?: number;
  readonly budgetUsd?: number;
  readonly budgetTokens?: number;
  readonly caps?: { readonly build?: Partial<RunCaps>; readonly edit?: Partial<RunCaps> };
  readonly maxLimitGrants?: number;
  readonly busy?: Partial<BusyRetry>;
  readonly watchdog?: Partial<WatchdogConfig>;
  readonly idlePauseMs?: number;
  readonly sandboxTimeoutMs?: number;
  readonly liveRunner?: boolean;
  readonly log?: (event: string, detail: Readonly<Record<string, unknown>>) => void;
  readonly verifyChecksOnPublish?: boolean;
  readonly publisher?: Publisher;
  readonly fakeScript?: (c: FakeTurnContext) => FakeScript;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly onTrace?: (t: TurnTrace) => void;
}

type TurnResult = BuilderOutput | Emission[];

const CONTINUE_KINDS = new Set(['progress', 'preview', 'test_report', 'install_ready']);
const LONG_PHASES = new Set(['building', 'reviewing', 'testing', 'publishing', 'publish_pending']);
const PLAN_PHASES = new Set(['building', 'reviewing', 'testing', 'publish_pending', 'publishing']);
const STATE_FILE = '.builder/STATE.json' as const;
const DOC_FILES = ['state', 'plan', 'prd', 'decisions', 'changelog', 'conversation'] as const;

export const DEFAULTS = {
  maxTurns: 60,
  maxChainedTurns: 20,
  budgetUsd: 17.5,
  budgetTokens: 20_000_000,
  caps: { build: { toolCalls: 600, wallMs: 3 * 3_600_000 }, edit: { toolCalls: 200, wallMs: 30 * 60_000 } } satisfies Record<string, RunCaps>,
  maxLimitGrants: 2,
  busy: { retries: 10, backoffMs: 30_000 } satisfies BusyRetry,
  idlePauseMs: 30 * 60_000,
  watchdog: { shortMs: 180_000, longMs: 900_000, graceMs: 10_000 } satisfies WatchdogConfig,
};

export function sessionIdFor(appId: string, conversation: string): string {
  const h = createHash('sha256').update(`ratio-builder-session\0${appId}\0${conversation}`).digest('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${((Number.parseInt(h.slice(16, 17), 16) & 3) | 8).toString(16)}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

function problem(code: Problem['code'], what: string, next: string): Problem {
  return { kind: 'problem', code, what, next, retrying: false };
}

export function problemFor(f: TurnFailure): Problem {
  switch (f.kind) {
    case 'budget_exceeded':
    case 'tool_cap':
      return problem('budget_exceeded', 'This task reached its limit before it finished.', 'Nothing was published. Ask again with a smaller change, or ask support to raise the limit.');
    case 'timeout':
      return problem('timeout', 'This step took too long and was stopped.', 'Nothing was published. Ask again to retry the step.');
    case 'already_ran':
    case 'runner_crashed':
    case 'sdk_error':
    case 'publish_failed':
      return problem('platform_error', 'The builder may have run part of this step but did not report back.', 'Check the app, then ask again to continue.');
    case 'model_busy':
      return problem('platform_error', 'The AI is busy right now.', 'Nothing was published. Try again in a few minutes.');
    case 'sandbox_unavailable':
    case 'runner_start_failed':
    case 'memory_lease_held':
      return problem('platform_error', 'The build environment is not available right now.', 'Nothing was published. Try again in a few minutes.');
    case 'gate_closed':
      return problem('internal', `A safety check failed before this step: ${f.message}`.slice(0, 500), 'Nothing was published. Ask again to rebuild and retest.');
    default:
      return problem(f.code, 'The builder could not finish this step.', 'Nothing was published. Ask again to retry.');
  }
}

type LimitKind = 'budget' | 'tool_calls' | 'time';

function limitProblem(kind: LimitKind): Problem {
  const what = kind === 'budget' ? 'its spending limit' : kind === 'tool_calls' ? 'its step limit' : 'its time limit';
  return { kind: 'problem', code: 'budget_exceeded', what: `This task reached ${what}. What has been built so far is saved.`, next: 'Reply continue to keep going, or cancel the task to stop here. Nothing new went live.', retrying: false, limit: 'budget' };
}

interface RunOutcome {
  result: RunResult | null;
  error: Extract<Frame, { t: 'error' }> | null;
  exitCode: number | null;
  watchdog: boolean;
  aborted: boolean;
  toolCalls: number;
}

export class RecordingPublisher implements Publisher {
  readonly published: PublishRequest[] = [];
  private readonly repo: BuilderRepository;
  constructor(repo: BuilderRepository) {
    this.repo = repo;
  }
  async publish(r: PublishRequest): Promise<void> {
    this.published.push(r);
    await this.repo.addPendingAction({ id: `publish_${r.appId}_${r.version}`, appId: r.appId, taskId: r.taskId, turnId: 'publish', kind: 'publish', detail: { version: r.version, versionHash: r.versionHash, bundleSha256: r.frozen.bundleSha256, path: r.frozen.path }, createdAt: Date.now() });
  }
}

export class SdkBuilderBackend implements BuilderBackend {
  readonly name = 'claude-agent-sdk';
  private readonly o: SdkBackendOptions;
  private readonly now: () => number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly wd: WatchdogConfig;
  private readonly busyCfg: BusyRetry;
  readonly publisher: Publisher;
  private readonly idleTimers = new Map<string, NodeJS.Timeout>();
  private readonly active = new Map<string, () => Promise<void>>();
  private readonly warm = new Map<string, BuilderSandbox>();
  private readonly runners = new Map<string, LiveRunner>();

  constructor(o: SdkBackendOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.sleep = o.sleep ?? ((ms) => new Promise((r) => setTimeout(r, ms)));
    this.wd = { ...DEFAULTS.watchdog, ...o.watchdog };
    this.busyCfg = { ...DEFAULTS.busy, ...o.busy };
    this.publisher = o.publisher ?? new RecordingPublisher(o.repo);
  }

  private caps(ctx: BuilderContext): RunCaps {
    return ctx.intent === 'app.edit' ? { ...DEFAULTS.caps.edit, ...this.o.caps?.edit } : { ...DEFAULTS.caps.build, ...this.o.caps?.build };
  }

  private limits(ctx: BuilderContext, s: Spend) {
    const k = 1 + s.grants;
    const c = this.caps(ctx);
    return { usd: (this.o.budgetUsd ?? DEFAULTS.budgetUsd) * k, tokens: (this.o.budgetTokens ?? DEFAULTS.budgetTokens) * k, toolCalls: c.toolCalls * k, wallMs: c.wallMs * k };
  }

  private exceeded(ctx: BuilderContext, s: Spend): LimitKind | null {
    const l = this.limits(ctx, s);
    if (s.usd >= l.usd || s.tokens >= l.tokens) return 'budget';
    if (s.toolCalls >= l.toolCalls) return 'tool_calls';
    if (s.activeMs >= l.wallMs) return 'time';
    return null;
  }

  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    switch (input.kind) {
      case 'cancel':
        return this.cancel(ctx);
      case 'pause':
        return this.pauseApp(ctx.appId);
      case 'new_request':
        await this.ensureApp(ctx);
        break;
      case 'answer':
        if (input.resumed) await this.resumeApp(ctx.appId);
        break;
      case 'continue':
        await this.resumeApp(ctx.appId);
        await this.o.repo.grantLimit(ctx.taskId);
        break;
      case 'approval':
        if (input.resumed) await this.resumeApp(ctx.appId);
        if (input.decision === 'approve') await this.o.memory.recordApproval(ctx.appId, `${ctx.turnId}.gate`, input.cardKind === 'plan_card' ? 'plan' : 'publish', { hash: input.hash, verified: input.verified, decision: input.decision });
        break;
    }
    await this.loop(input, ctx);
  }

  async ingest(raw: unknown): Promise<BackendEvent> {
    const ev = validateBackendEvent(raw);
    const id = ev.kind === 'runtime_alert' ? `alert_${ev.alertId}` : `install_${ev.installId}`;
    await this.o.repo.addPendingAction({ id, appId: ev.appId, taskId: '', turnId: '', kind: ev.kind, detail: { ...ev }, createdAt: this.now() });
    return ev;
  }

  async shutdown(): Promise<void> {
    for (const t of this.idleTimers.values()) clearTimeout(t);
    this.idleTimers.clear();
    await Promise.all([...this.active.values()].map((k) => k().catch(() => undefined)));
    await Promise.all([...this.runners.values()].map((r) => r.kill().catch(() => undefined)));
    this.runners.clear();
    this.warm.clear();
  }

  private async cool(appId: string, sandboxId?: string): Promise<void> {
    const w = this.warm.get(appId);
    this.warm.delete(appId);
    const id = sandboxId ?? w?.id;
    if (!id) return;
    const r = this.runners.get(id);
    this.runners.delete(id);
    await r?.kill().catch(() => undefined);
  }

  private async ensureApp(ctx: BuilderContext): Promise<void> {
    try {
      await this.o.memory.readAll(ctx.appId);
    } catch (e) {
      if (!(e instanceof MemoryError) || e.code !== 'not_found') throw e;
      await this.o.memory.createApp(ctx.appId, { storeId: ctx.merchant.storeId, mid: ctx.merchant.mid }, this.o.kit.version, { a2a: { taskId: ctx.taskId, contextId: ctx.appId } });
    }
  }

  private async resumeApp(appId: string): Promise<void> {
    const snap = await this.o.memory.readAll(appId);
    if (snap.state.phase === 'paused') await this.o.memory.resume(appId);
  }

  private async cancel(ctx: BuilderContext): Promise<void> {
    await this.active.get(ctx.taskId)?.().catch(() => undefined);
    const rec = await this.o.repo.getSandbox(ctx.appId);
    await this.cool(ctx.appId, rec?.sandboxId);
    if (rec && rec.state !== 'killed') {
      await this.o.sandboxes.kill(rec.sandboxId).catch(() => undefined);
      await this.o.repo.putSandbox({ ...rec, state: 'killed', lastUsedAt: this.now() });
    }
    this.clearIdle(ctx.appId);
  }

  async pauseApp(appId: string): Promise<void> {
    this.clearIdle(appId);
    const rec = await this.o.repo.getSandbox(appId);
    await this.cool(appId, rec?.sandboxId);
    if (rec?.state === 'running') {
      await this.o.sandboxes.pause(rec.sandboxId);
      await this.o.repo.putSandbox({ ...rec, state: 'paused', lastUsedAt: this.now() });
    }
    const snap = await this.o.memory.readAll(appId).catch(() => null);
    if (snap && snap.state.phase !== 'paused') await this.o.memory.pause(appId).catch(() => undefined);
  }

  private clearIdle(appId: string): void {
    const t = this.idleTimers.get(appId);
    if (t) clearTimeout(t);
    this.idleTimers.delete(appId);
  }

  private armIdle(appId: string): void {
    this.clearIdle(appId);
    const t = setTimeout(() => {
      this.idleTimers.delete(appId);
      void this.o.repo
        .getSandbox(appId)
        .then(async (rec) => {
          await this.cool(appId, rec?.sandboxId);
          if (rec?.state !== 'running') return;
          await this.o.sandboxes.pause(rec.sandboxId);
          await this.o.repo.putSandbox({ ...rec, state: 'paused', lastUsedAt: this.now() });
        })
        .catch(() => undefined);
    }, this.o.idlePauseMs ?? DEFAULTS.idlePauseMs);
    t.unref();
    this.idleTimers.set(appId, t);
  }

  private async limitReached(ctx: BuilderContext, kind: LimitKind): Promise<void> {
    const s = await this.o.repo.spend(ctx.taskId);
    if (s.grants >= (this.o.maxLimitGrants ?? DEFAULTS.maxLimitGrants)) return ctx.emit(problemFor(new TurnFailure(kind === 'time' ? 'timeout' : 'budget_exceeded')));
    await ctx.emit(limitProblem(kind));
  }

  private async loop(first: TurnEvent, ctx: BuilderContext): Promise<void> {
    const cap = this.o.maxChainedTurns ?? DEFAULTS.maxChainedTurns;
    let event: TurnEvent = first;
    for (let n = 0; n < cap; n++) {
      if (ctx.signal.aborted) return;
      const hit = this.exceeded(ctx, await this.o.repo.spend(ctx.taskId));
      if (hit) return this.limitReached(ctx, hit);
      const turnId = n === 0 ? ctx.turnId : `${ctx.turnId}.c${n}`;
      const res = await this.turnWithRetry(event, turnId, n, ctx);
      if (!res || ctx.signal.aborted) return;
      if (!Array.isArray(res) && 'hit' in res) return this.limitReached(ctx, res.hit);
      const list: Emission[] = Array.isArray(res) ? res : [{ message: res }];
      for (const e of list) await ctx.emit(e.message, e.meta);
      const out = list[list.length - 1]!.message;
      if (out.kind === 'done' && out.version !== null && out.version !== ctx.publishedVersion) {
        await this.o.memory.recordRelease(ctx.appId, out.version, out.summary.split('\n')[0]!.slice(0, 200), { turnId: `${turnId}.release` }).catch(() => undefined);
      }
      if (!(CONTINUE_KINDS.has(out.kind) || (out.kind === 'problem' && out.retrying))) return;
      event = { kind: 'continue' };
    }
    await ctx.emit(problem('internal', 'This task needed more steps than allowed.', 'Nothing more was published. Ask again to continue from here.'));
  }

  private async turnWithRetry(event: TurnEvent, turnId: string, chain: number, ctx: BuilderContext): Promise<TurnResult | { hit: LimitKind } | null> {
    let busy = 0;
    let retried = false;
    for (let attempt = 1; ; attempt++) {
      try {
        return await this.runTurn(event, turnId, attempt, chain, ctx);
      } catch (e) {
        const f = e instanceof TurnFailure ? e : new TurnFailure('sdk_error', e instanceof Error ? e.message : String(e));
        if (f.kind === 'canceled' || ctx.signal.aborted) return null;
        if (f.kind === 'budget_exceeded') return { hit: 'budget' };
        if (f.kind === 'tool_cap') return { hit: 'tool_calls' };
        if (f.kind === 'model_busy' && busy < this.busyCfg.retries) {
          busy++;
          await this.sleep(this.busyCfg.backoffMs);
          if (ctx.signal.aborted) return null;
          continue;
        }
        if (f.retryable && !retried) {
          retried = true;
          continue;
        }
        return problemFor(f);
      }
    }
  }

  private async ensureSandbox(appId: string): Promise<{ sbx: BuilderSandbox; how: 'warm' | 'resumed' | 'created'; kit: string }> {
    const rec = await this.o.repo.getSandbox(appId);
    const cached = this.warm.get(appId);
    let sbx: BuilderSandbox | null = null;
    let how: 'warm' | 'resumed' | 'created' = 'warm';
    if (cached && rec?.state === 'running' && rec.sandboxId === cached.id) sbx = cached;
    else if (cached) await this.cool(appId, cached.id);
    if (!sbx && rec && rec.state !== 'killed') {
      try {
        sbx = await this.o.sandboxes.connect(rec.sandboxId);
        how = 'resumed';
      } catch (e) {
        if (!(e instanceof SandboxGone)) throw e;
      }
    }
    if (!sbx) {
      sbx = await this.o.sandboxes.create(appId);
      how = 'created';
    }
    if (how === 'warm' && sbx.keepAlive) void sbx.keepAlive(this.o.sandboxTimeoutMs ?? 60 * 60_000).catch(() => undefined);
    let kitVersion = rec?.sandboxId === sbx.id ? (rec.kitVersion ?? null) : null;
    let kit = 'cached';
    if (kitVersion !== this.o.kit.id) {
      kit = (await installKit(sbx, this.o.kit)).how;
      kitVersion = this.o.kit.id;
    }
    this.warm.set(appId, sbx);
    await this.o.repo.putSandbox({ appId, sandboxId: sbx.id, state: 'running', lastUsedAt: this.now(), kitVersion });
    return { sbx, how, kit };
  }

  private async memoryFiles(appId: string, turnJson: string): Promise<SpecFile[]> {
    const docs = await Promise.all(DOC_FILES.map(async (f) => ({ path: `${MEMORY_DIR}/${MEMORY_FILES[f]}`, data: (await this.o.storage.get(memoryKey(appId, f)))?.body ?? '' })));
    return [...docs, { path: `${MEMORY_DIR}/turn.json`, data: turnJson }, { path: `${MEMORY_DIR}/message.json`, data: '' }, { path: `${MEMORY_DIR}/updates.json`, data: '' }];
  }

  private async runChecks(sbx: BuilderSandbox, mode: 'now' | 'target', dir = sbx.layout.workspace): Promise<CheckResult> {
    const L = sbx.layout;
    let slug = 'app';
    try {
      const m = JSON.parse((await sbx.readFile(`${dir}/manifest.json`)) ?? '{}') as { slug?: unknown };
      if (typeof m.slug === 'string' && /^[a-z][a-z0-9-]{1,30}$/.test(m.slug)) slug = m.slug;
    } catch {}
    const link = `${L.specDir}/checks/${slug}`;
    const mk = `const fs=require('fs');fs.mkdirSync(${JSON.stringify(`${L.specDir}/checks`)},{recursive:true});fs.rmSync(${JSON.stringify(link)},{force:true,recursive:true});fs.symlinkSync(${JSON.stringify(dir)},${JSON.stringify(link)},'dir')`;
    await sbx.exec([L.node, '-e', mk], { timeoutMs: 30_000 });
    const r = await sbx.exec([L.node, `${L.kitRoot}/checks/run.ts`, link, '--json', ...(mode === 'target' ? ['--target'] : [])], { timeoutMs: 120_000 });
    let report: unknown = null;
    try {
      report = JSON.parse(r.out);
    } catch {
      report = { output: r.out.slice(-4000), error: r.err.slice(-2000) };
    }
    return { ok: r.code === 0, exitCode: r.code, report };
  }

  private async verifyGates(state: AppState, event: TurnEvent, sbx: BuilderSandbox, trace: TraceRecorder): Promise<FrozenBuild | null> {
    const w = state.work;
    const publishing = state.phase === 'publishing' || (event.kind === 'approval' && event.cardKind === 'publish_card' && event.decision === 'approve');
    const planNeeded = PLAN_PHASES.has(state.phase) || (event.kind === 'approval' && event.decision === 'approve');
    if (planNeeded && !planGateOpen(w)) throw new TurnFailure('gate_closed', 'the approved plan does not match the current plan');
    if (event.kind === 'approval' && event.decision === 'approve') {
      const want = event.cardKind === 'plan_card' ? w.plan : w.release;
      if (want.hash !== event.hash || want.approvedHash !== event.hash) throw new TurnFailure('gate_closed', 'the approval does not match the card hash');
    }
    if (!publishing) return null;
    if (!publishGateOpen(w)) throw new TurnFailure('gate_closed', 'the release is not approved, or its test report did not pass');
    const version = w.release.version;
    const frozen = version ? await this.o.repo.getFrozen(state.appId, version) : null;
    if (!frozen || frozen.versionHash !== w.release.hash || frozen.planHash !== w.plan.hash) throw new TurnFailure('gate_closed', 'no frozen build matches the approved version');
    const tree = await hashTree(sbx, frozen.path).catch(() => null);
    if (!tree || tree.bundleSha256 !== frozen.bundleSha256 || tree.manifestSha256 !== frozen.manifestSha256) throw new TurnFailure('gate_closed', 'the frozen build changed after it was approved');
    if (versionHash({ planHash: frozen.planHash, version: frozen.version, manifestSha256: tree.manifestSha256, bundleSha256: tree.bundleSha256 }) !== w.release.approvedHash) throw new TurnFailure('gate_closed', 'the frozen build is not the approved version');
    if (this.o.verifyChecksOnPublish !== false) {
      const checks = await this.runChecks(sbx, 'now', frozen.path);
      if (!checks.ok) throw new TurnFailure('gate_closed', 'the kit checks fail on the frozen build');
    }
    trace.mark('gates_verified', version ?? '');
    return frozen;
  }

  private async freeze(sbx: BuilderSandbox, live: LiveTurn, state: AppState, taskId: string, trace: TraceRecorder): Promise<void> {
    const m = live.message;
    if (m?.kind !== 'publish_card') return;
    const planHash = state.work.plan.hash;
    if (!planHash || !planGateOpen(state.work)) throw new TurnFailure('gate_closed', 'a publish card needs an approved plan');
    const tree = await freezeWorkspace(sbx, m.version);
    const vh = versionHash({ planHash, version: m.version, manifestSha256: tree.manifestSha256, bundleSha256: tree.bundleSha256 });
    await this.o.repo.putFrozen({ appId: state.appId, version: m.version, versionHash: vh, planHash, bundleSha256: tree.bundleSha256, manifestSha256: tree.manifestSha256, files: tree.files, path: frozenDir(sbx, m.version), sandboxId: sbx.id, frozenAt: this.now(), goesLive: m.goesLive });
    live.message = { ...m, versionHash: vh };
    trace.mark('frozen', `${m.version} ${tree.files} files`);
    void taskId;
  }

  private async runTurn(event: TurnEvent, turnId: string, attempt: number, chain: number, ctx: BuilderContext): Promise<TurnResult> {
    const { appId, taskId } = ctx;
    const repo = this.o.repo;
    if (!(await repo.claimAttempt({ turnId, attempt, appId, taskId, at: this.now() }))) throw new TurnFailure('already_ran');
    if (attempt > 1) {
      const prior = await repo.attempts(turnId);
      if (prior.some((a) => a.attempt < attempt && a.outcome !== 'not_started' && a.outcome !== 'busy')) {
        await repo.finishAttempt(turnId, attempt, 'not_started', this.now());
        throw new TurnFailure('already_ran');
      }
    }
    const turnStart = this.now();
    let begun = false;
    let started = false;
    let trace: TraceRecorder | null = null;
    let unregister: (() => void) | null = null;
    let usage: Usage | null = null;
    let toolCalls = 0;
    const settleSpend = async () => {
      await repo.addSpend(taskId, { usd: usage?.costUsd ?? 0, tokens: usage ? usage.inputTokens + usage.outputTokens + usage.cacheWriteTokens : 0, toolCalls, activeMs: this.now() - turnStart });
    };
    try {
      let bundle;
      try {
        bundle = await this.o.memory.beginTurn(appId, turnId);
        begun = true;
      } catch (e) {
        if (e instanceof MemoryError && e.code === 'lease_held') throw new TurnFailure('memory_lease_held');
        throw e;
      }
      const phase = bundle.state.phase;
      trace = new TraceRecorder({ appId, taskId, turnId, attempt, event: event.kind, phase }, this.now);
      const turnInput = toTurnInput(event, { ...ctx, turnId });
      let sbx: BuilderSandbox;
      let files: SpecFile[];
      try {
        const [ready, mf] = await Promise.all([this.ensureSandbox(appId), this.memoryFiles(appId, `${JSON.stringify(turnInput, null, 2)}\n`)]);
        sbx = ready.sbx;
        files = mf;
        const readyMs = this.now() - turnStart;
        trace.mark('sandbox_ready', `${readyMs}ms ${ready.how} kit:${ready.kit}`);
        this.o.log?.('sandbox_ready', { appId, turnId, attempt, sandboxId: sbx.id, ms: readyMs, how: ready.how, kit: ready.kit });
      } catch (e) {
        if (e instanceof TurnFailure) throw e;
        await this.cool(appId);
        throw new TurnFailure('sandbox_unavailable', e instanceof Error ? e.message : String(e));
      }
      trace.mark('sandbox', sbx.id);
      this.clearIdle(appId);
      const frozen = await this.verifyGates(bundle.state, event, sbx, trace);
      if (frozen && event.kind === 'approval') {
        let outcome: PublishOutcome | void;
        try {
          const plan = await repo.getPlan(appId, frozen.planHash);
          outcome = await this.publisher.publish({ appId, taskId, version: frozen.version, versionHash: frozen.versionHash, frozen, sandbox: sbx, merchant: { storeId: ctx.merchant.storeId, mid: ctx.merchant.mid }, publishedVersion: ctx.publishedVersion, plan: plan ? { title: plan.title, scopes: plan.scopes } : null });
          trace.mark('published', frozen.version);
        } catch (e) {
          const msg = e instanceof Error ? `${e.name}${(e as { code?: unknown }).code ? ` ${String((e as { code?: unknown }).code)}` : ''}: ${e.message}` : String(e);
          trace.mark('publish_error', msg.slice(0, 300));
          throw new TurnFailure('publish_failed', msg);
        }
        if (outcome) {
          const emissions = publishEmissions(outcome, frozen, ctx.publishedVersion);
          const derived = { a2a: { taskId, contextId: appId }, phase: 'publishing', openQuestion: null, work: { attempts: { turns: bundle.state.work.attempts.turns + 1, fix: bundle.state.work.attempts.fix } } } as StatePatch;
          const result = await this.o.memory.endTurn(appId, turnId, { state: derived });
          begun = false;
          await settleSpend();
          await ctx.memory.write(STATE_FILE, `${JSON.stringify(result.state, null, 2)}\n`).catch(() => undefined);
          await repo.finishAttempt(turnId, attempt, 'ok', this.now());
          const t = trace.finish('ok', null, null, emissions[emissions.length - 1]!.message.kind);
          await repo.putTrace(t);
          this.o.onTrace?.(t);
          this.armIdle(appId);
          return emissions;
        }
      }

      const long = LONG_PHASES.has(phase) || event.kind === 'approval';
      const watchdogMs = long ? this.wd.longMs : this.wd.shortMs;
      const deadlineAt = this.now() + watchdogMs;
      const spend = await repo.spend(taskId);
      const lim = this.limits(ctx, spend);
      const remaining = Math.max(0.01, lim.usd - spend.usd);
      const sid = sessionIdFor(appId, taskId);
      const resume = await repo.hasSession(appId, sid);
      const ttlMs = watchdogMs + this.wd.graceMs + 60_000;
      const base = { app: appId, task: taskId, turn: turnId, attempt, ttlMs };
      const L = sbx.layout;
      const configDir = `${L.configRoot}/${turnId}/${attempt}`;
      const specPath = `${L.specDir}/${turnId}-${attempt}.json`;
      const pendingNotes = (await repo.pendingActions(appId)).slice(-5).map((p) => `pending ${p.kind} (${p.id})`);
      const fake = this.o.fakeScript?.({ appId, taskId, turnId, attempt, chain, event, phase });
      const fakePath = `${L.specDir}/${turnId}-${attempt}.fake.json`;
      const spec: TurnSpec = {
        protocol: RUNNER_PROTOCOL,
        appId,
        taskId,
        turnId,
        attempt,
        cwd: L.workspace,
        configDir,
        specPath,
        prompt: buildUserMessage(turnInput, bundle.prompt.markdown, pendingNotes, L.kitRoot),
        systemAppend: SYSTEM_APPEND,
        model: modelFor({ ...DEFAULT_MODELS, ...this.o.models }, phase, event),
        maxTurns: this.o.maxTurns ?? DEFAULTS.maxTurns,
        maxBudgetUsd: remaining,
        maxToolCalls: Math.max(1, lim.toolCalls - spend.toolCalls),
        deadlineAt,
        llm: { baseUrl: this.o.llmBaseUrl, token: this.o.tokens.mint({ ...base, aud: 'llm', scopes: ['messages'], budgetUsd: remaining }) },
        session: {
          url: `${this.o.callbackBaseUrl}/builder/session`,
          token: this.o.tokens.mint({ ...base, aud: 'session', scopes: ['load', 'append', 'close'], sid }),
          sessionId: sid,
          resume,
          projectKey: appId,
        },
        mcp: { url: `${this.o.callbackBaseUrl}/builder/mcp`, token: this.o.tokens.mint({ ...base, aud: 'mcp', scopes: [...MCP_TOOLS] }) },
        fence: {
          workspace: L.workspace,
          readRoots: [L.kitRoot, ...L.extraReadRoots],
          protectedWrites: [...['CLAUDE.md', '.claude', MEMORY_DIR].map((p) => `${L.workspace}/${p}`), L.kitRoot, ...L.kitStores],
          writableBuilderFiles: ['updates.json', 'message.json'].map((p) => `${L.workspace}/${MEMORY_DIR}/${p}`),
          secretPaths: [L.specDir, L.configRoot, L.frozenRoot, '/proc', '/sys', '/etc/shadow', '/home/user/.ssh', '/home/user/.aws', `${homedir()}/.ssh`, `${homedir()}/.aws`],
        },
        ...(fake ? { fake: { scriptPath: fakePath, script: fake } } : {}),
        kit: { root: L.kitRoot, version: this.o.kit.id },
        files,
      };
      trace.mark('model', spec.model);
      const live: LiveTurn = {
        appId,
        taskId,
        turnId,
        attempt,
        scopes: [...MCP_TOOLS],
        message: null,
        updates: {},
        provisioning: [],
        runChecks: (mode) => this.runChecks(sbx, mode),
        onProvision: async (p: ProvisioningRequest) => {
          const id = `prov_${randomUUID()}`;
          await repo.addPendingAction({ id, appId, taskId, turnId, kind: p.kind, detail: { reason: p.reason, ...p.detail }, createdAt: this.now() });
          return id;
        },
        onTool: (name) => trace!.tool(`mcp:${name}`),
      };
      unregister = this.o.registry.register(live);
      let outcome: RunOutcome;
      try {
        outcome = await this.execute(sbx, spec, trace, ctx, deadlineAt + this.wd.graceMs, () => {
          started = true;
        });
      } catch (e) {
        if (e instanceof TurnFailure) throw e;
        throw new TurnFailure(started ? 'runner_crashed' : 'runner_start_failed', e instanceof Error ? e.message : String(e));
      }
      const reported = outcome.result?.usage ?? outcome.error?.usage ?? null;
      usage = reported ? { ...reported, costUsd: await repo.turnCost(sid, reported.costUsd) } : null;
      toolCalls = outcome.toolCalls;
      if (outcome.aborted || ctx.signal.aborted) throw new TurnFailure('canceled');
      if (outcome.watchdog) throw new TurnFailure('timeout');
      if (!live.message) {
        const raw = (await sbx.readFile(`${L.workspace}/${MEMORY_DIR}/message.json`).catch(() => null))?.trim();
        if (raw) {
          try {
            acceptMessage(live, JSON.parse(raw));
          } catch (e) {
            if (!outcome.error) throw new TurnFailure('invalid_message', e instanceof Error ? e.message : String(e));
          }
        }
      }
      if (!live.message) {
        const code = outcome.error?.code;
        if (code === 'budget') throw new TurnFailure('budget_exceeded');
        if (code === 'tool_cap') throw new TurnFailure('tool_cap');
        if (code === 'model_busy') throw new TurnFailure('model_busy', outcome.error?.message);
        if (code === 'timeout') throw new TurnFailure('timeout');
        if (code === 'aborted') throw new TurnFailure('canceled');
        if (code === 'max_turns') throw new TurnFailure('max_turns');
        if (code === 'no_message') throw new TurnFailure('no_message');
        if (outcome.error) throw new TurnFailure('sdk_error', outcome.error.message);
        if (!outcome.result) throw new TurnFailure('runner_crashed', `runner exited ${outcome.exitCode}`);
        throw new TurnFailure('no_message');
      }
      if (Object.keys(live.updates).length === 0) {
        const raw = (await sbx.readFile(`${L.workspace}/${MEMORY_DIR}/updates.json`).catch(() => null))?.trim();
        if (raw) {
          try {
            live.updates = mergeUpdates({}, JSON.parse(raw));
          } catch {
            trace.mark('updates_file_invalid');
          }
        }
      }
      await this.freeze(sbx, live, bundle.state, taskId, trace);
      const message = live.message as BuilderOutput;
      if (message.kind === 'plan_card') await repo.putPlan({ appId, planHash: message.planHash, title: message.title, scopes: message.scopes });
      const derived = this.derivedPatch(message, event, bundle.state, ctx);
      const updates = this.combine(live.updates, derived);
      let result;
      try {
        result = await this.o.memory.endTurn(appId, turnId, updates);
      } catch (e) {
        if (e instanceof MemoryError && (e.code === 'invalid_input' || e.code === 'invalid_state' || e.code === 'too_large' || e.code === 'append_only_violation')) {
          trace.mark('memory_rejected', e.message);
          result = await this.o.memory.endTurn(appId, turnId, { state: derived });
        } else if (e instanceof MemoryError && (e.code === 'conflict' || e.code === 'lease_lost')) {
          begun = false;
          throw new TurnFailure('memory_conflict', e.message);
        } else throw e;
      }
      begun = false;
      await settleSpend();
      await ctx.memory.write(STATE_FILE, `${JSON.stringify(result.state, null, 2)}\n`).catch(() => undefined);
      await repo.finishAttempt(turnId, attempt, 'ok', this.now());
      const t = trace.finish('ok', null, usage, message.kind);
      await repo.putTrace(t);
      this.o.onTrace?.(t);
      this.armIdle(appId);
      return message;
    } catch (e) {
      const f = e instanceof TurnFailure ? e : new TurnFailure(started ? 'sdk_error' : 'runner_start_failed', e instanceof Error ? e.message : String(e));
      if (begun) await this.o.memory.abortTurn(appId, turnId).catch(() => undefined);
      await settleSpend().catch(() => undefined);
      const certain = f.kind === 'model_busy' ? 'busy' : f.certainty === 'did_not_run' && !started ? 'not_started' : f.certainty === 'indeterminate' ? 'indeterminate' : 'failed';
      await repo.finishAttempt(turnId, attempt, certain, this.now());
      if (trace) {
        const t = trace.finish(certain, f.kind, usage, null);
        await repo.putTrace(t);
        this.o.onTrace?.(t);
      }
      if (!started && (f.kind === 'runner_start_failed' || f.kind === 'sandbox_unavailable')) await this.cool(appId);
      if (f.kind !== 'canceled') this.armIdle(appId);
      throw f;
    } finally {
      unregister?.();
    }
  }

  private execute(sbx: BuilderSandbox, spec: TurnSpec, trace: TraceRecorder, ctx: BuilderContext, hardDeadline: number, onStart: () => void): Promise<RunOutcome> {
    return new Promise<RunOutcome>((resolve, reject) => {
      const out: RunOutcome = { result: null, error: null, exitCode: null, watchdog: false, aborted: false, toolCalls: 0 };
      let killer: (() => Promise<void>) | null = null;
      let firstDelta = true;
      const onLine = (line: string) => {
        let f: Frame;
        try {
          f = JSON.parse(line) as Frame;
        } catch {
          trace.mark('bad_frame');
          return;
        }
        switch (f.t) {
          case 'start':
            trace.mark('runner_start', `sdk ${f.sdkVersion}${f.fake ? ' fake' : ''}`);
            break;
          case 'delta':
            if (firstDelta) trace.mark('first_delta');
            firstDelta = false;
            break;
          case 'tool':
            out.toolCalls++;
            trace.tool(f.name);
            break;
          case 'fence':
            trace.deny(f.tool, f.cls);
            break;
          case 'step':
            ctx.progress?.({ at: new Date(Number.isFinite(f.at) ? f.at : this.now()).toISOString(), kind: f.kind, label: f.label });
            break;
          case 'session':
            trace.mark(`session_${f.phase}`, f.detail);
            break;
          case 'result':
            if (!out.result && !out.error) out.result = f.result;
            break;
          case 'error':
            if (!out.result && !out.error) out.error = f;
            trace.mark('runner_error', f.code);
            break;
        }
      };
      const stop = async (why: 'watchdog' | 'abort') => {
        if (why === 'watchdog') out.watchdog = true;
        else out.aborted = true;
        await killer?.();
      };
      const timer = setTimeout(() => void stop('watchdog'), Math.max(0, hardDeadline - this.now()));
      const onAbort = () => void stop('abort');
      ctx.signal.addEventListener('abort', onAbort, { once: true });
      const cleanup = () => {
        clearTimeout(timer);
        ctx.signal.removeEventListener('abort', onAbort);
        this.active.delete(ctx.taskId);
      };
      this.launch(sbx, spec, { PATH: '/usr/local/bin:/usr/bin:/bin', HOME: spec.cwd, LANG: 'C.UTF-8', ...(spec.fake ? { BUILDER_FAKE_SCRIPT: spec.fake.scriptPath, BUILDER_FAKE_PROJECT_KEY: spec.session.projectKey } : {}) }, onLine, trace)
        .then(
          (proc) => {
            onStart();
            killer = () => proc.kill();
            this.active.set(ctx.taskId, async () => stop('abort'));
            if (ctx.signal.aborted) void stop('abort');
            void proc.done.then(({ exitCode }) => {
              out.exitCode = exitCode;
              cleanup();
              resolve(out);
            });
          },
          (e: unknown) => {
            cleanup();
            reject(new TurnFailure('runner_start_failed', e instanceof Error ? e.message : String(e)));
          },
        );
    });
  }

  private async launch(sbx: BuilderSandbox, spec: TurnSpec, env: Record<string, string>, onLine: (line: string) => void, trace: TraceRecorder): Promise<RunnerProcess> {
    if (this.o.liveRunner !== false) {
      let lr = this.runners.get(sbx.id);
      let how = 'reused';
      try {
        if (lr && !lr.idle) {
          this.runners.delete(sbx.id);
          await lr.kill();
          lr = undefined;
        }
        if (!lr) {
          how = 'started';
          lr = await LiveRunner.start(sbx, { ...env, BUILDER_RUNNER_IDLE_MS: String(this.o.idlePauseMs ?? DEFAULTS.idlePauseMs) });
          this.runners.set(sbx.id, lr);
        }
        const proc = await lr.submit(spec, onLine);
        trace.mark('runner_live', `${how} ${lr.id} turn ${lr.turns + 1}`);
        return proc;
      } catch (e) {
        if (lr) this.runners.delete(sbx.id);
        trace.mark('runner_live_unavailable', e instanceof Error ? e.message : String(e));
      }
    }
    await sbx.writeFile(spec.specPath, JSON.stringify(spec));
    return sbx.startRunner(spec.specPath, { env, onLine });
  }

  private derivedPatch(m: BuilderOutput, event: TurnEvent, prior: AppState, ctx: BuilderContext): StatePatch {
    const at = new Date(this.now()).toISOString();
    const p: Record<string, unknown> = {
      a2a: { taskId: ctx.taskId, contextId: ctx.appId },
      work: { attempts: { turns: prior.work.attempts.turns + 1, fix: prior.work.attempts.fix } },
    };
    const work = p.work as Record<string, unknown>;
    if (event.kind === 'answer' && m.kind !== 'question') p.openQuestion = null;
    switch (m.kind) {
      case 'question':
        p.openQuestion = { id: m.questionId, text: m.text, options: m.options.map((o) => ({ id: o.id, label: o.label })), askedAt: at };
        if (prior.phase === 'intake') p.phase = 'discovery';
        break;
      case 'plan_card':
        work.plan = { cardId: m.cardId, hash: m.planHash };
        p.phase = 'plan_pending';
        p.openQuestion = null;
        break;
      case 'test_report':
        work.release = { testsPassed: m.passed };
        if (m.passed) p.phase = 'publish_pending';
        break;
      case 'publish_card':
        work.release = { cardId: m.cardId, version: m.version, hash: m.versionHash };
        p.phase = 'publish_pending';
        break;
    }
    return p as StatePatch;
  }

  private combine(agent: TurnUpdates, derived: StatePatch): TurnUpdates {
    const a = (agent.state ?? {}) as Record<string, unknown>;
    const d = derived as Record<string, unknown>;
    const aw = (a.work ?? {}) as Record<string, unknown>;
    const dw = (d.work ?? {}) as Record<string, unknown>;
    const work: Record<string, unknown> = { ...aw, ...dw };
    if (aw.plan || dw.plan) work.plan = { ...(aw.plan as object), ...(dw.plan as object) };
    if (aw.release || dw.release) work.release = { ...(aw.release as object), ...(dw.release as object) };
    if (aw.attempts && dw.attempts) work.attempts = { ...(dw.attempts as object), fix: (aw.attempts as { fix?: object }).fix ?? (dw.attempts as { fix: object }).fix };
    return { ...agent, state: { ...a, ...d, work } as StatePatch };
  }
}
