import assert from 'node:assert/strict';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test } from 'node:test';
import { AppendConflictError, HttpSessionStore, SessionHttpError } from '../src/runner/httpSessionStore.ts';

type Handler = (route: string, body: Record<string, unknown>, res: ServerResponse) => unknown;

async function server(handler: Handler) {
  const calls: { route: string; body: Record<string, unknown>; auth: string | undefined; at: number }[] = [];
  let active = 0;
  let maxActive = 0;
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    active++;
    maxActive = Math.max(maxActive, active);
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const route = (req.url ?? '').split('/').pop() ?? '';
    const body = JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>;
    calls.push({ route, body, auth: req.headers.authorization, at: Date.now() });
    try {
      await handler(route, body, res);
    } finally {
      active--;
    }
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as AddressInfo).port}/builder/session`;
  return { url, calls, maxActive: () => maxActive, close: () => new Promise<void>((r) => srv.close(() => r())) };
}

const ok = (res: ServerResponse, body: unknown = {}) => res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
const key = { projectKey: 'p', sessionId: '11111111-1111-4111-8111-111111111111' };
const store = (url: string, extra: Record<string, unknown> = {}) =>
  new HttpSessionStore(url, 'tok', { turnAbort: new AbortController().signal, deadlineAt: Date.now() + 30_000, retryDelayMs: 5, ...extra });

test('appends carry 1..n sequence numbers in call order, one request at a time, with the bearer token', async () => {
  const s = await server(async (_r, _b, res) => {
    await new Promise((r) => setTimeout(r, 15));
    ok(res);
  });
  const st = store(s.url);
  await Promise.all([st.append(key, [{ type: 'user', uuid: 'a' }]), st.append(key, [{ type: 'assistant', uuid: 'b' }]), st.append(key, [{ type: 'user', uuid: 'c' }])]);
  await st.append(key, []);
  assert.deepEqual(s.calls.map((c) => c.body.appendSeq), [1, 2, 3]);
  assert.equal(new Set(s.calls.map((c) => c.body.appendId)).size, 3);
  assert.equal(s.maxActive(), 1);
  assert.ok(s.calls.every((c) => c.auth === 'Bearer tok' && c.route === 'append'));
  assert.deepEqual(s.calls[0]?.body.key, key);
  await s.close();
});

test('an SDK retry of the same entries array reuses appendId, seq and body', async () => {
  let n = 0;
  const s = await server((_r, _b, res) => {
    n++;
    if (n <= 3) res.writeHead(503).end();
    else ok(res);
  });
  const st = store(s.url);
  const entries = [{ type: 'user', uuid: 'x' }];
  await assert.rejects(st.append(key, entries), SessionHttpError);
  await st.append(key, entries);
  assert.equal(s.calls.length, 4);
  assert.equal(new Set(s.calls.map((c) => JSON.stringify(c.body))).size, 1);
  assert.equal(s.calls[0]?.body.appendSeq, 1);
  assert.equal(st.appendFailures, 1);
  await s.close();
});

test('5xx is retried with the same body, 409 is never retried, other 4xx are final', async () => {
  let n = 0;
  const s = await server((_r, body, res) => {
    n++;
    if (body.appendSeq === 1 && n === 1) return void res.writeHead(500).end();
    if (body.appendSeq === 2) return void res.writeHead(409).end();
    if (body.appendSeq === 3) return void res.writeHead(400).end();
    ok(res);
  });
  const st = store(s.url);
  await st.append(key, [{ type: 'user' }]);
  await assert.rejects(st.append(key, [{ type: 'user' }]), AppendConflictError);
  await assert.rejects(st.append(key, [{ type: 'user' }]), (e: unknown) => e instanceof SessionHttpError && e.status === 400);
  const bySeq = (q: number) => s.calls.filter((c) => c.body.appendSeq === q).length;
  assert.deepEqual([bySeq(1), bySeq(2), bySeq(3)], [2, 1, 1]);
  await s.close();
});

test('close drains, posts the expected count, and later appends throw', async () => {
  const s = await server(async (route, body, res) => {
    if (route === 'close') return ok(res, { complete: body.expectedAppends === 2, missing: [] });
    await new Promise((r) => setTimeout(r, 20));
    ok(res);
  });
  const st = store(s.url);
  void st.append(key, [{ type: 'user' }]);
  void st.append(key, [{ type: 'user' }]);
  const reply = await st.close(key.sessionId);
  assert.deepEqual(reply, { complete: true, missing: [] });
  const close = s.calls.find((c) => c.route === 'close');
  assert.deepEqual(close?.body, { sessionId: key.sessionId, expectedAppends: 2 });
  assert.equal(s.calls.filter((c) => c.route === 'append').length, 2);
  await assert.rejects(st.append(key, [{ type: 'user' }]), /closed/);
  await s.close();
});

test('load retries a fast 5xx failure and returns entries; 4xx is final; null for an unknown session', async () => {
  let n = 0;
  const s = await server((_r, body, res) => {
    n++;
    const sid = (body.key as { sessionId: string }).sessionId;
    if (sid === 'missing') return ok(res, { entries: null });
    if (sid === 'forbidden') return void res.writeHead(403).end();
    if (n === 1) return void res.writeHead(502).end();
    ok(res, { entries: [{ type: 'user', uuid: 'u1' }] });
  });
  const st = store(s.url);
  assert.deepEqual(await st.load(key), [{ type: 'user', uuid: 'u1' }]);
  assert.equal(s.calls.length, 2);
  assert.equal(await st.load({ projectKey: 'p', sessionId: 'missing' }), null);
  const before = s.calls.length;
  await assert.rejects(st.load({ projectKey: 'p', sessionId: 'forbidden' }), (e: unknown) => e instanceof SessionHttpError && e.status === 403);
  assert.equal(s.calls.length, before + 1);
  await s.close();
});

test('an aborted turn stops store calls at once', async () => {
  const s = await server(async (_r, _b, res) => {
    await new Promise((r) => setTimeout(r, 400));
    ok(res);
  });
  const ac = new AbortController();
  const st = store(s.url, { turnAbort: ac.signal });
  const p = st.append(key, [{ type: 'user' }]);
  setTimeout(() => ac.abort(), 20);
  const t = Date.now();
  await assert.rejects(p);
  assert.ok(Date.now() - t < 1000);
  await s.close();
});
