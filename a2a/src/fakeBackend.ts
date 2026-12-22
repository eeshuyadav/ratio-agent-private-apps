import { type AppState, canonicalJson, type StepKind, initialWork, type Phase, planHash, sha256Hex, STATE_SCHEMA_VERSION, versionHash, type Work } from '../../contract/src/index.ts';
import type { BuilderBackend, BuilderContext, BuilderInput } from './backend.ts';

interface FakeState {
  request: string;
  audience: string | null;
  revisions: string[];
  planRound: number;
  publishRound: number;
  phase: Phase;
  work: Work;
  createdAt: string | null;
}

const STATE_FILE = '.builder/STATE.json';

function nextVersion(published: string | null): string {
  if (!published) return '1.0.0';
  const [maj, min] = published.split('.').map(Number);
  return `${maj}.${(min || 0) + 1}.0`;
}

export interface FakeBackendOptions {
  readonly stepMs?: number;
  readonly previewBase?: string;
  readonly now?: () => number;
}

export class ScriptedFakeBackend implements BuilderBackend {
  readonly name = 'scripted-fake';
  private readonly stepMs: number;
  private readonly previewBase: string;
  private readonly now: () => number;

  constructor(opts: FakeBackendOptions = {}) {
    this.stepMs = opts.stepMs ?? 0;
    this.previewBase = opts.previewBase ?? 'https://preview.example.test';
    this.now = opts.now ?? Date.now;
  }

  private async step(ctx: BuilderContext): Promise<void> {
    await new Promise((r) => setTimeout(r, this.stepMs));
    if (ctx.signal.aborted) throw new Error('canceled');
  }

  private async walk(ctx: BuilderContext, steps: readonly (readonly [StepKind, string])[]): Promise<void> {
    for (const [kind, label] of steps) {
      ctx.progress?.({ at: new Date(this.now()).toISOString(), kind, label });
      await new Promise((r) => setTimeout(r, Math.round(this.stepMs / 2)));
      if (ctx.signal.aborted) throw new Error('canceled');
    }
  }

  private readonly scratch = new Map<string, FakeState>();

  private load(ctx: BuilderContext): FakeState {
    const s = this.scratch.get(ctx.appId) ?? { request: '', audience: null, revisions: [], planRound: 0, publishRound: 0, phase: 'intake', work: initialWork(ctx.intent === 'app.edit' ? 'change' : 'new'), createdAt: null };
    this.scratch.set(ctx.appId, s);
    return s;
  }

