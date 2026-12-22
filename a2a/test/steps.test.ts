import assert from 'node:assert/strict';
import { test } from 'node:test';
import { type StepKind, validateStepEvent } from '../../contract/src/index.ts';
import type { BuilderBackend, BuilderContext, BuilderInput } from '../src/backend.ts';
import { data, message, rpc, sse, type SseFrame, start } from './helpers.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const at = () => new Date().toISOString();
const stepOf = (f: SseFrame) => f.body.result?.statusUpdate?.metadata?.builder?.step;

const question = { kind: 'question', questionId: 'q1', text: 'Who is it for?', options: [{ id: 'a', label: 'Everyone' }, { id: 'b', label: 'New shoppers' }], allowFreeText: false, why: 'We need to know.' } as const;

class StepBackend implements BuilderBackend {
  readonly name = 'steps';
  private readonly script: (ctx: BuilderContext) => Promise<void>;
  constructor(script: (ctx: BuilderContext) => Promise<void>) {
    this.script = script;
  }
  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    if (input.kind !== 'new_request') return;
    await this.script(ctx);
  }
}

const say = (ctx: BuilderContext, kind: StepKind, label: string) => ctx.progress?.({ at: at(), kind, label });

test('steps stream live over SSE as id-less status updates and are never messages, artifacts or stored events', async () => {
  const h = await start({
    server: { stepIntervalMs: 20 },
    backend: new StepBackend(async (ctx) => {
      await sleep(80);
      for (const [k, l] of [['think', 'Thinking'], ['read', 'Reading the plan'], ['edit', 'Editing src/handlers/settings.ts'], ['run', 'Running checks']] as const) {
        say(ctx, k, l);
        await sleep(40);
      }
      await ctx.emit(question);
      say(ctx, 'think', 'After the message');
      await sleep(40);
    }),
  });
  try {
    const r = await sse(h.url, await h.jwt(), 'SendStreamingMessage', message(data({ kind: 'new_request', text: 'A banner' })));
    const steps = r.frames.filter((f) => f.id === null);
    assert.deepEqual(steps.map((f) => stepOf(f).label), ['Thinking', 'Reading the plan', 'Editing src/handlers/settings.ts', 'Running checks']);
    for (const f of steps) {
      const s = stepOf(f);
      assert.deepEqual(validateStepEvent(s), s);
      assert.equal(f.body.result.statusUpdate.status.state, 'TASK_STATE_WORKING');
      assert.equal(f.body.id, 'stream-1');
    }
    const seqs = steps.map((f) => stepOf(f).seq);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    assert.equal(r.frames.filter((f) => f.body.result?.artifactUpdate).length, 1, 'one builder message for the turn');
    const taskId = r.frames[0].body.result.task.id;
    const stored = await h.srv.engine.repo.events(taskId, 0);
    assert.ok(stored.every((e) => !JSON.stringify(e.event).includes('"step"')), 'steps are not stored');
    const task = (await rpc(h.url, await h.jwt(), 'GetTask', { id: taskId })).body.result;
    assert.deepEqual(task.artifacts.map((a: any) => a.artifactId).sort(), ['question-q1']);
    assert.equal(task.history.filter((m: any) => m.role === 'ROLE_AGENT').length, 1);
    assert.ok(!JSON.stringify(task).includes('Running checks'));
  } finally {
    await h.close();
  }
});

test('steps are throttled to the interval and repeats coalesce, keeping the latest label', async () => {
  const h = await start({
    server: { stepIntervalMs: 150 },
    backend: new StepBackend(async (ctx) => {
      await sleep(80);
      for (const l of ['Thinking', 'Thinking', 'Thinking', 'Reading the plan', 'Searching the code', 'Editing src/a.ts']) say(ctx, 'tool', l);
      await sleep(250);
      say(ctx, 'tool', 'Editing src/a.ts');
      say(ctx, 'tool', 'Editing src/a.ts');
      await sleep(250);
      for (let i = 0; i < 30; i++) say(ctx, 'run', i % 2 ? 'Running checks' : 'Running tests');
      await sleep(250);
      await ctx.emit(question);
    }),
  });
  try {
    const r = await sse(h.url, await h.jwt(), 'SendStreamingMessage', message(data({ kind: 'new_request', text: 'A banner' })));
    const labels = r.frames.filter((f) => f.id === null).map((f) => stepOf(f).label);
    assert.deepEqual(labels, ['Thinking', 'Editing src/a.ts', 'Running tests', 'Running checks']);
  } finally {
    await h.close();
  }
});

test('steps are live-only: a resume with Last-Event-ID replays durable events and then gets new steps', async () => {
  let release: () => void = () => undefined;
  const gate = new Promise<void>((r) => (release = r));
  const h = await start({
    server: { stepIntervalMs: 10 },
    backend: new StepBackend(async (ctx) => {
      await sleep(50);
      say(ctx, 'think', 'Thinking');
      await ctx.emit({ kind: 'progress', text: 'Started' });
      await gate;
      say(ctx, 'edit', 'Editing src/late.ts');
      await sleep(30);
      await ctx.emit(question);
    }),
  });
  try {
    const first = await sse(h.url, await h.jwt(), 'SendStreamingMessage', message(data({ kind: 'new_request', text: 'A banner' })), { until: (res) => res?.artifactUpdate?.artifact.name === 'progress' });
    const taskId = first.frames[0].body.result.task.id;
    const cursor = Number(first.frames.filter((f) => f.id !== null).at(-1)!.id) - 1;
    setTimeout(release, 100);
    const resumed = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id: taskId }, { headers: { 'last-event-id': String(cursor) } });
    const ids = resumed.frames.map((f) => f.id);
    assert.equal(ids[0], String(cursor));
    assert.ok(!resumed.frames.some((f) => stepOf(f)?.label === 'Thinking'), 'missed steps are not replayed');
    const late = resumed.frames.filter((f) => f.id === null).map((f) => stepOf(f).label);
    assert.deepEqual(late, ['Editing src/late.ts']);
    assert.equal(resumed.frames.at(-1)!.body.result.statusUpdate.status.state, 'TASK_STATE_INPUT_REQUIRED');
  } finally {
    await h.close();
  }
});

test('a step with a secret-looking label or an unknown kind is dropped', async () => {
  const h = await start({
    server: { stepIntervalMs: 0 },
    backend: new StepBackend(async (ctx) => {
      await sleep(60);
      say(ctx, 'run', 'Running sk-ant-api03-abcdefghijklmnopqrstuv');
      await sleep(10);
      ctx.progress?.({ at: at(), kind: 'deploy' as StepKind, label: 'Deploying' });
      await sleep(10);
      say(ctx, 'run', 'Running checks');
      await sleep(30);
      await ctx.emit(question);
    }),
  });
  try {
    const r = await sse(h.url, await h.jwt(), 'SendStreamingMessage', message(data({ kind: 'new_request', text: 'A banner' })));
    assert.deepEqual(r.frames.filter((f) => f.id === null).map((f) => stepOf(f).label), ['Running checks']);
    assert.ok(!r.frames.some((f) => JSON.stringify(f.body).includes('sk-ant')));
  } finally {
    await h.close();
  }
});
