import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { parseSend } from '../../a2a/src/contract.ts';
import type { StreamEvent } from '../../a2a/src/types.ts';
import { validateStepEvent } from '../../contract/src/index.ts';
import type { FakeScript } from '../src/runner/protocol.ts';
import { emit, mem, principal, QUESTION, STORE, USER, world } from './harness.ts';

const KEY = 'sk-ant-api03-Qw8Er7Ty6Ui5Op4As3Df2Gh1';

function busyScript(): FakeScript {
  return {
    steps: [
      { op: 'builtin', name: 'Skill', input: { skill: 'builder' } },
      { op: 'builtin', name: 'Read', input: { file_path: '.builder/PLAN.md' } },
      { op: 'builtin', name: 'Write', input: { file_path: 'src/handlers/settings.ts', content: `export const key = "${KEY}";\n` } },
      { op: 'sleep', ms: 350 },
      { op: 'builtin', name: 'Bash', input: { command: `ANTHROPIC_API_KEY=${KEY} npm run check` } },
      { op: 'builtin', name: 'Bash', input: { command: `ANTHROPIC_API_KEY=${KEY} npm run check` } },
      { op: 'sleep', ms: 350 },
      { op: 'tool', name: 'request_provisioning', input: { kind: 'secret', reason: 'needs a key' }, expectError: true },
      mem({ state: { phase: 'discovery' } }),
      emit(QUESTION),
      { op: 'sleep', ms: 350 },
    ],
  };
}

test('runner steps reach the engine as live, throttled step events; the turn still has exactly one builder message', async () => {
  const w = await world({ script: busyScript });
  try {
    const live: { ev: StreamEvent; at: number }[] = [];
    const durable: StreamEvent[] = [];
    const timeline: ('live' | 'artifact' | 'status')[] = [];
    const envelope = { message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ data: { kind: 'new_request', text: 'A settings page', storeFacts: {}, appId: null } }], metadata: { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web' } } } };
    const out = await w.engine.send(principal, parseSend(envelope, 'builder'), (ev, _t, seq) => {
      timeline.push(seq === null ? 'live' : 'artifactUpdate' in ev ? 'artifact' : 'status');
      if (seq === null) live.push({ ev, at: Date.now() });
      else durable.push(ev);
    });
    await new Promise((r) => setImmediate(r));
    await w.engine.idle();
    out.off?.();

    const produced = w.steps.map((s) => s.label);
    assert.deepEqual(produced.slice(0, 3), ['Using skill: builder', 'Reading the plan', 'Editing src/handlers/settings.ts']);
    assert.ok(produced.includes('Running checks') && produced.includes('Asking the backend to provision') && produced.includes('Saving memory'), produced.join(' | '));
    assert.ok(!JSON.stringify(w.steps).includes(KEY), 'no secret in any step');

    const steps = live.map((l) => (l.ev as any).statusUpdate.metadata.builder.step);
    for (const s of steps) assert.deepEqual(validateStepEvent(s), s);
    assert.ok(steps.length >= 2 && steps.length < produced.length, `${steps.length} delivered of ${produced.length}`);
    assert.equal(steps[0].label, 'Using skill: builder');
    for (let i = 1; i < steps.length; i++) {
      assert.ok(steps[i].seq > steps[i - 1].seq);
      assert.notEqual(steps[i].label, steps[i - 1].label, 'repeats coalesce');
      assert.ok(live[i]!.at - live[i - 1]!.at >= 250, 'at most a few per second');
    }
    assert.ok(!JSON.stringify(live).includes(KEY));

    assert.deepEqual(w.outputs.map((o) => o.kind), ['question'], 'one builder message for the turn');
    const artifacts = durable.filter((e) => 'artifactUpdate' in e);
    assert.equal(artifacts.length, 1);
    const stored = await w.engine.repo.events(out.task.id, 0);
    assert.ok(stored.every((e) => !JSON.stringify(e.event).includes('"step"')), 'steps are not stored');
    const history = await w.engine.repo.messages(out.task.id);
    assert.equal(history.filter((m) => m.role === 'ROLE_AGENT').length, 1);
    const task = await w.engine.repo.getTask(out.task.id);
    assert.equal(task?.state, 'TASK_STATE_INPUT_REQUIRED');
    assert.ok(timeline.lastIndexOf('live') < timeline.indexOf('artifact'), `no step after the builder message: ${timeline.join(',')}`);
  } finally {
    await w.close();
  }
});
