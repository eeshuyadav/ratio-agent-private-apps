import assert from 'node:assert/strict';
import { test } from 'node:test';
import { world } from './harness.ts';

const NEW = { kind: 'new_request', text: 'Show returning shoppers a banner', storeFacts: {} };

test('a task waiting 30 minutes pauses the sandbox and memory; the next answer resumes both', async () => {
  const w = await world({ pauseAfterMs: 50, backend: { idlePauseMs: 60_000 } });
  try {
    const taskId = await w.send(NEW);
    const appId = (await w.engine.repo.getTask(taskId))!.appId;
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(await w.engine.sweep(), 1);
    await new Promise((r) => setImmediate(r));
    await w.engine.idle();
    const rec = (await w.repo.getSandbox(appId))!;
    assert.equal(rec.state, 'paused');
    assert.equal(w.sandboxes.state(rec.sandboxId), 'paused');
    assert.equal((await w.memory.readAll(appId)).state.phase, 'paused');
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
    assert.ok(w.sandboxes.events.includes(`resume:${rec.sandboxId}`));
    assert.equal((await w.repo.getSandbox(appId))!.sandboxId, rec.sandboxId);
    assert.equal(w.outputs.at(-1)?.kind, 'plan_card');
    assert.equal((await w.memory.readAll(appId)).state.phase, 'plan_pending');
  } finally {
    await w.close();
  }
});

test('an idle sandbox pauses on its own after the idle window, and a killed one is recreated', async () => {
  const w = await world({ backend: { idlePauseMs: 150 } });
  try {
    const taskId = await w.send(NEW);
    const appId = (await w.engine.repo.getTask(taskId))!.appId;
    await new Promise((r) => setTimeout(r, 400));
    const rec = (await w.repo.getSandbox(appId))!;
    assert.equal(rec.state, 'paused');
    await w.sandboxes.kill(rec.sandboxId);
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
    const next = (await w.repo.getSandbox(appId))!;
    assert.notEqual(next.sandboxId, rec.sandboxId);
    assert.equal(w.outputs.at(-1)?.kind, 'plan_card');
  } finally {
    await w.close();
  }
});

test('traces are stored per turn and exposed to an admin token only', async () => {
  const w = await world();
  try {
    const taskId = await w.send(NEW);
    const appId = (await w.engine.repo.getTask(taskId))!.appId;
    const t = w.traces[0]!;
    const denied = await fetch(`${w.callbackUrl}/builder/traces/${appId}`);
    assert.equal(denied.status, 401);
    const list = (await (await fetch(`${w.callbackUrl}/builder/traces/${appId}`, { headers: { authorization: 'Bearer admin-token-for-tests' } })).json()) as { traces: { turnId: string }[] };
    assert.equal(list.traces[0]?.turnId, t.turnId);
    const one = (await (await fetch(`${w.callbackUrl}/builder/traces/${encodeURIComponent(t.turnId)}/1`, { headers: { authorization: 'Bearer admin-token-for-tests' } })).json()) as { events: { ms: number; kind: string }[]; usage: { costUsd: number } };
    assert.ok(one.events.length > 3);
    assert.ok(one.events.every((e, i, a) => i === 0 || e.ms >= a[i - 1]!.ms));
    assert.ok(one.usage.costUsd > 0);
  } finally {
    await w.close();
  }
});

test('runtime alerts and install results are internal backend events: validated, stored, and shown to the next turn', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const dir = new URL('../../contract/examples/events/', import.meta.url);
  const w = await world();
  try {
    const valid = readdirSync(dir).filter((f) => f.endsWith('.json'));
    assert.ok(valid.length > 0);
    for (const f of valid) {
      const ev = JSON.parse(readFileSync(new URL(f, dir), 'utf8'));
      const got = await w.backend.ingest(ev);
      assert.equal(got.kind, ev.kind);
      const pending = await w.repo.pendingActions(ev.appId);
      assert.ok(pending.some((p) => p.kind === ev.kind));
    }
    await assert.rejects(w.backend.ingest({ kind: 'runtime_alert', appId: 'app_x' }));
    await assert.rejects(w.backend.ingest({ kind: 'answer', questionId: 'q' }));
  } finally {
    await w.close();
  }
});
