import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import type { BuilderBackend, BuilderContext, BuilderInput } from '../src/backend.ts';
import { parseSend, validateOutput } from '../src/contract.ts';
import { fingerprint } from '../src/engine.ts';
import { ERROR_MAP } from '../src/errors.ts';
import { answerText, approval, AUDIENCE, data, ISSUER, jwksServer, keyPair, message, openCard, rpc, rpcRaw, sse, start, STORE, type Harness, type SseFrame } from './helpers.ts';

const waiting = (t: any): boolean => t.status.state !== 'TASK_STATE_WORKING' && t.status.state !== 'TASK_STATE_SUBMITTED';
const err = (r: any): string => r.body.error?.data?.code;
const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

let h: Harness;
before(async () => {
  h = await start();
});
after(() => h.close());

async function waitJwt(hh: Harness, id: string, pred: (t: any) => boolean): Promise<any> {
  for (let i = 0; i < 200; i++) {
    await hh.srv.engine.idle();
    const r = await rpc(hh.url, await hh.jwt(), 'GetTask', { id, historyLength: 0 });
    if (r.body.result && pred(r.body.result)) return r.body.result;
    await sleep(5);
  }
  throw new Error('timed out');
}

async function newTask(hh: Harness, text = 'A free shipping banner'): Promise<{ id: string; task: any }> {
  const r = await rpc(hh.url, await hh.jwt(), 'SendMessage', message(data({ kind: 'new_request', text })));
  assert.ok(r.body.result, JSON.stringify(r.body));
  const id = r.body.result.task.id;
  return { id, task: await waitJwt(hh, id, waiting) };
}

test('per-call JWT: a fresh token per call works, with skills mapped from config when scope is absent', async () => {
  const sent = await rpc(h.url, await h.jwt(), 'SendMessage', message(data({ kind: 'new_request', text: 'A banner' })));
  assert.equal(sent.status, 200);
  assert.equal(sent.body.result.task.metadata.builder.storeId, STORE);
  const got = await rpc(h.url, await h.jwt(), 'GetTask', { id: sent.body.result.task.id, historyLength: 0 });
  assert.equal(got.body.result.id, sent.body.result.task.id);
  const viaMid = await rpc(h.url, await h.jwt({ sub: 'MID0001', store: STORE, mid: 'MID0001' }), 'ListTasks', { historyLength: 0 });
  assert.equal(viaMid.status, 200);
  const readOnly = await rpc(h.url, await h.jwt({ scope: 'app.read' }), 'SendMessage', message(data({ kind: 'new_request', text: 'x' })));
  assert.deepEqual([err(readOnly), readOnly.body.error.data.reason, readOnly.status], ['forbidden', 'scope', 403]);
});

