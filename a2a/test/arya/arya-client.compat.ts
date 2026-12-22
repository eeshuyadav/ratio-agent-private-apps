import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';

const ARYA = `${process.env.ARYA_BE_DIR}/src`;
if (!process.env.ARYA_BE_DIR) throw new Error('set ARYA_BE_DIR to a checkout of arya-be');
const { A2aClient } = await import(`${ARYA}/a2a/a2a-client.ts`);
const { signKalpAssertion } = await import(`${ARYA}/kalp/kalp-auth.ts`);
const H = await import('../helpers.ts');

const STORE = H.STORE as string;
const USER = H.USER as string;

function meta(): Record<string, unknown> {
  return { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web', chatRef: 'c_compat', language: 'en' } };
}

function params(part: Record<string, unknown>, taskId?: string, messageId: string = randomUUID()): Record<string, unknown> {
  return { message: { messageId, role: 'ROLE_USER', parts: [part], ...(taskId ? { taskId } : {}), metadata: meta() }, configuration: { historyLength: 0, returnImmediately: true } };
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

async function drain(gen: AsyncGenerator<any>): Promise<any[]> {
  const out: any[] = [];
  for await (const ev of gen) out.push(ev);
  return out;
}

test('Arya A2aClient drives a full builder conversation', async () => {
  const h = await H.start({ claimPrefix: 'kalp' });
  try {
    const token = await aryaToken(h, ['app.build', 'app.read']);
    const client = new A2aClient({ baseUrl: h.url, isUrlAllowed: (u: URL) => u.hostname === '127.0.0.1', authHeaders: () => ({ Authorization: `Bearer ${token}` }) });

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

    const s1 = await drain(client.sendStreamingMessage(params({ data: { kind: 'answer', questionId: q.questionId, optionIds: ['all'] } }, taskId)));
    assert.equal(s1[0].type, 'bound');
    const end1 = s1[s1.length - 1];
    assert.equal(end1.type, 'end');
    console.log(`  answer stream ended as ${end1.end.kind}${end1.end.reason ? ` (${end1.end.reason})` : ''}, ${s1.filter((e) => e.type === 'status').length} status events`);
    task = await settle(client, taskId);
    const plan = dataOf(task, 'plan-');
    assert.equal(plan.kind, 'plan_card');

    const textApprove = await client.sendMessage(params({ text: 'approve' }, taskId));
    assert.equal(textApprove.ok, false);
    console.log(`  text "approve" failure: kind=${textApprove.failure.kind} providerCode=${textApprove.failure.providerCode}`);
    assert.equal(textApprove.failure.providerCode, 'approval_signature_required');

    const a1 = await client.sendMessage(params(H.approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), taskId));
    assert.ok(a1.ok, JSON.stringify(a1));
    task = await settle(client, taskId);
    const pub = dataOf(task, 'publish-');
    assert.equal(pub.kind, 'publish_card');
    assert.ok(dataOf(task, 'preview'));
    assert.ok(dataOf(task, 'test-report'));

    const s2 = await drain(client.sendStreamingMessage(params(H.approval(h.dash, pub.cardId, pub.versionHash, 'approve', h.clock.now), taskId)));
    const end2 = s2[s2.length - 1].end;
    console.log(`  publish stream ended as ${end2.kind} ${end2.reason ?? ""}`);
    assert.equal(end2.kind, 'task-terminal');
    assert.equal(end2.state, 'TASK_STATE_COMPLETED');
    const finalKinds = end2.artifacts.map((a: any) => a.parts[0].value.kind);
    assert.ok(finalKinds.includes('done') && finalKinds.includes('install_ready'), finalKinds.join(','));

    const replay = await client.sendMessage(params({ data: { kind: 'new_request', text: 'Show a free shipping banner' } }, undefined, firstId));
    assert.ok(replay.ok);
    assert.equal(replay.value.task.id, taskId);
    assert.equal(replay.value.task.metadata.builder.duplicate, true);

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
  } finally {
    await h.close();
  }
});
