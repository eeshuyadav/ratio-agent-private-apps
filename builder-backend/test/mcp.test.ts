import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { FsStorage } from '../../builder-memory/src/fsStorage.ts';
import { BuilderMemory } from '../../builder-memory/src/memory.ts';
import { CallbackServer } from '../src/callbackServer.ts';
import { SqliteBuilderRepository } from '../src/repo.ts';
import { MCP_TOOLS } from '../src/runner/protocol.ts';
import { TurnTokens } from '../src/tokens.ts';
import { type LiveTurn, TurnRegistry } from '../src/turnRegistry.ts';
import { PLAN, QUESTION, SECRET } from './harness.ts';

async function setup() {
  const dir = mkdtempSync(path.join(tmpdir(), 'mcp-'));
  const repo = new SqliteBuilderRepository(path.join(dir, 'b.db'));
  const tokens = new TurnTokens(SECRET);
  const registry = new TurnRegistry();
  const server = new CallbackServer({ repo, tokens, registry });
  const url = await server.listen(0);
  const live = (appId: string, turnId: string): LiveTurn => ({
    appId,
    taskId: 'task_1',
    turnId,
    attempt: 1,
    scopes: [...MCP_TOOLS],
    message: null,
    updates: {},
    provisioning: [],
    runChecks: async () => ({ ok: true, exitCode: 0, report: [] }),
    onProvision: async () => 'prov_1',
    onTool: () => undefined,
  });
  const token = (app: string, turn: string, o: { aud?: 'mcp' | 'session'; scopes?: string[] } = {}) =>
    tokens.mint({ aud: o.aud ?? 'mcp', app, task: 'task_1', turn, attempt: 1, scopes: o.scopes ?? [...MCP_TOOLS], ttlMs: 60_000 });
  const connect = async (tok: string) => {
    const c = new Client({ name: 'test', version: '0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(`${url}/builder/mcp`), { requestInit: { headers: { authorization: `Bearer ${tok}` } } }));
    return c;
  };
  return { dir, repo, registry, live, token, connect, url, close: async () => { await server.close(); repo.close(); rmSync(dir, { recursive: true, force: true }); } };
}

const text = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? '');

test('a bad token and a wrong-app token are refused before any tool runs', async () => {
  const s = await setup();
  try {
    s.registry.register(s.live('app_alpha', 'turn-1'));
    await assert.rejects(s.connect('garbage'));
    await assert.rejects(s.connect(s.token('app_bravo', 'turn-1')));
    await assert.rejects(s.connect(s.token('app_alpha', 'turn-1', { aud: 'session' })));
    await assert.rejects(s.connect(s.token('app_alpha', 'turn-404')));
    const raw = await fetch(`${s.url}/builder/mcp`, { method: 'POST', headers: { authorization: `Bearer ${s.token('app_bravo', 'turn-1')}`, 'content-type': 'application/json', accept: 'application/json, text/event-stream' }, body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }) });
    assert.equal(raw.status, 403);
    const ok = await s.connect(s.token('app_alpha', 'turn-1'));
    assert.deepEqual((await ok.listTools()).tools.map((t) => t.name).sort(), [...MCP_TOOLS].sort());
    await ok.close();
    const narrow = await s.connect(s.token('app_alpha', 'turn-1', { scopes: ['emit_message'] }));
    assert.deepEqual((await narrow.listTools()).tools.map((t) => t.name), ['emit_message']);
    await narrow.close();
  } finally {
    await s.close();
  }
});

test('emit_message validates against the contract and accepts exactly one message per turn', async () => {
  const s = await setup();
  try {
    const t = s.live('app_alpha', 'turn-1');
    s.registry.register(t);
    const c = await s.connect(s.token('app_alpha', 'turn-1'));
    const bad = await c.callTool({ name: 'emit_message', arguments: { message: { ...PLAN, planHash: 'f'.repeat(64) } } });
    assert.equal(bad.isError, true);
    assert.match(text(bad), /planHash/);
    const unknown = await c.callTool({ name: 'emit_message', arguments: { message: { kind: 'question', text: 'x' } } });
    assert.equal(unknown.isError, true);
    assert.equal(t.message, null);
    const good = await c.callTool({ name: 'emit_message', arguments: { message: QUESTION } });
    assert.equal(good.isError, undefined);
    assert.equal((t as LiveTurn).message?.kind, 'question');
    const second = await c.callTool({ name: 'emit_message', arguments: { message: { kind: 'progress', text: 'again' } } });
    assert.equal(second.isError, true);
    assert.match(text(second), /already emitted/);
    const prov = await c.callTool({ name: 'request_provisioning', arguments: { kind: 'database', reason: 'store settings' } });
    assert.deepEqual(JSON.parse(text(prov)), { pending: 'prov_1' });
    assert.equal(t.provisioning.length, 1);
    const badMem = await c.callTool({ name: 'record_memory', arguments: { updates: { state: { phase: 'paused' } } } });
    assert.equal(badMem.isError, true);
    const badKey = await c.callTool({ name: 'record_memory', arguments: { updates: { changelog: { version: '1.0.0', summary: 'x' } } } });
    assert.equal(badKey.isError, true);
    await c.close();
  } finally {
    await s.close();
  }
});

test('record_memory merges across calls and flows into builder-memory endTurn on the filesystem backend', async () => {
  const s = await setup();
  try {
    const t = s.live('app_alpha', 'turn-1');
    s.registry.register(t);
    const c = await s.connect(s.token('app_alpha', 'turn-1'));
    await c.callTool({ name: 'record_memory', arguments: { updates: { state: { phase: 'discovery' }, decisions: [{ question: 'Who?', answer: 'Returning shoppers', reason: 'r' }] } } });
    await c.callTool({ name: 'record_memory', arguments: { updates: { decisions: [{ question: 'When?', answer: 'Always', reason: 'r' }], conversationSummary: 'Banner app.' } } });
    await c.close();
    const storage = new FsStorage(path.join(s.dir, 'mem'));
    const mem = new BuilderMemory({ storage });
    await mem.createApp('app_alpha', { storeId: 'store-0001' }, '0.2.0');
    await mem.beginTurn('app_alpha', 'turn-1');
    const r = await mem.endTurn('app_alpha', 'turn-1', t.updates);
    assert.equal(r.state.phase, 'discovery');
    assert.equal(r.decisionIds.length, 2);
    const decisions = readFileSync(path.join(s.dir, 'mem/apps/app_alpha/.builder/DECISIONS.md'), 'utf8');
    assert.match(decisions, /Returning shoppers/);
    assert.match(decisions, /Always/);
    assert.match(readFileSync(path.join(s.dir, 'mem/apps/app_alpha/.builder/conversation.md'), 'utf8'), /Banner app/);
  } finally {
    await s.close();
  }
});
