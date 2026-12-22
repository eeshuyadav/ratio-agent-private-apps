import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { approval, data, message, openCard, rpc, sse, start, waitFor, type Harness } from './helpers.ts';

let h: Harness;
let token: string;
before(async () => {
  h = await start();
  token = await h.token(['app.build', 'app.edit', 'app.read']);
});
after(() => h.close());

const send = async (params: unknown): Promise<any> => {
  const r = await rpc(h.url, token, 'SendMessage', params);
  assert.ok(r.body.result, JSON.stringify(r.body));
  return r.body.result.task;
};
const waiting = (t: any): boolean => t.status.state === 'TASK_STATE_INPUT_REQUIRED' || t.status.state === 'TASK_STATE_COMPLETED' || t.status.state === 'TASK_STATE_FAILED';
const kinds = (t: any): string[] => (t.artifacts ?? []).map((a: any) => a.parts[0].data.kind);

test('full scripted flow over SendMessage and GetTask', async () => {
  const created = await send(message(data({ kind: 'new_request', text: 'Show a free shipping banner', storeFacts: { currency: 'INR' } })));
  assert.equal(created.status.state, 'TASK_STATE_SUBMITTED');
  assert.match(created.contextId, /^app_/);
  assert.equal(created.history, undefined);
  const id = created.id;
  const ctx = { taskId: id, contextId: created.contextId };

  let t = await waitFor(h, token, id, waiting);
  assert.equal(t.status.state, 'TASK_STATE_INPUT_REQUIRED');
  const q = openCard(t);
  assert.equal(q.kind, 'question');
  assert.ok(q.options.length >= 2 && q.options.length <= 5);
  assert.equal(t.status.message.parts[0].data.questionId, q.questionId);
  assert.equal(t.history, undefined);

  await send(message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['new'] }), ctx));
  t = await waitFor(h, token, id, waiting);
  const plan = openCard(t);
  assert.equal(plan.kind, 'plan_card');
  assert.ok(plan.shopperSees.length > 0 && plan.wontDo.length > 0);

  await send(message(approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), ctx));
  t = await waitFor(h, token, id, waiting);
  const pub = openCard(t);
  assert.equal(pub.kind, 'publish_card');
  assert.equal(pub.version, '1.0.0');
  assert.ok(kinds(t).includes('preview'));
  assert.ok(kinds(t).includes('test_report'));

  await send(message(approval(h.dash, pub.cardId, pub.versionHash, 'approve', h.clock.now), ctx));
  t = await waitFor(h, token, id, waiting);
  assert.equal(t.status.state, 'TASK_STATE_COMPLETED');
  assert.ok(kinds(t).includes('install_ready'));
  const done = t.artifacts.find((a: any) => a.artifactId === 'done').parts[0].data;
  assert.equal(done.version, '1.0.0');
  assert.deepEqual(h.backend.calls.filter((c) => c.kind !== 'pause').map((c) => c.kind), ['new_request', 'answer', 'approval', 'approval']);

  const full = await rpc(h.url, token, 'GetTask', { id });
  assert.ok(full.body.result.history.length >= 8);

  const edit = await send(message(data({ kind: 'new_request', text: 'Make the banner green', appId: created.contextId }), { contextId: created.contextId }));
  assert.equal(edit.contextId, created.contextId);
  assert.notEqual(edit.id, id);
  assert.equal(edit.metadata.builder.intent, 'app.edit');
  const busy = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'again', appId: created.contextId })));
  assert.equal(busy.body.error.data.code, 'app_busy');
  assert.equal(busy.body.error.data.taskId, edit.id);
  let e = await waitFor(h, token, edit.id, waiting);
  await send(message(data({ kind: 'answer', questionId: openCard(e).questionId, optionIds: ['all'] }), { taskId: edit.id }));
  e = await waitFor(h, token, edit.id, waiting);
  await send(message(approval(h.dash, openCard(e).cardId, openCard(e).planHash, 'approve', h.clock.now), { taskId: edit.id }));
  e = await waitFor(h, token, edit.id, waiting);
  assert.equal(openCard(e).version, '1.1.0');
  await send(message(approval(h.dash, openCard(e).cardId, openCard(e).versionHash, 'approve', h.clock.now), { taskId: edit.id }));
  e = await waitFor(h, token, edit.id, waiting);
  assert.equal(e.status.state, 'TASK_STATE_COMPLETED');
  assert.ok(!kinds(e).includes('install_ready'), 'install_ready is first publish only');
});

