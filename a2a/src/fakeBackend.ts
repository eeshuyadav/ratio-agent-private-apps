import { createHash } from 'node:crypto';
import type { BuilderBackend, BuilderContext, BuilderInput } from './backend.ts';

interface FakeState {
  request: string;
  audience: string | null;
  revisions: string[];
  planRound: number;
  publishRound: number;
}

const sha = (v: unknown): string => createHash('sha256').update(JSON.stringify(v)).digest('hex');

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

  private async load(ctx: BuilderContext): Promise<FakeState> {
    const raw = await ctx.memory.read('.builder/STATE.json');
    return raw ? (JSON.parse(raw) as FakeState) : { request: '', audience: null, revisions: [], planRound: 0, publishRound: 0 };
  }

  private save(ctx: BuilderContext, s: FakeState): Promise<void> {
    return ctx.memory.write('.builder/STATE.json', JSON.stringify(s));
  }

  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    const s = await this.load(ctx);
    switch (input.kind) {
      case 'new_request':
        s.request = input.text;
        await this.save(ctx, s);
        await this.step(ctx);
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
        await this.step(ctx);
        return this.plan(ctx, s);
      case 'approval':
        if (input.cardKind === 'plan_card') return input.decision === 'approve' ? this.build(ctx, s) : this.revise(ctx);
        return input.decision === 'approve' ? this.publish(ctx, s) : this.keepPrivate(ctx);
      case 'cancel':
      case 'pause':
        return;
    }
  }

  private async plan(ctx: BuilderContext, s: FakeState): Promise<void> {
    s.planRound++;
    await this.save(ctx, s);
    const plan = {
      shopperSees: [`A banner for ${s.audience ?? 'every shopper'} on the home page`],
      merchantControls: ['Banner text', 'Start and end date'],
      storeData: { reads: ['Product titles', 'Collections'], changes: [] as string[] },
      wontDo: ['Change prices', 'Touch checkout', 'Email shoppers'],
    };
    await ctx.memory.write('PLAN.md', `# Plan ${s.planRound}\n\n${plan.shopperSees.join('\n')}\n`);
    await ctx.emit({ kind: 'progress', text: 'Drafting the plan' });
    await this.step(ctx);
    await ctx.emit({ kind: 'plan_card', cardId: `plan-${s.planRound}`, planHash: sha([s.request, s.revisions, plan]), ...plan });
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
    await ctx.memory.write('DECISIONS.md', `Plan ${s.planRound} approved\n`);
    await this.step(ctx);
    await ctx.emit({ kind: 'progress', text: 'Building the app' });
    await this.step(ctx);
    await ctx.emit({ kind: 'preview', url: `${this.previewBase}/${ctx.appId}/`, expiresAt: new Date(this.now() + 24 * 3_600_000).toISOString() });
    await this.step(ctx);
    await ctx.emit({ kind: 'progress', text: 'Testing on a sandbox store' });
    await this.step(ctx);
    await ctx.emit({
      kind: 'test_report',
      passed: true,
      items: [
        { name: 'Home page banner', type: 'screen', result: 'pass', screenshots: [`${this.previewBase}/${ctx.appId}/shots/home.png`] },
        { name: 'Admin settings save', type: 'flow', result: 'pass', screenshots: [] },
      ],
    });
    s.publishRound++;
    await this.save(ctx, s);
    const version = nextVersion(ctx.publishedVersion);
    await this.step(ctx);
    await ctx.emit({
      kind: 'publish_card',
      cardId: `publish-${s.publishRound}`,
      version,
      versionHash: sha([ctx.appId, version, s.planRound]),
      goesLive: ['Home page banner for your store only'],
      canAccess: ['Read products', 'Read collections'],
    });
  }

  private async publish(ctx: BuilderContext, s: FakeState): Promise<void> {
    const version = nextVersion(ctx.publishedVersion);
    await this.step(ctx);
    await ctx.emit({ kind: 'progress', text: 'Publishing privately to your store' });
    if (ctx.publishedVersion === null) {
      await this.step(ctx);
      await ctx.emit({ kind: 'install_ready', version });
    }
    await this.step(ctx);
    await ctx.emit({ kind: 'done', summary: `Your banner for ${s.audience ?? 'every shopper'} is live on your store.`, changes: ['Added a home page banner'], version });
  }

  private async keepPrivate(ctx: BuilderContext): Promise<void> {
    await this.step(ctx);
    await ctx.emit({ kind: 'done', summary: 'Nothing went live. The tested version stays private.', changes: [], version: ctx.publishedVersion });
  }
}