  private save(ctx: BuilderContext, s: FakeState): Promise<void> {
    const at = new Date(this.now()).toISOString();
    s.createdAt ??= at;
    s.work.attempts.turns++;
    const state: AppState = {
      schemaVersion: STATE_SCHEMA_VERSION,
      appId: ctx.appId,
      phase: s.phase,
      pausedFrom: null,
      merchant: { storeId: ctx.merchant.storeId, mid: ctx.merchant.mid },
      liveVersion: null,
      draftVersion: null,
      openQuestion: null,
      kitVersion: 'fake-0.0.0',
      a2a: { taskId: ctx.taskId, contextId: ctx.appId },
      work: s.work,
      createdAt: s.createdAt,
      updatedAt: at,
      lastTurnAt: at,
      lastTurnId: ctx.turnId,
    };
    return ctx.memory.write(STATE_FILE, `${JSON.stringify(state, null, 2)}\n`);
  }

  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    const s = this.load(ctx);
    switch (input.kind) {
      case 'new_request':
        s.request = input.text;
        s.phase = 'discovery';
        await this.save(ctx, s);
        await this.walk(ctx, [['think', 'Thinking'], ['skill', 'Using skill: intake'], ['read', 'Reading project notes']]);
        await ctx.emit({ kind: 'progress', text: 'Reading your request' });
        await this.step(ctx);
        await ctx.emit({
          kind: 'question',
          questionId: 'q-audience',
          text: 'Who should see this on your store?',
          options: [
            { id: 'all', label: 'Every shopper' },
            { id: 'new', label: 'First-time shoppers' },
            { id: 'returning', label: 'Returning shoppers' },
          ],
          allowFreeText: true,
          why: 'The app shows different content per shopper group, so we need to know who it is for.',
        });
        return;
      case 'answer':
        if (input.questionId === 'q-audience') s.audience = input.optionIds[0] ?? input.text;
        else s.revisions.push(input.text ?? input.optionIds.join(','));
        await this.save(ctx, s);
        await this.walk(ctx, [['think', 'Thinking'], ['skill', 'Using skill: discovery']]);
        return this.plan(ctx, s);
      case 'approval':
        if (!input.verified) throw new Error('approval was not verified');
        if (input.cardKind === 'plan_card') {
          if (input.decision !== 'approve') return this.revise(ctx);
          if (input.hash !== s.work.plan.hash) throw new Error('approval is not for the current plan');
          s.work.plan.approvedHash = input.hash;
          s.phase = 'building';
          await this.save(ctx, s);
          return this.build(ctx, s);
        }
        if (input.decision !== 'approve') return this.keepPrivate(ctx);
        if (input.hash !== s.work.release.hash || s.work.plan.approvedHash !== s.work.plan.hash) throw new Error('approval is not for the current release');
        s.work.release.approvedHash = input.hash;
        s.phase = 'publishing';
        await this.save(ctx, s);
        return this.publish(ctx, s);
      case 'cancel':
      case 'pause':
        return;
    }
  }

  private async plan(ctx: BuilderContext, s: FakeState): Promise<void> {
    s.planRound++;
    await this.save(ctx, s);
    const plan = {
      title: `Home page banner for ${s.audience ?? 'every shopper'}`,
      shopperSees: [`A banner for ${s.audience ?? 'every shopper'} on the home page`],
      merchantControls: ['Banner text', 'Start and end date'],
      storeData: { reads: ['Product titles', 'Collections'], changes: [] as string[] },
      wontDo: ['Change prices', 'Touch checkout', 'Email shoppers'],
      acceptance: [
        { id: 'AC1', text: 'The banner shows on the home page for the chosen shoppers' },
        { id: 'AC2', text: 'Saving new banner text in the admin changes the banner' },
      ],
      scopes: ['read_products', 'read_collections'] as const,
    };
    await ctx.memory.write('.builder/PLAN.md', `# Plan ${s.planRound}\n\n${plan.shopperSees.join('\n')}\n`);
    await ctx.emit({ kind: 'progress', text: 'Drafting the plan' });
    await this.walk(ctx, [['skill', 'Using skill: plan-writer'], ['read', 'Searching the code'], ['memory', 'Saving memory']]);
    const cardId = `plan-${s.planRound}`;
    const hash = planHash(plan);
    s.work.plan = { cardId, hash, approvedHash: null };
    s.phase = 'plan_pending';
    await this.save(ctx, s);
    await ctx.emit({ kind: 'plan_card', cardId, planHash: hash, ...plan });
  }

  private async revise(ctx: BuilderContext): Promise<void> {
    await this.step(ctx);
    await ctx.emit({
      kind: 'question',
      questionId: `q-revise-${Date.now().toString(36)}`,
      text: 'What should change in the plan?',
      options: [
        { id: 'simpler', label: 'Make it simpler' },
        { id: 'different', label: 'Something else' },
      ],
      allowFreeText: true,
      why: 'You did not approve the plan, so we need to know what to change before building.',
    });
  }

  private async build(ctx: BuilderContext, s: FakeState): Promise<void> {
    await ctx.memory.write('.builder/DECISIONS.md', `Plan ${s.planRound} approved\n`);
    await this.walk(ctx, [['skill', 'Using skill: builder'], ['read', 'Reading the plan']]);
    await ctx.emit({ kind: 'progress', text: 'Building the app' });
    await this.walk(ctx, [['edit', 'Editing src/handlers/settings.ts'], ['edit', 'Editing src/blocks/banner.tsx'], ['run', 'Running checks'], ['memory', 'Saving memory']]);
    await ctx.emit({ kind: 'preview', url: `${this.previewBase}/${ctx.appId}/`, expiresAt: new Date(this.now() + 24 * 3_600_000).toISOString() });
    await this.step(ctx);
    await ctx.emit({ kind: 'progress', text: 'Testing on a sandbox store' });
    await this.walk(ctx, [['skill', 'Using skill: tester'], ['run', 'Running tests'], ['think', 'Thinking']]);
    await ctx.emit({
      kind: 'test_report',
      passed: true,
      items: [
        { name: 'Home page banner', type: 'screen', result: 'pass', screenshots: [`${this.previewBase}/${ctx.appId}/shots/home.png`] },
        { name: 'Admin settings save', type: 'flow', result: 'pass', screenshots: [] },
      ],
    });
    s.publishRound++;
    const version = nextVersion(ctx.publishedVersion);
    const cardId = `publish-${s.publishRound}`;
    const hash = versionHash({ planHash: s.work.plan.hash as string, version, manifestSha256: sha256Hex(canonicalJson({ appId: ctx.appId, version })), bundleSha256: sha256Hex(canonicalJson([s.request, s.audience, s.revisions])) });
    s.work.release = { cardId, version, hash, approvedHash: null, testsPassed: true };
    s.phase = 'publish_pending';
    await this.save(ctx, s);
    await this.step(ctx);
    await ctx.emit({
      kind: 'publish_card',
      cardId,
      version,
      versionHash: hash,
      goesLive: ['Home page banner for your store only'],
      canAccess: ['Read products', 'Read collections'],
    });
  }

  private async publish(ctx: BuilderContext, s: FakeState): Promise<void> {
    const version = nextVersion(ctx.publishedVersion);
    await this.step(ctx);
    await this.walk(ctx, [['skill', 'Using skill: publisher'], ['run', 'Building the app'], ['tool', 'Asking the backend to provision']]);
    await ctx.emit({ kind: 'progress', text: 'Publishing privately to your store' });
    if (ctx.publishedVersion === null) {
      await this.step(ctx);
      await ctx.emit({ kind: 'install_ready', version });
    }
    await this.step(ctx);
    s.phase = 'live';
    await this.save(ctx, s);
    await ctx.emit({ kind: 'done', summary: `Your banner for ${s.audience ?? 'every shopper'} is live on your store.`, changes: ['Added a home page banner'], version });
  }

  private async keepPrivate(ctx: BuilderContext): Promise<void> {
    await this.step(ctx);
    await ctx.emit({ kind: 'done', summary: 'Nothing went live. The tested version stays private.', changes: [], version: ctx.publishedVersion });
  }
}
