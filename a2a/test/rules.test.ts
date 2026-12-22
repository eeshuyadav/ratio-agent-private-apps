import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { answerText, approval, data, keyPair, message, openCard, rpc, rpcRaw, sse, start, waitFor, type Harness } from './helpers.ts';

let h: Harness;
let token: string;
before(async () => {
  h = await start({ pauseAfterMs: 30 * 60_000 });
  token = await h.token(['app.build', 'app.edit', 'app.read']);
});
after(() => h.close());

const waiting = (t: any): boolean => t.status.state !== 'TASK_STATE_WORKING' && t.status.state !== 'TASK_STATE_SUBMITTED';
const err = (r: any): string => r.body.error?.data?.code;

async function toQuestion(): Promise<{ id: string; task: any }> {
  const r = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'A loyalty badge' })));
  const id = r.body.result.task.id;
  return { id, task: await waitFor(h, token, id, waiting) };
}

async function toPlan(): Promise<{ id: string; task: any }> {
  const { id, task } = await toQuestion();
  await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: openCard(task).questionId, optionIds: ['all'] }), { taskId: id }));
  return { id, task: await waitFor(h, token, id, waiting) };
}

test('a text "approve" never counts as approval', async () => {
  const { id, task } = await toPlan();
  for (const text of ['approve', 'yes', 'Yes, go ahead and publish']) {
    const r = await rpc(h.url, token, 'SendMessage', message({ text }, { taskId: id }));
    assert.equal(err(r), 'approval_signature_required');
  }
  const unsigned = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'approval', cardId: openCard(task).cardId, hash: openCard(task).planHash, decision: 'approve' }), { taskId: id }));
  assert.equal(err(unsigned), 'approval_signature_required');
  const forged = approval(await keyPair(), openCard(task).cardId, openCard(task).planHash, 'approve', h.clock.now);
  (forged.data as any).signature.kid = h.dash.kid;
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(forged, { taskId: id }))), 'approval_invalid');
  const otherStore = approval(h.dash, openCard(task).cardId, openCard(task).planHash, 'approve', h.clock.now, 'store-0002');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(otherStore, { taskId: id }))), 'approval_invalid');
  const stale = approval(h.dash, openCard(task).cardId, openCard(task).planHash, 'approve', h.clock.now - 11 * 60_000);
  const staleR = await rpc(h.url, token, 'SendMessage', message(stale, { taskId: id }));
  assert.deepEqual([err(staleR), staleR.body.error.data.reason], ['approval_invalid', 'expired']);
  const still = await waitFor(h, token, id, waiting);
  assert.equal(still.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(still.metadata.builder.open.kind, 'plan_card');
});

test('an approval with the wrong hash or card is rejected', async () => {
  const { id, task } = await toPlan();
  const plan = openCard(task);
  const wrongHash = await rpc(h.url, token, 'SendMessage', message(approval(h.dash, plan.cardId, 'deadbeef', 'approve', h.clock.now), { taskId: id }));
  assert.equal(err(wrongHash), 'hash_mismatch');
  const wrongCard = await rpc(h.url, token, 'SendMessage', message(approval(h.dash, 'plan-99', plan.planHash, 'approve', h.clock.now), { taskId: id }));
  assert.equal(err(wrongCard), 'card_closed');
  const ok = await rpc(h.url, token, 'SendMessage', message(approval(h.dash, plan.cardId, plan.planHash, 'reject', h.clock.now), { taskId: id }));
  assert.equal(ok.body.result.task.status.state, 'TASK_STATE_WORKING');
  const next = await waitFor(h, token, id, waiting);
  assert.equal(openCard(next).kind, 'question');
  const late = await rpc(h.url, token, 'SendMessage', message(approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), { taskId: id }));
  assert.equal(err(late), 'card_closed');
});

