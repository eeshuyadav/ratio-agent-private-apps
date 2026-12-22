import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import type { FakeTurnContext } from '../src/backend.ts';
import type { FakeScript, FakeStep } from '../src/runner/protocol.ts';
import type { BuilderSandbox, LocalProcessSandboxProvider, RunnerProcess, SandboxProvider } from '../src/sandbox.ts';
import type { TurnTrace } from '../src/trace.ts';
import { append, emit, mem, QUESTION, world } from './harness.ts';

interface Call {
  readonly method: string;
  readonly arg: unknown;
}

function recording(local: LocalProcessSandboxProvider, o: { failServe?: boolean } = {}) {
  const calls: Call[] = [];
  const serves: RunnerProcess[] = [];
  const wrapSbx = (sbx: BuilderSandbox): BuilderSandbox =>
    new Proxy(sbx, {
      get(t, k, r) {
        const v = Reflect.get(t, k, r);
        if (typeof v !== 'function') return v;
        return async (...args: unknown[]) => {
          calls.push({ method: String(k), arg: args[0] });
          if (k === 'startRunner' && (args[1] as { serve?: boolean }).serve) {
            if (o.failServe) throw new Error('serve refused');
            const p = (await (v as (...a: unknown[]) => Promise<RunnerProcess>).apply(t, args)) as RunnerProcess;
            serves.push(p);
            return p;
          }
          return (v as (...a: unknown[]) => unknown).apply(t, args);
        };
      },
    });
  const provider: SandboxProvider = {
    name: local.name,
    create: async (appId) => {
      calls.push({ method: 'create', arg: appId });
      return wrapSbx(await local.create(appId));
    },
    connect: async (id) => {
      calls.push({ method: 'connect', arg: id });
      return wrapSbx(await local.connect(id));
    },
    pause: (id) => local.pause(id),
    kill: (id) => local.kill(id),
  };
  return { provider, calls, serves };
}

const ask = (c: FakeTurnContext, last: FakeStep): FakeScript => ({ steps: [{ op: 'text', text: `turn ${c.turnId}` }, last] });
const questionFor = (c: FakeTurnContext) => ({ ...QUESTION, questionId: `q-${c.turnId.replace(/[^a-z0-9-]/gi, '')}` });
const loop = (c: FakeTurnContext): FakeScript => ({ steps: [append(c.turnId), { op: 'text', text: `turn ${c.turnId}` }, mem({ state: { phase: 'discovery' } }), emit(questionFor(c))] });

const NEW = { kind: 'new_request', text: 'Show returning shoppers a banner', storeFacts: {} };
const detail = (t: TurnTrace, kind: string) => t.events.find((e) => e.kind === kind)?.detail ?? '';
const has = (t: TurnTrace, kind: string) => t.events.some((e) => e.kind === kind);

async function turns(w: Awaited<ReturnType<typeof world>>, n: number, taskId?: string): Promise<string> {
  let id = taskId ?? '';
  for (let i = 0; i < n; i++) {
    id = id ? await w.send({ kind: 'answer', questionId: (w.outputs.at(-1) as { questionId: string }).questionId, optionIds: ['returning'] }, id) : await w.send(NEW);
    assert.equal(w.outputs.at(-1)?.kind, 'question', JSON.stringify(w.outputs.at(-1)));
  }
  return id;
}

test('a template with the current kit skips the upload, and later turns do not even check it', async () => {
  let rec!: ReturnType<typeof recording>;
  const w = await world({ script: loop, bakedKit: true, sandboxes: (l) => (rec = recording(l)).provider });
  try {
    await turns(w, 3);
    assert.deepEqual(w.traces.map((t) => detail(t, 'sandbox_ready').split(' ').slice(1)), [['created', 'kit:baked'], ['warm', 'kit:cached'], ['warm', 'kit:cached']]);
    assert.equal(rec.calls.filter((c) => c.method === 'writeFile' && String(c.arg).endsWith('.tgz')).length, 0);
    assert.equal(rec.calls.filter((c) => c.method === 'exec').length, 1);
    const ws = (await w.repo.getSandbox(w.traces[0]!.appId))!;
    assert.equal(ws.kitVersion, w.backend['o'].kit.id);
    const claude = readFileSync(`${w.dir}/sandboxes/${ws.sandboxId}/app/CLAUDE.md`);
    assert.ok(claude.equals(readFileSync(new URL('../../builder-kit/AGENTS.md', import.meta.url))));
  } finally {
    await w.close();
  }
});

