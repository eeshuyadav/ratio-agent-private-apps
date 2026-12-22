import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const ARYA = `${process.env.ARYA_BE_DIR}/src`;
if (!process.env.ARYA_BE_DIR) throw new Error('set ARYA_BE_DIR to a checkout of arya-be');
const { A2aClient } = await import(`${ARYA}/a2a/a2a-client.ts`);
const { signKalpAssertion } = await import(`${ARYA}/kalp/kalp-auth.ts`);
const { ServiceJwtCallerAuth } = await import(`${ARYA}/kalp/facade/kalp-caller-auth.ts`);
const H = await import('../helpers.ts');

let STORE = H.STORE as string;
const MID = 'STORE0001';
const USER = H.USER as string;

function meta(): Record<string, unknown> {
  return { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web', chatRef: 'c_compat', language: 'en' } };
}

function params(part: Record<string, unknown>, taskId?: string, messageId: string = randomUUID()): Record<string, unknown> {
  return { message: { messageId, role: 'ROLE_USER', parts: [part], ...(taskId ? { taskId } : {}), metadata: meta() }, configuration: { historyLength: 0, returnImmediately: true } };
}

function perCallAuth(h: any): () => Readonly<Record<string, string>> {
  const auth = new ServiceJwtCallerAuth(() => ({ ok: true, kid: h.arya.kid, key: h.arya.privateKey }), { issuer: H.ISSUER, audience: H.AUDIENCE, ttlSeconds: 120 }, { now: () => h.clock.now });
  return () => auth.headersFor(MID);
}

async function aryaToken(h: any, scopes: string[]): Promise<string> {
  const tokenUrl = `${h.url}/oauth/token`;
  const assertion = signKalpAssertion({
    clientId: H.CLIENT_ID,
    kid: h.arya.kid,
    audience: tokenUrl,
    key: h.arya.privateKey,
    nowMs: h.clock.now,
    ttlSeconds: 300,
    jti: randomUUID(),
    scopes,
    storeId: STORE,
    userId: USER,
  });
  const body = new URLSearchParams({ grant_type: 'client_credentials', client_assertion_type: 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer', client_assertion: assertion, scope: scopes.join(' ') }).toString();
  const res = await fetch(tokenUrl, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' }, body, redirect: 'manual' });
  const json = (await res.json()) as Record<string, unknown>;
  assert.equal(res.status, 200, JSON.stringify(json));
  const granted = new Set(String(json.scope).split(' '));
  assert.ok(scopes.every((s) => granted.has(s)), 'Arya refuses a narrower grant');
  return json.access_token as string;
}

const dataOf = (task: any, prefix: string): any => task.artifacts.find((a: any) => a.artifactId.startsWith(prefix))?.parts[0]?.value;

async function settle(client: any, id: string): Promise<any> {
  for (let i = 0; i < 200; i++) {
    const r = await client.getTask(id);
    assert.ok(r.ok, JSON.stringify(r));
    if (r.value.state !== 'TASK_STATE_WORKING' && r.value.state !== 'TASK_STATE_SUBMITTED') return r.value;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('not settled');
}

async function drain(gen: AsyncGenerator<any>, stopAt?: string): Promise<any[]> {
  const out: any[] = [];
  for await (const ev of gen) {
    out.push(ev);
    if (stopAt && ev.type === 'status' && ev.state === stopAt) break;
  }
  return out;
}

test('Arya A2aClient drives a full builder conversation with per-call service JWTs', async () => {
  STORE = MID;
  const h = await H.start({ claimPrefix: 'kalp' });
  try {
    const client = new A2aClient({ baseUrl: h.url, isUrlAllowed: (u: URL) => u.hostname === '127.0.0.1', authHeaders: perCallAuth(h) });

    const card = await client.loadCard();
    assert.ok(card.ok, JSON.stringify(card));
    assert.equal(card.value.url, `${h.url}/a2a`);

    const firstId = randomUUID();
    const sent = await client.sendMessage(params({ data: { kind: 'new_request', text: 'Show a free shipping banner' } }, undefined, firstId));
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.equal(sent.value.variant, 'task');
    const taskId = sent.value.task.id;
    assert.equal(sent.value.task.state, 'TASK_STATE_SUBMITTED');

    let task = await settle(client, taskId);
    assert.equal(task.state, 'TASK_STATE_INPUT_REQUIRED');
    const q = dataOf(task, 'question-');
    assert.equal(q.kind, 'question');

    const s1 = await drain(client.sendStreamingMessage(params({ data: { kind: 'answer', questionId: q.questionId, optionIds: ['all'] } }, taskId)), 'TASK_STATE_INPUT_REQUIRED');
    assert.equal(s1[0].type, 'bound');
    const last1 = s1[s1.length - 1];
    assert.deepEqual([last1.type, last1.state], ['status', 'TASK_STATE_INPUT_REQUIRED'], JSON.stringify(last1));
    assert.ok(!s1.some((e) => e.type === 'end' || e.type === 'failed'), 'the stream stays open at input-required');
    console.log(`  answer stream still open at input-required after ${s1.filter((e) => e.type === 'status').length} status events; client hung up`);
    task = await settle(client, taskId);
    const plan = dataOf(task, 'plan-');
    assert.equal(plan.kind, 'plan_card');

    const textApprove = await client.sendMessage(params({ text: 'approve' }, taskId));
    assert.equal(textApprove.ok, false);
    console.log(`  text "approve" failure: kind=${textApprove.failure.kind} providerCode=${textApprove.failure.providerCode}`);
    assert.equal(textApprove.failure.providerCode, 'approval_signature_required');

    const a1 = await client.sendMessage(params(H.approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now, STORE), taskId));
    assert.ok(a1.ok, JSON.stringify(a1));
    task = await settle(client, taskId);
    const pub = dataOf(task, 'publish-');
    assert.equal(pub.kind, 'publish_card');
    assert.ok(dataOf(task, 'preview'));
    assert.ok(dataOf(task, 'test-report'));

    const s2 = await drain(client.sendStreamingMessage(params(H.approval(h.dash, pub.cardId, pub.versionHash, 'approve', h.clock.now, STORE), taskId)));
    const end2 = s2[s2.length - 1].end;
    console.log(`  publish stream ended as ${end2.kind} ${end2.reason ?? ""}`);
    assert.equal(end2.kind, 'task-terminal');
    assert.equal(end2.state, 'TASK_STATE_COMPLETED');
    const finalKinds = end2.artifacts.map((a: any) => a.parts[0].value.kind);
    assert.ok(finalKinds.includes('done') && finalKinds.includes('install_ready'), finalKinds.join(','));

    const resumed = await drain(client.subscribeToTask(taskId, { resumeAfter: '0' }));
    const endR = resumed[resumed.length - 1].end;
    console.log(`  resume from 0 on the completed task ended as ${endR.kind} with ${endR.artifacts?.length ?? 0} artifacts`);
    assert.equal(resumed[0].task.metadata.builder.snapshot, 'as-of-cursor');
    assert.equal(endR.kind, 'task-terminal');
    assert.equal(endR.state, 'TASK_STATE_COMPLETED');
    assert.ok(endR.artifacts.some((a: any) => a.artifactId.startsWith('question-')));

    const replay = await client.sendMessage(params({ data: { kind: 'new_request', text: 'Show a free shipping banner' } }, undefined, firstId));
    assert.ok(replay.ok);
    assert.equal(replay.value.task.id, taskId);
    assert.equal(replay.value.task.state, 'TASK_STATE_COMPLETED');
    assert.deepEqual(replay.value.task.artifacts, sent.value.task.artifacts);
    assert.equal(sent.value.task.artifacts[0].artifactId, 'send-result');

    const list = await client.listTasks({ pageSize: 10 });
    assert.ok(list.ok, JSON.stringify(list));
    assert.ok(list.value.items.some((t: any) => t.id === taskId));

    const extra = await client.sendMessage(params({ data: { kind: 'new_request', text: 'Another app' } }));
    assert.ok(extra.ok);
    const canceled = await client.cancelTask(extra.value.task.id);
    assert.ok(canceled.ok, JSON.stringify(canceled));
    assert.equal(canceled.value.state, 'TASK_STATE_CANCELED');

    const missing = await client.getTask('task_missing');
    assert.equal(missing.ok, false);
    assert.equal(missing.failure.kind, 'typed');
    assert.equal(missing.failure.cause.error.kind, 'task-not-found');

    const tooLong = await client.sendMessage(params({ data: { kind: 'new_request', text: 'x'.repeat(4001) } }));
    assert.equal(tooLong.failure.providerCode, 'text_too_long');

    const ended = await client.sendMessage(params({ data: { kind: 'answer', questionId: 'q-audience', optionIds: ['all'] } }, extra.value.task.id));
    assert.equal(ended.ok, false);
    assert.deepEqual([ended.failure.providerCode, ended.failure.providerTaskId], ['task_ended', extra.value.task.id]);
  } finally {
    await h.close();
  }
});

test('Arya A2aClient still works over client_credentials, and sees 429 with Retry-After', async () => {
  STORE = H.STORE as string;
  const h = await H.start({ claimPrefix: 'kalp', limits: { writesPerMinute: 2 } });
  try {
    const token = await aryaToken(h, ['app.build', 'app.read']);
    const client = new A2aClient({ baseUrl: h.url, isUrlAllowed: (u: URL) => u.hostname === '127.0.0.1', authHeaders: () => ({ Authorization: `Bearer ${token}` }) });
    const sent = await client.sendMessage(params({ data: { kind: 'new_request', text: 'A banner' } }));
    assert.ok(sent.ok, JSON.stringify(sent));
    assert.ok((await client.listTasks({ pageSize: 10 })).ok);
    const typed = await client.sendMessage(params({ text: 'a plain reply' }, sent.value.task.id));
    assert.equal(typed.failure.providerCode, 'typed_part_required');
    const rl = await client.sendMessage(params({ data: { kind: 'new_request', text: 'Over the write limit' } }));
    assert.equal(rl.ok, false);
    console.log(`  write over the limit: kind=${rl.failure.kind} status=${rl.failure.status} providerCode=${rl.failure.providerCode} retryAfterMs=${rl.failure.retryAfterMs}`);
    assert.deepEqual([rl.failure.kind, rl.failure.status, rl.failure.providerCode], ['rejected', 429, 'rate_limited']);
    assert.ok(rl.failure.retryAfterMs > 0);
  } finally {
    await h.close();
  }
});

test('Arya A2aClient reads a stream with live step updates: steps are working statuses, never artifacts', async () => {
  STORE = MID;
  const labels = ['Thinking', 'Reading the plan', 'Editing src/handlers/settings.ts', 'Running checks'];
  const backend = {
    name: 'steps',
    async handle(input: any, ctx: any): Promise<void> {
      if (input.kind !== 'new_request') return;
      await new Promise((r) => setTimeout(r, 80));
      for (const label of labels) {
        ctx.progress?.({ at: new Date().toISOString(), kind: 'tool', label });
        await new Promise((r) => setTimeout(r, 40));
      }
      await ctx.emit({ kind: 'question', questionId: 'q1', text: 'Who is it for?', options: [{ id: 'a', label: 'Everyone' }, { id: 'b', label: 'New shoppers' }], allowFreeText: false, why: 'We need to know.' });
    },
  };
  const h = await H.start({ claimPrefix: 'kalp', backend, server: { stepIntervalMs: 10 } });
  try {
    const client = new A2aClient({ baseUrl: h.url, isUrlAllowed: (u: URL) => u.hostname === '127.0.0.1', authHeaders: perCallAuth(h) });
    const evs = await drain(client.sendStreamingMessage(params({ data: { kind: 'new_request', text: 'Show a banner' } })), 'TASK_STATE_INPUT_REQUIRED');
    assert.ok(!evs.some((e) => e.type === 'failed' || e.type === 'end'), JSON.stringify(evs.find((e) => e.type === 'failed' || e.type === 'end')));
    const working = evs.filter((e) => e.type === 'status' && e.state === 'TASK_STATE_WORKING').length;
    assert.ok(working >= labels.length, `saw ${working} working statuses`);
    const last = evs[evs.length - 1];
    assert.deepEqual([last.type, last.state], ['status', 'TASK_STATE_INPUT_REQUIRED']);
    const task = await settle(client, evs[0].taskId ?? (await client.listTasks({ pageSize: 1 })).value.items[0].id);
    assert.deepEqual(task.artifacts.map((a: any) => a.artifactId), ['question-q1']);
    console.log(`  Arya read ${working} working statuses (steps) and one question artifact`);
  } finally {
    await h.close();
  }
});