test('a replayed messageId returns the same task and starts nothing new', async () => {
  const params = message(data({ kind: 'new_request', text: 'A size chart' }), { messageId: '0190f0b0-0000-7000-8000-000000000001' });
  const firstRaw = await rpcRaw(h.url, token, 'SendMessage', params);
  const first = { body: JSON.parse(firstRaw.text) };
  await h.srv.engine.idle();
  const calls = h.backend.calls.length;
  const againRaw = await rpcRaw(h.url, token, 'SendMessage', params);
  const again = { body: JSON.parse(againRaw.text) };
  assert.equal(again.body.result.task.id, first.body.result.task.id);
  assert.equal(answerText(againRaw.text), answerText(firstRaw.text));
  assert.equal(first.body.result.task.status.state, 'TASK_STATE_SUBMITTED');
  assert.equal(again.body.result.task.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(again.body.result.task.metadata.builder.duplicate, undefined);
  const streamed = await sse(h.url, token, 'SendStreamingMessage', params);
  assert.equal(streamed.events[0].result.task.id, first.body.result.task.id);
  await h.srv.engine.idle();
  assert.equal(h.backend.calls.length, calls);
  const list = await rpc(h.url, token, 'ListTasks', { historyLength: 0, pageSize: 100 });
  assert.equal(list.body.result.tasks.filter((t: any) => t.id === first.body.result.task.id).length, 1);
  const changed = message(data({ kind: 'new_request', text: 'Something else' }), { messageId: '0190f0b0-0000-7000-8000-000000000001' });
  assert.equal(err(await rpc(h.url, token, 'SendMessage', changed)), 'idempotency_conflict');

  const { id, task } = await toQuestion();
  const answer = message(data({ kind: 'answer', questionId: openCard(task).questionId, optionIds: ['new'] }), { taskId: id });
  await rpc(h.url, token, 'SendMessage', answer);
  await waitFor(h, token, id, waiting);
  const answers = h.backend.calls.filter((c) => c.kind === 'answer').length;
  const replay = await rpc(h.url, token, 'SendMessage', answer);
  assert.equal(replay.body.result.task.id, id);
  assert.equal(replay.body.result.task.artifacts[0].artifactId, 'send-result');
  await h.srv.engine.idle();
  assert.equal(h.backend.calls.filter((c) => c.kind === 'answer').length, answers);
});

test('text over 4000 characters is refused, 4000 is accepted', async () => {
  const over = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'x'.repeat(4001) })));
  assert.equal(err(over), 'text_too_long');
  const overText = await rpc(h.url, token, 'SendMessage', message({ text: 'y'.repeat(4001) }));
  assert.equal(err(overText), 'text_too_long');
  const exact = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'x'.repeat(4000) })));
  assert.equal(exact.body.result.task.status.state, 'TASK_STATE_SUBMITTED');
});

test('answers must name the open question and its options', async () => {
  const { id, task } = await toQuestion();
  const q = openCard(task);
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: 'q-other', optionIds: ['all'] }), { taskId: id }))), 'stale_question');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['nope'] }), { taskId: id }))), 'invalid_option');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['all', 'new'] }), { taskId: id }))), 'invalid_option');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId }), { taskId: id }))), 'invalid_option');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message({ text: 'returning ones' }, { taskId: id }))), 'typed_part_required');
  const typed = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId, text: 'Only shoppers from Pune' }), { taskId: id }));
  assert.equal(typed.body.result.task.status.state, 'TASK_STATE_WORKING');
  await h.srv.engine.idle();
  const last = h.backend.calls.filter((c) => c.kind === 'answer').pop() as any;
  assert.equal(last.text, 'Only shoppers from Pune');
  assert.equal(err(await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['all'] }), { taskId: id }))), 'question_closed');
});

test('cancel by CancelTask and by a cancel part', async () => {
  const a = await toQuestion();
  const c1 = await rpc(h.url, token, 'CancelTask', { id: a.id });
  assert.equal(c1.body.result.status.state, 'TASK_STATE_CANCELED');
  const again = await rpc(h.url, token, 'CancelTask', { id: a.id });
  assert.equal(again.body.error.code, -32002);
  const after = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: 'q-audience', optionIds: ['all'] }), { taskId: a.id }));
  assert.equal(after.body.error.code, -32050);
  assert.equal(err(after), 'task_ended');
  assert.equal(after.body.error.data.taskId, a.id);
  assert.equal(after.body.error.message, 'The task has ended and takes no more messages');
  const b = await toQuestion();
  const c2 = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'cancel', reason: 'changed my mind' }), { taskId: b.id }));
  assert.equal(c2.body.result.task.status.state, 'TASK_STATE_CANCELED');
  await h.srv.engine.idle();
  assert.ok(h.backend.calls.some((c) => c.kind === 'cancel'));
  const unknown = await rpc(h.url, token, 'CancelTask', { id: 'task_missing' });
  assert.equal(unknown.body.error.code, -32001);
  const reopen = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'try again', appId: b.task.contextId })));
  assert.equal(reopen.body.result.task.contextId, b.task.contextId);
});

