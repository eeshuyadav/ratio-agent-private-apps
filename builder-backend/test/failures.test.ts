import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import type { FakeTurnContext } from '../src/backend.ts';
import type { FakeScript } from '../src/runner/protocol.ts';
import { SandboxGone, type SandboxProvider } from '../src/sandbox.ts';
import { emit, happyScript, mem, PLAN, QUESTION, world } from './harness.ts';

const NEW = { kind: 'new_request', text: 'Show returning shoppers a banner', storeFacts: {} };

test('budget exceeded inside a turn pauses the task with a budget problem; continue resumes; past the grants it fails with budget_exceeded', async () => {
  let n = 0;
  const w = await world({
    backend: { budgetUsd: 3, maxLimitGrants: 1 },
    script: (c): FakeScript => {
      n++;
      if (c.event.kind === 'new_request') return { steps: [{ op: 'cost', usd: 5 }, emit(QUESTION)] };
      if (n === 2) return { steps: [{ op: 'cost', usd: 0.5 }, emit(QUESTION)] };
      return { steps: [{ op: 'cost', usd: 5 }, emit(QUESTION)] };
    },
  });
  try {
    const taskId = await w.send(NEW);
    assert.deepEqual(w.outputs.map((o) => o.kind), ['problem']);
    const p = w.outputs[0]!;
    assert.deepEqual(p.kind === 'problem' && [p.code, p.limit, p.retrying], ['budget_exceeded', 'budget', false]);
    assert.equal(w.traces[0]?.failure, 'budget_exceeded');
    const paused = await w.engine.repo.getTask(taskId);
    assert.equal(paused?.state, 'TASK_STATE_INPUT_REQUIRED');
    assert.equal(paused?.open?.kind, 'continue');
    await w.send('continue', taskId);
    assert.equal(w.outputs[1]?.kind, 'question');
    assert.equal(w.outputs[1]?.kind === 'question' && w.outputs[1].questionId, 'q-audience');
    assert.equal((await w.repo.spend(taskId)).grants, 1);
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['all'] }, taskId);
    const last = w.outputs.at(-1)!;
    assert.equal(last.kind, 'problem');
    assert.equal(last.kind === 'problem' && last.code, 'budget_exceeded');
    assert.equal(last.kind === 'problem' && last.limit, undefined);
    assert.equal((await w.engine.repo.getTask(taskId))?.state, 'TASK_STATE_FAILED');
  } finally {
    await w.close();
  }
});

test('a task already over budget pauses before any turn starts, and cancel ends it without another turn', async () => {
  const w = await world({ backend: { budgetUsd: 0.01 }, script: () => ({ steps: [{ op: 'cost', usd: 0.02 }, emit(QUESTION)] }) });
  try {
    const taskId = await w.send(NEW);
    assert.equal(w.outputs[0]?.kind === 'problem' && w.outputs[0].limit, 'budget');
    const turns = w.traces.length;
    const { principal } = await import('./harness.ts');
    await w.engine.cancel(principal, { id: taskId });
    await w.engine.idle();
    assert.equal(w.traces.length, turns);
    assert.equal((await w.engine.repo.getTask(taskId))?.state, 'TASK_STATE_CANCELED');
  } finally {
    await w.close();
  }
});

test('the per-run tool call cap pauses the task', async () => {
  const w = await world({ backend: { caps: { build: { toolCalls: 2 } } }, script: () => ({ steps: [{ op: 'builtin', name: 'Read', input: { file_path: 'a.ts' } }, { op: 'builtin', name: 'Read', input: { file_path: 'b.ts' } }, { op: 'builtin', name: 'Read', input: { file_path: 'c.ts' } }, { op: 'sleep', ms: 2000 }, emit(QUESTION)] }) });
  try {
    await w.send(NEW);
    assert.equal(w.traces[0]?.failure, 'tool_cap');
    assert.equal(w.outputs[0]?.kind === 'problem' && w.outputs[0].limit, 'budget');
  } finally {
    await w.close();
  }
});