test('per-call JWT: replayed jti, wrong aud, wrong iss, wrong sub, too long, unknown key and unknown scope are 401', async () => {
  const jwt = await h.jwt({ jti: 'jti-replay-000000001' });
  assert.equal((await rpc(h.url, jwt, 'ListTasks', { historyLength: 0 })).status, 200);
  const cases: Record<string, string> = {
    replay: jwt,
    wrongAud: await h.jwt({ aud: 'kalp' }),
    twoAud: await h.jwt({ aud: [AUDIENCE, 'kalp'] }),
    wrongIss: await h.jwt({ iss: 'someone' }),
    wrongSub: await h.jwt({ sub: 'store-0002', store: STORE }),
    noStore: await h.jwt({ store: null }),
    tooLong: await h.jwt({ ttl: 301 }),
    expired: await h.jwt({ iat: Math.floor(h.clock.now / 1000) - 400, ttl: 300 }),
    future: await h.jwt({ iat: Math.floor(h.clock.now / 1000) + 120 }),
    shortJti: await h.jwt({ jti: 'short' }),
    stranger: await h.jwt({ key: await keyPair() }),
    badScope: await h.jwt({ scope: 'app.publish' }),
  };
  for (const [name, token] of Object.entries(cases)) {
    const r = await rpc(h.url, token, 'ListTasks', { historyLength: 0 });
    assert.equal(r.status, 401, name);
    assert.equal(err(r), 'unauthorized', name);
    assert.equal(r.body.error.message, ERROR_MAP.unauthorized.message, name);
  }
  const res = await fetch(`${h.url}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', authorization: `Bearer ${await h.jwt()}` }, body: '{"jsonrpc":"2.0","id":1,"method":"ListTasks","params":{}}' });
  assert.equal(res.status, 200);
  const none = await fetch(`${h.url}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0' }, body: '{"jsonrpc":"2.0","id":1,"method":"ListTasks","params":{}}' });
  assert.equal(none.headers.get('www-authenticate'), 'Bearer');
});

test('per-call JWT: a spent jti stays spent across a restart', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'a2a-jti-'));
  try {
    const one = await start({ dbPath: join(dir, 'a2a.db') });
    const jwt = await one.jwt({ jti: 'jti-persist-00000001' });
    assert.equal((await rpc(one.url, jwt, 'ListTasks', { historyLength: 0 })).status, 200);
    await one.close();
    const two = await start({ dbPath: join(dir, 'a2a.db'), arya: one.arya, dash: one.dash });
    assert.equal((await rpc(two.url, jwt, 'ListTasks', { historyLength: 0 })).status, 401);
    await two.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('per-call JWT: keys come from a remote JWKS, and an unreachable JWKS is 503 with Retry-After', async () => {
  const arya = await keyPair();
  const jwks = await jwksServer([arya.jwk]);
  const remote = await start({ arya, serviceJwt: () => ({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: jwks.url, scopes: ['app.read'] }) });
  const down = await start({ arya, serviceJwt: () => ({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: 'http://127.0.0.1:1/.well-known/jwks.json', scopes: ['app.read'] }) });
  try {
    assert.equal((await rpc(remote.url, await remote.jwt(), 'ListTasks', { historyLength: 0 })).status, 200);
    assert.ok(jwks.hits() >= 1);
    const r = await rpc(down.url, await down.jwt(), 'ListTasks', { historyLength: 0 });
    assert.deepEqual([r.status, err(r), r.body.error.data.retryable, r.body.error.data.retryAfterSeconds], [503, 'unavailable', true, 5]);
    const raw = await rpcRaw(down.url, await down.jwt(), 'ListTasks', { historyLength: 0 });
    assert.equal(raw.headers.get('retry-after'), '5');
    await assert.rejects(start({ serviceJwt: () => ({ issuer: ISSUER, audience: AUDIENCE, jwksUrl: 'http://arya.example/jwks.json', scopes: [] }) }), /https/);
  } finally {
    await remote.close();
    await down.close();
    await jwks.close();
  }
});

test('client_credentials stays available behind config, and can be switched off', async () => {
  const both = await h.token(['app.read']);
  assert.equal((await rpc(h.url, both, 'ListTasks', { historyLength: 0 })).status, 200);
  const jwtOnly = await start({ clientCredentials: false });
  try {
    const tok = await fetch(`${jwtOnly.url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: 'grant_type=client_credentials' });
    assert.equal(tok.status, 400);
    assert.equal((await rpc(jwtOnly.url, both, 'ListTasks', {})).status, 401);
    const card = (await (await fetch(`${jwtOnly.url}/.well-known/agent-card.json`)).json()) as any;
    assert.deepEqual(Object.keys(card.securitySchemes), ['aryaJwt']);
    assert.equal(card.securitySchemes.aryaJwt.httpAuthSecurityScheme.scheme, 'Bearer');
  } finally {
    await jwtOnly.close();
  }
});

test('the store is re-checked on every request and every interval on an open stream', async () => {
  const allowed = new Set([STORE]);
  const s = await start({ server: { storeAllowed: (id: string) => allowed.has(id), storeCheckMs: 30 } });
  try {
    const { id } = await newTask(s);
    const stream = sse(s.url, await s.jwt(), 'SubscribeToTask', { id }, { until: () => false, timeoutMs: 2000 });
    await sleep(60);
    allowed.delete(STORE);
    const r = await stream;
    assert.equal(r.how, 'server');
    const refused = await rpc(s.url, await s.jwt(), 'GetTask', { id, historyLength: 0 });
    assert.deepEqual([refused.status, err(refused), refused.body.error.data.reason], [403, 'forbidden', 'store_unavailable']);
  } finally {
    await s.close();
  }
});

test('streams: every durable frame has an id, live steps have none, and the stream stays open across input-required', async () => {
  const { id, task } = await newTask(h, 'A countdown timer');
  const q = openCard(task);
  const seen: string[] = [];
  const r = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id }, {
    timeoutMs: 5000,
    onFrame: async (f: SseFrame) => {
      const res = f.body.result;
      if (res.task) {
        await rpc(h.url, await h.jwt(), 'SendMessage', message(data({ kind: 'answer', questionId: q.questionId, optionIds: ['all'] }), { taskId: id }));
        return;
      }
      if (res.artifactUpdate) seen.push(res.artifactUpdate.artifact.parts[0].data.kind);
      if (res.artifactUpdate?.artifact.name === 'plan_card') {
        const plan = res.artifactUpdate.artifact.parts[0].data;
        await rpc(h.url, await h.jwt(), 'SendMessage', message(approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), { taskId: id }));
      }
    },
    until: (res) => res.artifactUpdate?.artifact.name === 'publish_card',
  });
  assert.equal(r.how, 'until');
  assert.ok(r.frames.every((f) => (f.id !== null ? /^\d+$/.test(f.id) : Boolean(f.body.result.statusUpdate?.metadata?.builder?.step))), 'durable frames have a numeric id; only live steps have none');
  const ids = r.frames.filter((f) => f.id !== null).slice(1).map((f) => Number(f.id));
  assert.deepEqual(ids, [...ids].sort((a, b) => a - b));
  assert.equal(new Set(ids).size, ids.length);
  const inputRequired = r.events.filter((e) => e.result.statusUpdate?.status.state === 'TASK_STATE_INPUT_REQUIRED');
  assert.equal(inputRequired.length, 1, 'the plan wait passed through the open stream');
  assert.equal(inputRequired[0].result.statusUpdate.metadata.builder.waitingFor, 'approval');
  assert.ok(seen.includes('plan_card') && seen.includes('preview') && seen.includes('test_report'), seen.join(','));
});

test('streams: resume with Last-Event-ID or afterSeq, the header wins, and a terminal task replays as of the cursor', async () => {
  const { id } = await newTask(h, 'A size chart');
  const last = await h.srv.engine.repo.lastSeq(id);
  assert.ok(last >= 3);
  const cursor = 1;
  const expect = last - cursor;
  const byHeader = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id }, { headers: { 'last-event-id': String(cursor) }, until: (_r, f) => f.length === expect + 1 });
  assert.equal(byHeader.frames[0].id, String(cursor));
  assert.deepEqual(byHeader.frames.slice(1).map((f) => Number(f.id)), Array.from({ length: expect }, (_, i) => cursor + 1 + i));
  const byMeta = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id, metadata: { builder: { afterSeq: cursor } } }, { until: (_r, f) => f.length === expect + 1 });
  assert.deepEqual(byMeta.frames.map((f) => f.id), byHeader.frames.map((f) => f.id));
  const both = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id, metadata: { builder: { afterSeq: 0 } } }, { headers: { 'last-event-id': String(last - 1) }, until: (_r, f) => f.length === 2 });
  assert.deepEqual(both.frames.map((f) => f.id), [String(last - 1), String(last)]);
  const bad = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id }, { headers: { 'last-event-id': 'abc' } });
  assert.equal(bad.events[0].error.data.code, 'invalid_request');

  await rpc(h.url, await h.jwt(), 'CancelTask', { id });
  const ended = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id });
  assert.equal(ended.events[0].error.data.code, 'task_ended');
  const replay = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id }, { headers: { 'last-event-id': String(cursor) }, until: () => false });
  assert.equal(replay.how, 'server');
  assert.equal(replay.events[0].result.task.status.state, 'TASK_STATE_WORKING');
  assert.equal(replay.events[0].result.task.metadata.builder.snapshot, 'as-of-cursor');
  assert.equal(replay.events.at(-1).result.statusUpdate.status.state, 'TASK_STATE_CANCELED');
});

test('streams: closed at the lifetime, with no frame after it', async () => {
  const s = await start({ server: { streamLifetimeMs: 150, heartbeatMs: 20 } });
  try {
    const { id } = await newTask(s);
    const t0 = Date.now();
    const r = await sse(s.url, await s.jwt(), 'SubscribeToTask', { id }, { until: () => false, timeoutMs: 3000 });
    assert.equal(r.how, 'server');
    assert.ok(Date.now() - t0 < 2000);
    assert.equal(r.frames.length, 1);
    assert.ok(r.heartbeats >= 1);
  } finally {
    await s.close();
  }
});

test('streams: at most 3 open per store and app, then 429 too_many_streams with Retry-After', async () => {
  const { id } = await newTask(h, 'A popup');
  const open: AbortController[] = [];
  for (let i = 0; i < 3; i++) {
    const ctl = new AbortController();
    const res = await fetch(`${h.url}/a2a`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'a2a-version': '1.0', authorization: `Bearer ${await h.jwt()}` },
      body: JSON.stringify({ jsonrpc: '2.0', id: i, method: 'SubscribeToTask', params: { id } }),
      signal: ctl.signal,
    });
    assert.equal(res.status, 200);
    open.push(ctl);
  }
  const over = await rpcRaw(h.url, await h.jwt(), 'SubscribeToTask', { id }, { accept: 'text/event-stream' });
  assert.equal(over.status, 429);
  assert.equal(JSON.parse(over.text).error.data.code, 'too_many_streams');
  assert.equal(over.headers.get('retry-after'), '5');
  open.pop()?.abort();
  await sleep(50);
  const again = await sse(h.url, await h.jwt(), 'SubscribeToTask', { id });
  assert.ok(again.events[0].result.task);
  for (const c of open) c.abort();
});

class GateBackend implements BuilderBackend {
  readonly name = 'gate';
  release: () => void = () => undefined;
  private readonly gate = new Promise<void>((r) => {
    this.release = r;
  });
  async handle(input: BuilderInput): Promise<void> {
    if (input.kind === 'new_request') await this.gate;
  }
}

test('a blocking SendMessage returns the working task well inside the 15 s attempt timeout', async () => {
  const backend = new GateBackend();
  const s = await start({ backend });
  try {
    const p = message(data({ kind: 'new_request', text: 'A slow build' })) as any;
    p.configuration = { historyLength: 0 };
    const t0 = Date.now();
    const r = await rpc(s.url, await s.jwt(), 'SendMessage', p);
    const took = Date.now() - t0;
    assert.equal(r.body.result.task.status.state, 'TASK_STATE_WORKING');
    assert.ok(took < 15_000 && took < 2_000, `took ${took} ms`);
  } finally {
    backend.release();
    await s.close();
  }
});

test('errors use the -32050 envelope with fixed messages, never request text', async () => {
  const a = await rpc(h.url, await h.jwt(), 'SendMessage', { message: { messageId: 'm-1', role: 'ROLE_USER', parts: [] } });
  const b = await rpc(h.url, await h.jwt(), 'SendMessage', { surprise_field_with_text: true });
  for (const r of [a, b]) {
    assert.equal(r.body.error.code, -32050);
    assert.equal(r.body.error.message, ERROR_MAP.invalid_request.message);
    assert.deepEqual(Object.keys(r.body.error.data).sort(), ['code', 'retryable']);
  }
  const big = await fetch(`${h.url}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: 'x'.repeat(1024 * 1024 + 1) });
  assert.equal(big.status, 413);
  assert.equal(((await big.json()) as any).error.data.code, 'payload_too_large');
  for (const [code, row] of Object.entries(ERROR_MAP)) {
    if (row.http === 429 || row.http === 503) assert.ok(row.retryable && row.retryAfterSeconds, code);
    assert.ok(!/[{}]/.test(row.message), code);
  }
});

test('rate limits: writes and reads per store per minute, 429 with Retry-After, then the window resets', async () => {
  const s = await start({ limits: { writesPerMinute: 2, readsPerMinute: 3 } });
  try {
    for (let i = 0; i < 2; i++) assert.ok((await rpc(s.url, await s.jwt(), 'SendMessage', message(data({ kind: 'new_request', text: `w${i}` })))).body.result);
    const w = await rpcRaw(s.url, await s.jwt(), 'SendMessage', message(data({ kind: 'new_request', text: 'w3' })));
    const wb = JSON.parse(w.text);
    assert.deepEqual([w.status, wb.error.code, wb.error.data.code, wb.error.data.retryable], [429, -32050, 'rate_limited', true]);
    assert.equal(w.headers.get('retry-after'), '60');
    for (let i = 0; i < 3; i++) assert.equal((await rpc(s.url, await s.jwt(), 'ListTasks', { historyLength: 0 })).status, 200);
    const r = await rpc(s.url, await s.jwt(), 'ListTasks', { historyLength: 0 });
    assert.deepEqual([r.status, err(r)], [429, 'rate_limited']);
    const other = await rpc(s.url, await s.jwt({ sub: 'store-0002' }), 'ListTasks', { historyLength: 0 });
    assert.equal(other.status, 200);
    s.clock.now += 20_000;
    const later = await rpcRaw(s.url, await s.jwt(), 'ListTasks', { historyLength: 0 });
    assert.equal(later.headers.get('retry-after'), '40');
    s.clock.now += 41_000;
    assert.equal((await rpc(s.url, await s.jwt(), 'ListTasks', { historyLength: 0 })).status, 200);
  } finally {
    await s.close();
  }
});

test('overload answers 503 unavailable with Retry-After', async () => {
  let busy = false;
  const s = await start({ server: { overloaded: () => busy } });
  try {
    busy = true;
    const r = await rpcRaw(s.url, await s.jwt(), 'ListTasks', {});
    const b = JSON.parse(r.text);
    assert.deepEqual([r.status, b.error.data.code, b.error.data.reason], [503, 'unavailable', 'overloaded']);
    assert.equal(r.headers.get('retry-after'), '5');
    busy = false;
    assert.equal((await rpc(s.url, await s.jwt(), 'ListTasks', {})).status, 200);
  } finally {
    await s.close();
  }
});

test('idempotency: same body replays the first answer byte for byte with the current task, a different body conflicts', async () => {
  const params = message(data({ kind: 'new_request', text: 'A trust badge' }), { messageId: 'idem-jwt-0000001' });
  const first = await rpcRaw(h.url, await h.jwt(), 'SendMessage', params);
  const firstTask = JSON.parse(first.text).result.task;
  await waitJwt(h, firstTask.id, waiting);
  const traced = structuredClone(params) as any;
  traced.message.metadata.builder.traceparent = '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01';
  traced.configuration = { historyLength: 0 };
  const again = await rpcRaw(h.url, await h.jwt(), 'SendMessage', traced);
  assert.equal(answerText(again.text), answerText(first.text));
  const againTask = JSON.parse(again.text).result.task;
  assert.equal(againTask.id, firstTask.id);
  assert.equal(againTask.status.state, 'TASK_STATE_INPUT_REQUIRED');
  const changed = message(data({ kind: 'new_request', text: 'Something else' }), { messageId: 'idem-jwt-0000001' });
  assert.equal(err(await rpc(h.url, await h.jwt(), 'SendMessage', changed)), 'idempotency_conflict');
});

test('idempotency: a send still in flight blocks a retry for 60 s with in_progress, then the retry goes through', async () => {
  const repo = h.srv.engine.repo;
  const params = message(data({ kind: 'new_request', text: 'A store locator' }), { messageId: 'idem-pending-0001' });
  const engine = h.srv.engine as any;
  const realAccept = engine.accept.bind(engine);
  let unblock: () => void = () => undefined;
  const held = new Promise<void>((r) => {
    unblock = r;
  });
  engine.accept = async (...args: unknown[]) => {
    await held;
    return realAccept(...args);
  };
  const calls = h.backend.calls.length;
  const inFlight = rpc(h.url, await h.jwt(), 'SendMessage', params);
  await sleep(30);
  const busy = await rpcRaw(h.url, await h.jwt(), 'SendMessage', params);
  const bb = JSON.parse(busy.text);
  assert.deepEqual([bb.error.code, bb.error.data.code, bb.error.data.retryable, bb.error.data.retryAfterSeconds], [-32050, 'in_progress', true, 2]);
  assert.equal(busy.headers.get('retry-after'), '2');
  const other = message(data({ kind: 'new_request', text: 'Different' }), { messageId: 'idem-pending-0001' });
  assert.equal(err(await rpc(h.url, await h.jwt(), 'SendMessage', other)), 'idempotency_conflict');
  engine.accept = realAccept;
  unblock();
  const done = await inFlight;
  assert.ok(done.body.result);
  const replay = await rpc(h.url, await h.jwt(), 'SendMessage', params);
  assert.equal(replay.body.result.task.id, done.body.result.task.id);
  await h.srv.engine.idle();
  assert.equal(h.backend.calls.length, calls + 1);

  const crashed = message(data({ kind: 'new_request', text: 'A gift note' }), { messageId: 'idem-stale-000001' });
  const hash = fingerprint(parseSend(crashed, 'builder').message);
  assert.equal((await repo.claimIdempotency(ISSUER, STORE, 'idem-stale-000001', hash, h.clock.now, 0, 0)).claimed, true);
  assert.equal(err(await rpc(h.url, await h.jwt(), 'SendMessage', crashed)), 'in_progress');
  h.clock.now += 59_000;
  assert.equal(err(await rpc(h.url, await h.jwt(), 'SendMessage', crashed)), 'in_progress');
  h.clock.now += 2_000;
  const retried = await rpc(h.url, await h.jwt(), 'SendMessage', crashed);
  assert.ok(retried.body.result, JSON.stringify(retried.body));
  assert.equal((await repo.getIdempotency(ISSUER, STORE, 'idem-stale-000001'))?.state, 'sent');
});

class BudgetBackend implements BuilderBackend {
  readonly name = 'budget';
  readonly calls: string[] = [];
  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    this.calls.push(input.kind);
    if (input.kind === 'new_request') {
      await ctx.emit({ kind: 'progress', text: 'Building the app' });
      await ctx.emit({ kind: 'problem', code: 'budget_exceeded', what: 'I hit my limit for this task. The banner is built, tests are not run yet.', next: 'Say continue to keep going.', retrying: false, limit: 'budget' });
    } else if (input.kind === 'continue') {
      await ctx.emit({ kind: 'done', summary: 'Finished after continuing.', changes: ['Ran the tests'], version: null });
    }
  }
}