test('a template with an older kit gets the kit uploaded as one archive exactly once, even across a backend restart', async () => {
  let rec!: ReturnType<typeof recording>;
  const w = await world({ script: loop, sandboxes: (l) => (rec = recording(l)).provider });
  try {
    const taskId = await turns(w, 2);
    await w.restartBackend();
    await turns(w, 1, taskId);
    assert.deepEqual(w.traces.map((t) => detail(t, 'sandbox_ready').split(' ').slice(1)), [['created', 'kit:uploaded'], ['warm', 'kit:cached'], ['resumed', 'kit:cached']]);
    assert.equal(rec.calls.filter((c) => c.method === 'writeFile' && String(c.arg).endsWith('.tgz')).length, 1);
    assert.equal(rec.calls.filter((c) => c.method === 'create').length, 1);
    const appId = w.traces[0]!.appId;
    const sbx = (await w.repo.getSandbox(appId))!;
    await w.repo.putSandbox({ ...sbx, kitVersion: 'older' });
    await w.restartBackend();
    await turns(w, 1, taskId);
    assert.equal(detail(w.traces.at(-1)!, 'sandbox_ready').split(' ')[2], 'kit:present');
    assert.equal(rec.calls.filter((c) => c.method === 'writeFile' && String(c.arg).endsWith('.tgz')).length, 1);
  } finally {
    await w.close();
  }
});

test('the warm sandbox is reused across turns without reconnecting; each turn writes memory and spec in one call', async () => {
  let rec!: ReturnType<typeof recording>;
  const logs: { event: string; ms: unknown }[] = [];
  const w = await world({ script: loop, bakedKit: true, sandboxes: (l) => (rec = recording(l)).provider, backend: { log: (event, d) => logs.push({ event, ms: d.ms }) } });
  try {
    await turns(w, 3);
    assert.equal(rec.calls.filter((c) => c.method === 'create').length, 1);
    assert.equal(rec.calls.filter((c) => c.method === 'connect').length, 0);
    const ids = new Set(w.traces.map((t) => detail(t, 'sandbox')));
    assert.equal(ids.size, 1);
    const perTurn = rec.calls.slice(rec.calls.findIndex((c) => c.method === 'startRunner') + 1);
    assert.deepEqual(perTurn.map((c) => c.method), ['writeFile', 'writeFile', 'writeFile']);
    assert.ok(perTurn.every((c) => String(c.arg).includes('/turns/live/')));
    assert.deepEqual(logs.map((l) => l.event), ['sandbox_ready', 'sandbox_ready', 'sandbox_ready']);
    assert.ok(logs.every((l) => typeof l.ms === 'number'));
    const appId = w.traces[0]!.appId;
    const rec2 = (await w.repo.getSandbox(appId))!;
    assert.equal(rec2.state, 'running');
    const sbxDir = `${w.dir}/sandboxes/${rec2.sandboxId}/app/.builder`;
    assert.equal(JSON.parse(readFileSync(`${sbxDir}/turn.json`, 'utf8')).event.kind, 'answer');
    assert.equal(readFileSync(`${sbxDir}/message.json`, 'utf8'), '');
  } finally {
    await w.close();
  }
});