test('cancel aborts the running turn, kills the sandbox and emits nothing', async () => {
  const w = await world({ script: () => ({ steps: [{ op: 'sleep', ms: 20_000 }, emit(QUESTION)] }) });
  try {
    const { engine } = w;
    const { parseSend } = await import('../../a2a/src/contract.ts');
    const { principal } = await import('./harness.ts');
    const r = await engine.send(principal, parseSend({ message: { messageId: 'm-cancel-1', role: 'ROLE_USER', parts: [{ data: NEW }], metadata: { builder: { storeId: 'store-0001', actor: { userId: 'user-0001' }, channel: 'web' } } } }, 'builder'));
    const t0 = Date.now();
    while (w.sandboxes.events.length === 0 && Date.now() - t0 < 10_000) await new Promise((res) => setTimeout(res, 20));
    await new Promise((res) => setTimeout(res, 500));
    await engine.cancel(principal, { id: r.task.id });
    await engine.idle();
    assert.ok(Date.now() - t0 < 15_000);
    assert.equal((await engine.repo.getTask(r.task.id))?.state, 'TASK_STATE_CANCELED');
    assert.deepEqual(w.outputs, []);
    assert.equal(w.traces[0]?.failure, 'canceled');
    assert.ok(w.sandboxes.events.some((e) => e.startsWith('kill:')));
    assert.equal((await w.repo.getSandbox(r.task.appId))?.state, 'killed');
  } finally {
    await w.close();
  }
});

test('the watchdog stops a turn that runs too long and reports timeout', async () => {
  const w = await world({ backend: { watchdog: { shortMs: 800, longMs: 800, graceMs: 2000 } }, script: () => ({ steps: [{ op: 'sleep', ms: 10_000 }, emit(QUESTION)] }) });
  try {
    const t0 = Date.now();
    await w.send(NEW);
    assert.ok(Date.now() - t0 < 8000);
    const p = w.outputs[0]!;
    assert.equal(p.kind === 'problem' && p.code, 'timeout');
    assert.equal(w.traces[0]?.failure, 'timeout');
  } finally {
    await w.close();
  }
});

test('a runner that crashes after starting is indeterminate and is never retried', async () => {
  const w = await world({ script: () => ({ steps: [{ op: 'crash', exitCode: 3 }] }) });
  try {
    await w.send(NEW);
    const p = w.outputs[0]!;
    assert.equal(p.kind === 'problem' && p.code, 'platform_error');
    assert.match(p.kind === 'problem' ? p.what : '', /may have run/);
    const turnId = w.traces[0]!.turnId;
    const attempts = await w.repo.attempts(turnId);
    assert.deepEqual(attempts.map((a) => [a.attempt, a.outcome]), [[1, 'indeterminate']]);
  } finally {
    await w.close();
  }
});

test('a redelivered turn that already ran is not run again', async () => {
  const w = await world();
  try {
    const taskId = await w.send(NEW);
    const turnId = w.traces[0]!.turnId;
    const before = w.traces.length;
    const fakeCtx = { taskId, turnId, appId: (await w.engine.repo.getTask(taskId))!.appId, merchant: { storeId: 'store-0001', mid: null, userId: 'user-0001' }, intent: 'app.build' as const, publishedVersion: null, memory: { read: async () => null, write: async () => undefined }, signal: new AbortController().signal, emit: async (o: unknown) => void w.outputs.push(o as never) };
    await w.backend.handle({ kind: 'answer', questionId: 'q-audience', optionIds: ['all'], text: null, resumed: false }, fakeCtx);
    assert.equal(w.traces.length, before);
    const p = w.outputs.at(-1)!;
    assert.equal(p.kind === 'problem' && p.code, 'platform_error');
    assert.deepEqual((await w.repo.attempts(turnId)).map((a) => a.outcome), ['ok']);
  } finally {
    await w.close();
  }
});