test('full scripted flow over SendStreamingMessage', async () => {
  const steps: any[][] = [];
  const stream = async (params: unknown): Promise<any[]> => {
    const r = await sse(h.url, token, 'SendStreamingMessage', params);
    assert.equal(r.status, 200);
    const results = r.events.map((e) => {
      assert.equal(e.id, 'stream-1');
      return e.result;
    });
    steps.push(results);
    return results;
  };
  const last = (evs: any[]): any => evs[evs.length - 1].statusUpdate;
  const card = (evs: any[]): any => evs.filter((e) => e.artifactUpdate).map((e) => e.artifactUpdate.artifact.parts[0].data).pop();

  const s1 = await stream(message(data({ kind: 'new_request', text: 'Add a countdown timer' })));
  assert.ok(s1[0].task, 'first event is the task');
  const taskId = s1[0].task.id;
  assert.equal(s1[1].statusUpdate.status.state, 'TASK_STATE_WORKING');
  assert.equal(last(s1).status.state, 'TASK_STATE_INPUT_REQUIRED');
  const q = card(s1);
  assert.equal(q.kind, 'question');

  const s2 = await stream(message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['all'] }), { taskId }));
  assert.equal(s2[0].task.status.state, 'TASK_STATE_WORKING');
  const plan = card(s2);
  assert.equal(plan.kind, 'plan_card');
  assert.equal(last(s2).status.state, 'TASK_STATE_INPUT_REQUIRED');

  const s3 = await stream(message(approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), { taskId }));
  const k3 = s3.filter((e) => e.artifactUpdate).map((e) => e.artifactUpdate.artifact.parts[0].data.kind);
  assert.deepEqual(k3, ['progress', 'preview', 'progress', 'test_report', 'publish_card']);
  const pub = card(s3);

  const s4 = await stream(message(approval(h.dash, pub.cardId, pub.versionHash, 'approve', h.clock.now), { taskId }));
  const k4 = s4.filter((e) => e.artifactUpdate).map((e) => e.artifactUpdate.artifact.parts[0].data.kind);
  assert.deepEqual(k4, ['progress', 'install_ready', 'done']);
  assert.equal(last(s4).status.state, 'TASK_STATE_COMPLETED');
  for (const evs of steps) for (const e of evs.slice(1)) assert.equal((e.statusUpdate ?? e.artifactUpdate).taskId, taskId);
});

test('ListTasks filters by context and state and pages with a token', async () => {
  const all = await rpc(h.url, token, 'ListTasks', { pageSize: 2, historyLength: 0 });
  assert.equal(all.body.result.tasks.length, 2);
  assert.equal(all.body.result.totalSize, 3);
  assert.notEqual(all.body.result.nextPageToken, '');
  assert.equal(all.body.result.tasks[0].artifacts, undefined);
  const page2 = await rpc(h.url, token, 'ListTasks', { pageSize: 2, pageToken: all.body.result.nextPageToken, historyLength: 0 });
  assert.equal(page2.body.result.tasks.length, 1);
  assert.equal(page2.body.result.nextPageToken, '');
  const done = await rpc(h.url, token, 'ListTasks', { status: 'TASK_STATE_COMPLETED', includeArtifacts: true, historyLength: 0 });
  assert.equal(done.body.result.tasks.length, 3);
  assert.ok(done.body.result.tasks[0].artifacts.length > 0);
  const ctx = all.body.result.tasks[0].contextId;
  const byCtx = await rpc(h.url, token, 'ListTasks', { contextId: ctx, historyLength: 0 });
  assert.ok(byCtx.body.result.tasks.every((t: any) => t.contextId === ctx));
  const otherStore = await h.token(['app.read'], { store: 'store-0002' });
  const none = await rpc(h.url, otherStore, 'ListTasks', {});
  assert.equal(none.body.result.tasks.length, 0);
  const hidden = await rpc(h.url, otherStore, 'GetTask', { id: all.body.result.tasks[0].id });
  assert.equal(hidden.body.error.code, -32001);
  const bad = await rpc(h.url, token, 'ListTasks', { pageSize: 101 });
  assert.equal(bad.body.error.data.code, 'invalid_request');
});
