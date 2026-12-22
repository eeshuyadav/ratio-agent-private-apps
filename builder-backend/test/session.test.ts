import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { sessionIdFor } from '../src/backend.ts';
import { CallbackServer } from '../src/callbackServer.ts';
import { SqliteBuilderRepository } from '../src/repo.ts';
import { TurnTokens } from '../src/tokens.ts';
import { TurnRegistry } from '../src/turnRegistry.ts';
import { SECRET } from './harness.ts';

async function setup(dbPath: string) {
  const repo = new SqliteBuilderRepository(dbPath);
  const tokens = new TurnTokens(SECRET);
  const server = new CallbackServer({ repo, tokens, registry: new TurnRegistry() });
  const url = await server.listen(0);
  const token = (app: string, sid: string, o: { turn?: string; attempt?: number; scopes?: string[]; ttlMs?: number } = {}) =>
    tokens.mint({ aud: 'session', app, task: 'task_1', turn: o.turn ?? 'turn-1', attempt: o.attempt ?? 1, scopes: o.scopes ?? ['load', 'append', 'close'], sid, ttlMs: o.ttlMs ?? 60_000 });
  const post = async (route: string, tok: string, body: unknown) => {
    const r = await fetch(`${url}/builder/session/${route}`, { method: 'POST', headers: { authorization: `Bearer ${tok}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    return { status: r.status, body: (await r.json()) as Record<string, unknown> };
  };
  return { repo, server, token, post, close: async () => { await server.close(); repo.close(); } };
}

const A = 'app_alpha';
const B = 'app_bravo';
const sidA = sessionIdFor(A, 'task_1');
const sidB = sessionIdFor(B, 'task_1');
const entry = (n: number) => ({ type: 'user', uuid: `u-${n}`, message: { content: `m${n}` } });

test('appends are idempotent by appendId and appendSeq; a different id on a used seq is a conflict', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sess-'));
  const s = await setup(path.join(dir, 'b.db'));
  try {
    const tok = s.token(A, sidA);
    const key = { projectKey: A, sessionId: sidA };
    assert.deepEqual((await s.post('append', tok, { key, entries: [entry(1), entry(2)], appendId: 'a1', appendSeq: 1 })).body, { ok: true, duplicate: false });
    assert.deepEqual((await s.post('append', tok, { key, entries: [entry(1), entry(2)], appendId: 'a1', appendSeq: 1 })).body, { ok: true, duplicate: true });
    assert.equal((await s.post('append', tok, { key, entries: [entry(9)], appendId: 'a-other', appendSeq: 1 })).status, 409);
    await s.post('append', tok, { key, entries: [entry(3)], appendId: 'a3', appendSeq: 3 });
    const loaded = await s.post('load', tok, { key });
    assert.deepEqual((loaded.body.entries as { uuid: string }[]).map((e) => e.uuid), ['u-1', 'u-2', 'u-3']);
    assert.deepEqual((await s.post('close', tok, { sessionId: sidA, expectedAppends: 3 })).body, { complete: false, missing: [2] });
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('tokens are scoped: app A cannot read app B, a wrong audience, scope, signature or an expired token is refused', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sess-'));
  const s = await setup(path.join(dir, 'b.db'));
  try {
    await s.post('append', s.token(B, sidB), { key: { projectKey: B, sessionId: sidB }, entries: [entry(1)], appendId: 'b1', appendSeq: 1 });
    const tokA = s.token(A, sidA);
    assert.equal((await s.post('load', tokA, { key: { projectKey: B, sessionId: sidB } })).status, 403);
    assert.equal((await s.post('append', tokA, { key: { projectKey: B, sessionId: sidB }, entries: [entry(2)], appendId: 'x', appendSeq: 1 })).status, 403);
    assert.equal((await s.post('load', tokA, { key: { projectKey: A, sessionId: sidA } })).body.entries, null);
    const forgedSidToken = s.token(A, sidB);
    assert.equal((await s.post('load', forgedSidToken, { key: { projectKey: B, sessionId: sidB } })).body.entries, null);
    const mcpTok = new TurnTokens(SECRET).mint({ aud: 'mcp', app: A, task: 't', turn: 't', attempt: 1, scopes: ['load'], sid: sidA, ttlMs: 60_000 });
    assert.equal((await s.post('load', mcpTok, { key: { projectKey: A, sessionId: sidA } })).status, 401);
    assert.equal((await s.post('append', s.token(A, sidA, { scopes: ['load'] }), { key: { projectKey: A, sessionId: sidA }, entries: [], appendId: 'z', appendSeq: 1 })).status, 403);
    const other = new TurnTokens('another-secret-'.padEnd(40, 'y')).mint({ aud: 'session', app: A, task: 't', turn: 't', attempt: 1, scopes: ['load'], sid: sidA, ttlMs: 60_000 });
    assert.equal((await s.post('load', other, { key: { projectKey: A, sessionId: sidA } })).status, 401);
    assert.equal((await s.post('load', s.token(A, sidA, { ttlMs: -1000 }), { key: { projectKey: A, sessionId: sidA } })).status, 401);
    assert.equal((await s.post('load', 'not-a-token', { key: { projectKey: A, sessionId: sidA } })).status, 401);
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a session resumes after a backend restart, and a later attempt appends after the earlier one', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'sess-'));
  const db = path.join(dir, 'b.db');
  const key = { projectKey: A, sessionId: sidA };
  let s = await setup(db);
  await s.post('append', s.token(A, sidA), { key, entries: [entry(1)], appendId: 'a1', appendSeq: 1 });
  await s.close();
  s = await setup(db);
  try {
    assert.equal(await s.repo.hasSession(A, sidA), true);
    const tok2 = s.token(A, sidA, { turn: 'turn-2' });
    assert.deepEqual(((await s.post('load', tok2, { key })).body.entries as { uuid: string }[]).map((e) => e.uuid), ['u-1']);
    assert.deepEqual((await s.post('append', tok2, { key, entries: [entry(2)], appendId: 'a2', appendSeq: 1 })).body, { ok: true, duplicate: false });
    assert.deepEqual(((await s.post('load', tok2, { key })).body.entries as { uuid: string }[]).map((e) => e.uuid), ['u-1', 'u-2']);
    assert.deepEqual((await s.post('close', tok2, { sessionId: sidA, expectedAppends: 1 })).body, { complete: true, missing: [] });
  } finally {
    await s.close();
    rmSync(dir, { recursive: true, force: true });
  }
});