test('a sandbox that fails before the runner starts is retried exactly once', async () => {
  let fails = 1;
  const w = await world({
    sandboxes: (local): SandboxProvider => ({
      name: 'flaky',
      create: async (appId) => {
        if (fails-- > 0) throw new SandboxGone('boot failed');
        return local.create(appId);
      },
      connect: (id) => local.connect(id),
      pause: (id) => local.pause(id),
      kill: (id) => local.kill(id),
    }),
  });
  try {
    await w.send(NEW);
    assert.equal(w.outputs[0]?.kind, 'question');
    const attempts = await w.repo.attempts(w.traces.at(-1)!.turnId);
    assert.deepEqual(attempts.map((a) => [a.attempt, a.outcome]), [[1, 'not_started'], [2, 'ok']]);
  } finally {
    await w.close();
  }
});

test('an overloaded model is requeued with backoff up to the cap, separately from the single retry', async () => {
  let calls = 0;
  const w = await world({ script: (): FakeScript => (++calls <= 2 ? { steps: [{ op: 'busy' }] } : { steps: [emit(QUESTION)] }) });
  try {
    await w.send(NEW);
    assert.equal(w.outputs[0]?.kind, 'question');
    const attempts = await w.repo.attempts(w.traces.at(-1)!.turnId);
    assert.deepEqual(attempts.map((a) => a.outcome), ['busy', 'busy', 'ok']);
  } finally {
    await w.close();
  }
  const w2 = await world({ script: (): FakeScript => ({ steps: [{ op: 'busy' }] }) });
  try {
    await w2.send(NEW);
    const p = w2.outputs[0]!;
    assert.match(p.kind === 'problem' ? p.what : '', /busy/);
    assert.equal((await w2.repo.attempts(w2.traces.at(-1)!.turnId)).length, 4);
  } finally {
    await w2.close();
  }
});

test('a turn that ends without emit_message is nudged once, then fails with no_message', async () => {
  const w = await world({ script: () => ({ steps: [{ op: 'text', text: 'done thinking' }], nudge: [emit(QUESTION)] }) });
  try {
    await w.send(NEW);
    assert.equal(w.outputs[0]?.kind, 'question');
    assert.ok(w.traces[0]!.events.some((e) => e.kind === 'session_nudge'));
  } finally {
    await w.close();
  }
  const w2 = await world({ script: () => ({ steps: [{ op: 'text', text: 'done thinking' }], nudge: [{ op: 'text', text: 'still nothing' }] }) });
  try {
    await w2.send(NEW);
    assert.equal(w2.traces[0]?.failure, 'no_message');
    assert.equal(w2.outputs[0]?.kind === 'problem' && w2.outputs[0].code, 'internal');
  } finally {
    await w2.close();
  }
});

test('gates are re-checked by code: a frozen build changed after approval is never published', async () => {
  const w = await world();
  try {
    const taskId = await w.send(NEW);
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
    await w.approve(PLAN.cardId, PLAN.planHash, taskId);
    const pub = await w.openCard(taskId);
    if (pub.kind !== 'publish_card') throw new Error('expected a publish card');
    const appId = (await w.engine.repo.getTask(taskId))!.appId;
    const frozen = (await w.repo.getFrozen(appId, pub.version))!;
    writeFileSync(path.join(frozen.path, 'app.ts'), 'export const tampered = true;\n');
    await w.approve(pub.cardId, pub.versionHash, taskId);
    const p = w.outputs.at(-1)!;
    assert.equal(p.kind, 'problem');
    assert.match(p.kind === 'problem' ? p.what : '', /frozen build changed/);
    assert.equal((w.backend.publisher as unknown as { published: unknown[] }).published.length, 0);
  } finally {
    await w.close();
  }
});

test('the backend, not the agent, sets the plan gate hash from the emitted card', async () => {
  const script = (c: FakeTurnContext): FakeScript => (c.event.kind === 'answer' ? { steps: [mem({ state: { work: { plan: { hash: 'e'.repeat(64) } } } }), emit(PLAN)] } : happyScript(c));
  const w = await world({ script });
  try {
    const taskId = await w.send(NEW);
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
    const snap = await w.memory.readAll((await w.engine.repo.getTask(taskId))!.appId);
    assert.equal(snap.state.work.plan.hash, PLAN.planHash);
  } finally {
    await w.close();
  }
});