test('a task waiting 30 minutes is paused, persisted, and resumes on the next answer', async () => {
  const { id, task } = await toQuestion();
  h.clock.now += 29 * 60_000;
  assert.equal(await h.srv.engine.sweep(), 0);
  h.clock.now += 2 * 60_000;
  assert.ok((await h.srv.engine.sweep()) >= 1);
  await h.srv.engine.idle();
  token = await h.token(['app.build', 'app.edit', 'app.read']);
  const paused = (await rpc(h.url, token, 'GetTask', { id, historyLength: 0 })).body.result;
  assert.equal(paused.status.state, 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(paused.metadata.builder.paused, true);
  assert.ok(h.backend.calls.some((c) => c.kind === 'pause'));
  assert.equal(await h.srv.engine.sweep(), 0);
  await rpc(h.url, token, 'SendMessage', message(data({ kind: 'answer', questionId: openCard(task).questionId, optionIds: ['returning'] }), { taskId: id }));
  const resumed = await waitFor(h, token, id, waiting);
  assert.equal(resumed.metadata.builder.paused, false);
  assert.equal(openCard(resumed).kind, 'plan_card');
  const answer = h.backend.calls.filter((c) => c.kind === 'answer').pop() as any;
  assert.equal(answer.resumed, true);
});

test('unknown fields, metadata outside the provider key and push config are typed errors', async () => {
  const p = message(data({ kind: 'new_request', text: 'x' })) as any;
  p.surprise = true;
  assert.equal(err(await rpc(h.url, token, 'SendMessage', p)), 'invalid_request');
  const q = message(data({ kind: 'new_request', text: 'x' })) as any;
  q.message.metadata = { storeId: 'store-0001' };
  assert.equal(err(await rpc(h.url, token, 'SendMessage', q)), 'invalid_request');
  const r = await rpc(h.url, token, 'CreateTaskPushNotificationConfig', { taskId: 't', url: 'https://x' });
  assert.equal(r.body.error.code, -32003);
  const m = await rpc(h.url, token, 'NoSuchMethod', {});
  assert.equal(m.body.error.code, -32601);
  const res = await fetch(`${h.url}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{nope' });
  assert.equal(((await res.json()) as any).error.code, -32700);
});

test('tasks, events and idempotency keys survive a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-'));
  const dbPath = join(dir, 'a2a.db');
  try {
    const one = await start({ dbPath });
    const t1 = await one.token(['app.build', 'app.read']);
    const params = message(data({ kind: 'new_request', text: 'A banner' }), { messageId: 'durable-1' });
    const firstRaw = await rpcRaw(one.url, t1, 'SendMessage', params);
    const first = { body: JSON.parse(firstRaw.text) };
    await waitFor(one, t1, first.body.result.task.id, waiting);
    await one.close();
    const two = await start({ dbPath, arya: one.arya, dash: one.dash });
    const t2 = await two.token(['app.build', 'app.read']);
    const got = await rpc(two.url, t2, 'GetTask', { id: first.body.result.task.id, historyLength: 0 });
    assert.equal(got.body.result.status.state, 'TASK_STATE_INPUT_REQUIRED');
    const replayRaw = await rpcRaw(two.url, t2, 'SendMessage', params);
    assert.equal(JSON.parse(replayRaw.text).result.task.id, first.body.result.task.id);
    assert.equal(answerText(replayRaw.text), answerText(firstRaw.text));
    await two.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a blocking SendMessage returns once the task is working, not at the first question', async () => {
  const p = message(data({ kind: 'new_request', text: 'A sticky add to cart button' })) as any;
  p.configuration = { historyLength: 0 };
  const r = await rpc(h.url, token, 'SendMessage', p);
  assert.equal(r.body.result.task.status.state, 'TASK_STATE_WORKING');
  assert.equal(r.body.result.task.metadata.builder.open, null);
});