test('one long-lived runner serves three turns without reloading the session, then a killed runner falls back to a fresh one that resumes', async () => {
  let rec!: ReturnType<typeof recording>;
  const w = await world({ script: loop, bakedKit: true, sandboxes: (l) => (rec = recording(l)).provider });
  try {
    const counts: number[] = [];
    let taskId = '';
    for (let i = 0; i < 3; i++) {
      const before = w.steps.length;
      taskId = await turns(w, 1, taskId || undefined);
      counts.push(w.steps.length - before);
    }
    assert.ok(counts.every((n) => n > 0), `live steps per turn: ${counts}`);
    assert.equal(rec.serves.length, 1);
    const live = w.traces.map((t) => detail(t, 'runner_live').split(' '));
    assert.deepEqual(live.map((l) => l[0]), ['started', 'reused', 'reused']);
    assert.equal(new Set(live.map((l) => l[1])).size, 1);
    assert.deepEqual(w.traces.map((t) => has(t, 'session_load_ok')), [false, false, false]);
    assert.ok(w.traces.every((t) => has(t, 'session_append_ok')));
    await rec.serves[0]!.kill();
    await turns(w, 1, taskId);
    assert.equal(rec.serves.length, 2);
    const last = w.traces.at(-1)!;
    assert.equal(detail(last, 'runner_live').split(' ')[0], 'started');
    assert.ok(has(last, 'session_load_ok'), JSON.stringify(last.events));
    assert.equal(last.outcome, 'ok');
  } finally {
    await w.close();
  }
});

test('a crash inside the long-lived runner fails only that turn; the next turn gets a new runner', async () => {
  let crash = false;
  const script = (c: FakeTurnContext): FakeScript => (crash ? { steps: [{ op: 'crash', exitCode: 9 }] } : loop(c));
  let rec!: ReturnType<typeof recording>;
  const w = await world({ script, bakedKit: true, sandboxes: (l) => (rec = recording(l)).provider });
  try {
    const taskId = await turns(w, 1);
    crash = true;
    await w.send({ kind: 'answer', questionId: (w.outputs.at(-1) as { questionId: string }).questionId, optionIds: ['returning'] }, taskId);
    assert.equal(w.outputs.at(-1)?.kind, 'problem');
    crash = false;
    const t = (await w.engine.repo.getTask(taskId))!;
    assert.ok(t);
    await w.send(NEW);
    assert.equal(w.outputs.at(-1)?.kind, 'question');
    assert.ok(rec.serves.length >= 2);
  } finally {
    await w.close();
  }
});

test('when the long-lived runner cannot start, the turn runs in a per-turn runner process', async () => {
  let rec!: ReturnType<typeof recording>;
  const w = await world({ script: loop, bakedKit: true, sandboxes: (l) => (rec = recording(l, { failServe: true })).provider });
  try {
    await turns(w, 2);
    assert.ok(w.traces.every((t) => has(t, 'runner_live_unavailable') && has(t, 'runner_start')));
    assert.equal(rec.calls.filter((c) => c.method === 'startRunner').length, 4);
    assert.deepEqual(w.sandboxes.events.filter((e) => e.startsWith('runner:')).length, 2);
  } finally {
    await w.close();
  }
});

test('with BUILDER_LIVE_RUNNER off every turn uses a per-turn runner process', async () => {
  const w = await world({ script: loop, bakedKit: true, backend: { liveRunner: false } });
  try {
    await turns(w, 3);
    assert.equal(w.sandboxes.events.filter((e) => e.startsWith('runner:')).length, 3);
    assert.equal(w.sandboxes.events.filter((e) => e.startsWith('serve:')).length, 0);
    assert.ok(w.traces.every((t) => !has(t, 'runner_live')));
  } finally {
    await w.close();
  }
});

test('a turn can end in one emit_message call that also carries memory', async () => {
  const script = (c: FakeTurnContext): FakeScript =>
    ask(c, { op: 'tool', name: 'emit_message', input: { message: questionFor(c), memory: { state: { phase: 'discovery' }, conversationSummary: `after ${c.turnId}` } } });
  const w = await world({ script, bakedKit: true });
  try {
    await turns(w, 2);
    const appId = w.traces[0]!.appId;
    const snap = await w.memory.readAll(appId);
    assert.equal(snap.state.phase, 'discovery');
    assert.match(snap.conversation ?? "", /after /);
    assert.deepEqual(w.traces.map((t) => t.tools), [{ 'mcp:emit_message': 1, mcp__builder__emit_message: 1 }, { 'mcp:emit_message': 1, mcp__builder__emit_message: 1 }]);
  } finally {
    await w.close();
  }
});
