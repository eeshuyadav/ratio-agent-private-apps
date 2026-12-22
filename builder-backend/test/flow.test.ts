import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planHash } from '../../contract/src/index.ts';
import { RecordingPublisher } from '../src/backend.ts';
import { PLAN, VERSION, world } from './harness.ts';

test('full flow through the a2a engine with the sdk backend: question, answer, plan, approval, build, test, publish, approval, done', async () => {
  const w = await world();
  try {
    const taskId = await w.send({ kind: 'new_request', text: 'Show returning shoppers a banner', storeFacts: { currency: 'INR' } });
    assert.deepEqual(w.outputs.map((o) => o.kind), ['question']);
    await w.send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
    const plan = await w.openCard(taskId);
    assert.equal(plan.kind, 'plan_card');
    assert.equal(plan.kind === 'plan_card' && plan.planHash, planHash(PLAN));
    await w.approve(PLAN.cardId, PLAN.planHash, taskId);
    const pub = await w.openCard(taskId);
    assert.equal(pub.kind, 'publish_card');
    if (pub.kind !== 'publish_card') return;
    await w.approve(pub.cardId, pub.versionHash, taskId);
    const task = await w.engine.repo.getTask(taskId);
    assert.equal(task?.state, 'TASK_STATE_COMPLETED');
    assert.deepEqual(
      w.outputs.map((o) => o.kind),
      ['question', 'plan_card', 'progress', 'preview', 'test_report', 'publish_card', 'install_ready', 'done'],
    );
    const app = await w.engine.repo.getApp(task!.appId);
    assert.equal(app?.publishedVersion, VERSION);
    const snap = await w.memory.readAll(task!.appId);
    assert.equal(snap.state.liveVersion, VERSION);
    assert.equal(snap.state.phase, 'live');
    assert.equal(snap.state.work.plan.approvedHash, PLAN.planHash);
    assert.equal(snap.state.work.release.approvedHash, pub.versionHash);
    assert.ok(snap.decisions.some((d) => d.answer === 'Returning shoppers'));
    assert.match(snap.plan ?? '', /Banner for returning shoppers/);
    const mirrored = JSON.parse((await w.engine.repo.readMemory(task!.appId, '.builder/STATE.json'))!);
    assert.equal(mirrored.phase, 'publishing');
    assert.equal(w.traces.length, 8);
    for (const t of w.traces) assert.equal(t.outcome, 'ok', `${t.turnId} ${t.failure}`);
    const build = w.traces.find((t) => t.event === 'approval' && t.phase === 'plan_pending')!;
    assert.ok(build.denials.some((d) => d.tool === 'Read' && d.cls === 'secret'));
    assert.ok(build.tools['mcp:emit_message']);
    const checks = w.traces.find((t) => t.phase === 'building')!;
    assert.ok(checks.tools['mcp:run_checks']);
    assert.ok(w.traces.every((t) => t.usage && t.usage.costUsd > 0));
    const frozen = await w.repo.getFrozen(task!.appId, VERSION);
    assert.ok(frozen);
    assert.equal(pub.versionHash, frozen.versionHash);
    assert.notEqual(pub.versionHash, '0'.repeat(64));
    const published = (w.backend.publisher as RecordingPublisher).published;
    assert.equal(published.length, 1);
    assert.equal(published[0]!.versionHash, pub.versionHash);
    assert.ok(w.traces.some((t) => t.events.some((e) => e.kind === 'gates_verified')));
    const spend = await w.repo.spend(taskId);
    assert.ok(Math.abs(spend.usd - 0.4) < 1e-9);
    assert.equal(w.traces[0]!.events.some((e) => e.kind === 'runner_start'), true);
  } finally {
    await w.close();
  }
});