test('budget limit pauses the task waiting for continue instead of failing it', async () => {
  const backend = new BudgetBackend();
  const s = await start({ backend });
  try {
    const { id, task } = await newTask(s);
    assert.equal(task.status.state, 'TASK_STATE_INPUT_REQUIRED');
    assert.equal(task.metadata.builder.waitingFor, 'continue');
    assert.equal(task.metadata.builder.open.kind, 'continue');
    assert.equal(task.status.message.parts[0].data.limit, 'budget');
    const approve = await rpc(s.url, await s.jwt(), 'SendMessage', message(approval(s.dash, task.metadata.builder.open.id, 'a'.repeat(64), 'approve', s.clock.now), { taskId: id }));
    assert.equal(err(approve), 'card_closed');
    const answer = await rpc(s.url, await s.jwt(), 'SendMessage', message(data({ kind: 'answer', questionId: task.metadata.builder.open.id, optionIds: ['x'] }), { taskId: id }));
    assert.equal(err(answer), 'question_closed');
    const go = await rpc(s.url, await s.jwt(), 'SendMessage', message({ text: 'continue' }, { taskId: id }));
    assert.equal(go.body.result.task.status.state, 'TASK_STATE_WORKING');
    const done = await waitJwt(s, id, waiting);
    assert.equal(done.status.state, 'TASK_STATE_COMPLETED');
    assert.deepEqual(backend.calls, ['new_request', 'continue']);
    assert.throws(() => validateOutput({ kind: 'problem', code: 'budget_exceeded', what: 'x', next: 'y', retrying: true, limit: 'budget' }), /retrying/);
    assert.throws(() => validateOutput({ kind: 'problem', code: 'budget_exceeded', what: 'x', next: 'y', retrying: false, limit: 'time' }), /limit/);
    assert.throws(() => validateOutput({ kind: 'problem', code: 'timeout', what: 'x', next: 'y', retrying: false, limit: 'budget' }), /budget_exceeded/);
  } finally {
    await s.close();
  }
});

test('a relayed text "yes" never approves the publish gate under per-call JWT either', async () => {
  const { id, task } = await newTask(h, 'A sale countdown');
  await rpc(h.url, await h.jwt(), 'SendMessage', message(data({ kind: 'answer', questionId: openCard(task).questionId, optionIds: ['all'] }), { taskId: id }));
  const plan = openCard(await waitJwt(h, id, waiting));
  await rpc(h.url, await h.jwt(), 'SendMessage', message(approval(h.dash, plan.cardId, plan.planHash, 'approve', h.clock.now), { taskId: id }));
  const atPublish = await waitJwt(h, id, waiting);
  assert.equal(openCard(atPublish).kind, 'publish_card');
  for (const text of ['yes', 'Yes, make the store live', 'approve', 'continue']) {
    const r = await rpc(h.url, await h.jwt(), 'SendMessage', message({ text }, { taskId: id }));
    assert.equal(err(r), 'approval_signature_required', text);
  }
  const still = await waitJwt(h, id, waiting);
  assert.equal(still.metadata.builder.open.kind, 'publish_card');
  assert.equal(still.metadata.builder.waitingFor, 'approval');
});
