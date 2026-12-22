import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import type { Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { DEFAULT_MODELS, modelFor } from '../src/backend.ts';
import { loadKit } from '../src/kit.ts';
import { SqliteBuilderRepository } from '../src/repo.ts';
import { LiveSession, type PersistentQuery } from '../src/runner/live.ts';
import { prepareWorkspace } from '../src/runner/workspace.ts';
import { tgz } from '../src/tar.ts';
import { emitWithMemory, type LiveTurn } from '../src/turnRegistry.ts';
import { bakeKit, KIT_DIR, PLAN, QUESTION } from './harness.ts';
import { runnerSpec } from './support/runnerSpec.ts';

const tmp = (p: string) => mkdtempSync(path.join(tmpdir(), p));

test('the kit archive extracts with the system tar, long paths included, byte for byte', () => {
  const dir = tmp('tar-');
  try {
    const long = `${'a'.repeat(80)}/${'b'.repeat(80)}/file.md`;
    writeFileSync(path.join(dir, 'x.tgz'), tgz([{ path: 'k/one.txt', data: Buffer.from('one') }, { path: long, data: Buffer.from('deep') }]));
    execFileSync('tar', ['-xzf', path.join(dir, 'x.tgz'), '-C', dir]);
    assert.equal(readFileSync(path.join(dir, 'k/one.txt'), 'utf8'), 'one');
    assert.equal(readFileSync(path.join(dir, long), 'utf8'), 'deep');
    assert.throws(() => tgz([{ path: '../evil', data: Buffer.from('x') }]));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('prepareWorkspace writes the memory files, syncs CLAUDE.md and skills from the kit, and heals tampering', () => {
  const kit = loadKit(KIT_DIR);
  const root = tmp('ws-');
  try {
    const store = bakeKit(kit, path.join(root, 'store'));
    const kitRoot = path.join(root, 'kit');
    symlinkSync(path.join(store, kit.id, 'kit'), kitRoot);
    const spec = runnerSpec({ kit: { root: kitRoot, version: kit.id }, files: [{ path: '.builder/STATE.json', data: '{"a":1}' }, { path: '.builder/message.json', data: '' }] });
    const ws = spec.cwd;
    mkdirSync(path.join(ws, '.claude', 'skills', 'stale'), { recursive: true });
    writeFileSync(path.join(ws, '.claude', 'skills', 'stale', 'SKILL.md'), 'old');
    const first = prepareWorkspace(spec);
    assert.equal(first.written, 2);
    assert.ok(first.kitChanged > 5);
    assert.ok(readFileSync(path.join(ws, 'CLAUDE.md')).equals(readFileSync(path.join(KIT_DIR, 'AGENTS.md'))));
    assert.ok(readFileSync(path.join(ws, '.claude/skills/builder/SKILL.md')).equals(readFileSync(path.join(KIT_DIR, 'skills/builder/SKILL.md'))));
    assert.throws(() => lstatSync(path.join(ws, '.claude', 'skills', 'stale', 'SKILL.md')));
    assert.equal(prepareWorkspace(spec).kitChanged, 0);
    writeFileSync(path.join(ws, 'CLAUDE.md'), 'tampered');
    const outside = path.join(root, 'outside');
    mkdirSync(outside);
    rmSync(path.join(ws, '.builder'), { recursive: true, force: true });
    symlinkSync(outside, path.join(ws, '.builder'));
    assert.equal(prepareWorkspace(spec).kitChanged, 1);
    assert.ok(readFileSync(path.join(ws, 'CLAUDE.md')).equals(readFileSync(path.join(KIT_DIR, 'AGENTS.md'))));
    assert.ok(!lstatSync(path.join(ws, '.builder')).isSymbolicLink());
    assert.throws(() => lstatSync(path.join(outside, 'STATE.json')));
    assert.throws(() => prepareWorkspace({ ...spec, files: [{ path: '../escape.txt', data: 'x' }] }), /outside the workspace/);
    assert.throws(() => prepareWorkspace({ ...spec, kit: { root: kitRoot, version: 'ffffffffffffffff' } }), /not installed/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

function liveTurn(): LiveTurn {
  return { appId: 'a', taskId: 't', turnId: 'u', attempt: 1, scopes: ['emit_message', 'record_memory'], message: null, updates: { conversationSummary: 'earlier' }, provisioning: [], runChecks: async () => ({ ok: true, exitCode: 0, report: null }), onProvision: async () => 'p', onTool: () => undefined };
}

test('emit_message with memory applies both or neither', () => {
  const bad = liveTurn();
  assert.throws(() => emitWithMemory(bad, QUESTION, { state: { phase: 'paused' } }));
  assert.equal(bad.message, null);
  assert.deepEqual(bad.updates, { conversationSummary: 'earlier' });
  const badMsg = liveTurn();
  assert.throws(() => emitWithMemory(badMsg, { kind: 'question' }, { conversationSummary: 'new' }));
  assert.equal(badMsg.message, null);
  assert.deepEqual(badMsg.updates, { conversationSummary: 'earlier' });
  const good = liveTurn();
  const out = emitWithMemory(good, { ...PLAN, planHash: 'wrong' }, { plan: '# Plan', decisions: [{ question: 'q', answer: 'a', reason: 'r' }] });
  assert.equal(out.kind, 'plan_card');
  assert.equal((out as { planHash: string }).planHash, PLAN.planHash);
  assert.deepEqual(good.updates, { conversationSummary: 'earlier', plan: '# Plan', decisions: [{ question: 'q', answer: 'a', reason: 'r' }] });
  assert.throws(() => emitWithMemory(good, QUESTION, { conversationSummary: 'again' }), /already emitted/);
  assert.equal(good.updates.conversationSummary, 'earlier');
});

test('intake, discovery and plan turns use the fast model; build, test and debug the strongest; both configurable', () => {
  const answer = { kind: 'answer', questionId: 'q', optionIds: ['a'] } as never;
  const approval = { kind: 'approval', cardKind: 'plan_card', hash: 'h', decision: 'approve', verified: true } as never;
  const cont = { kind: 'continue' } as never;
  assert.equal(modelFor(DEFAULT_MODELS, 'intake', answer), 'claude-sonnet-5-5');
  assert.equal(modelFor(DEFAULT_MODELS, 'discovery', answer), 'claude-sonnet-5-5');
  assert.equal(modelFor(DEFAULT_MODELS, 'plan_pending', answer), 'claude-sonnet-5-5');
  assert.equal(modelFor(DEFAULT_MODELS, 'plan_pending', approval), 'claude-opus-5-5');
  for (const p of ['building', 'reviewing', 'testing', 'publish_pending', 'live']) assert.equal(modelFor(DEFAULT_MODELS, p, cont), 'claude-opus-5-5');
  assert.equal(modelFor({ ...DEFAULT_MODELS, smallPhases: ['intake'] }, 'discovery', answer), 'claude-opus-5-5');
  assert.equal(modelFor({ ...DEFAULT_MODELS, byPhase: { testing: 'claude-haiku-5-5' } }, 'testing', cont), 'claude-haiku-5-5');
});

test('an existing sandboxes table gains kit_version without losing rows', async () => {
  const dir = tmp('repo-');
  try {
    const file = path.join(dir, 'b.db');
    const db = new DatabaseSync(file);
    db.exec('CREATE TABLE sandboxes (app_id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, state TEXT NOT NULL, last_used_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO sandboxes VALUES (?, ?, ?, ?)').run('app_1', 'sbx_1', 'running', 1);
    db.close();
    const repo = new SqliteBuilderRepository(file);
    assert.deepEqual(await repo.getSandbox('app_1'), { appId: 'app_1', sandboxId: 'sbx_1', state: 'running', lastUsedAt: 1, kitVersion: null });
    await repo.putSandbox({ appId: 'app_1', sandboxId: 'sbx_1', state: 'paused', lastUsedAt: 2, kitVersion: 'abc' });
    assert.equal((await repo.getSandbox('app_1'))?.kitVersion, 'abc');
    repo.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

async function* one(text: string): AsyncIterable<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
}

test('the live session keeps one query open, rotates the turn tokens through its local proxy, and never hands them to the child', async () => {
  const seen: { path: string; auth: string; body: string }[] = [];
  const upstream = createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      seen.push({ path: req.url ?? '', auth: req.headers.authorization ?? '', body });
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: one\n\n');
      setTimeout(() => res.end('data: two\n\n'), 5);
    });
  });
  await new Promise<void>((r) => upstream.listen(0, '127.0.0.1', r));
  const up = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}`;
  let starts = 0;
  let childEnv: Record<string, string> = {};
  let interrupts = 0;
  let total = 0;
  let pendingInterrupt: (() => void) | null = null;
  const start = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }): PersistentQuery => {
    starts++;
    childEnv = p.options.env as Record<string, string>;
    const mcp = p.options.mcpServers?.builder as { url: string; headers: Record<string, string> };
    async function* gen(): AsyncGenerator<SDKMessage, void> {
      for await (const m of p.prompt) {
        const text = (m.message as { content: string }).content;
        if (text === 'hang') {
          await new Promise<void>((r) => {
            pendingInterrupt = r;
          });
          yield { type: 'result', subtype: 'error_during_execution', total_cost_usd: total, usage: {} } as unknown as SDKMessage;
          continue;
        }
        const llm = await fetch(`${childEnv.ANTHROPIC_BASE_URL}/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${childEnv.ANTHROPIC_AUTH_TOKEN}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
        const streamed = await llm.text();
        await fetch(mcp.url, { method: 'POST', headers: { ...mcp.headers, 'content-type': 'application/json' }, body: '{}' });
        yield { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: streamed }] } } as unknown as SDKMessage;
        total += 0.1;
        yield { type: 'result', subtype: 'success', total_cost_usd: total, usage: { input_tokens: 1 } } as unknown as SDKMessage;
      }
    }
    const g = gen() as unknown as PersistentQuery;
    g.interrupt = async () => {
      interrupts++;
      pendingInterrupt?.();
    };
    g.setModel = async () => undefined;
    return g;
  };
  const session = new LiveSession({ start, interruptGraceMs: 500 });
  const optionsFor = (n: number, abort = new AbortController()): Options => ({
    env: { ANTHROPIC_BASE_URL: `${up}/llm`, ANTHROPIC_AUTH_TOKEN: `llm-${n}` },
    mcpServers: { builder: { type: 'http', url: `${up}/builder/mcp`, headers: { Authorization: `Bearer mcp-${n}` } } },
    abortController: abort,
    model: 'claude-sonnet-5-5',
    maxBudgetUsd: 5,
  });
  const run = async (text: string, o: Options) => {
    const out: SDKMessage[] = [];
    for await (const m of session.queryFor()({ prompt: one(text), options: o })) out.push(m);
    return out;
  };
  try {
    const costs: number[] = [];
    for (const n of [1, 2, 3]) {
      const out = await run(`turn ${n}`, optionsFor(n));
      const r = out.at(-1) as unknown as { type: string; total_cost_usd: number };
      assert.equal(r.type, 'result');
      costs.push(Math.round(r.total_cost_usd * 100) / 100);
      assert.match(JSON.stringify(out[0]), /data: one\\n\\ndata: two/);
    }
    assert.equal(starts, 1);
    assert.deepEqual(costs, [0.1, 0.1, 0.1]);
    assert.deepEqual(seen.map((s) => [s.path, s.auth]), [
      ['/llm/v1/messages', 'Bearer llm-1'], ['/builder/mcp', 'Bearer mcp-1'],
      ['/llm/v1/messages', 'Bearer llm-2'], ['/builder/mcp', 'Bearer mcp-2'],
      ['/llm/v1/messages', 'Bearer llm-3'], ['/builder/mcp', 'Bearer mcp-3'],
    ]);
    assert.ok(!Object.values(childEnv).some((v) => /^llm-\d$/.test(v)));
    assert.equal(childEnv.ANTHROPIC_AUTH_TOKEN, session.localSecret);
    const idle = await fetch(`${session.proxyUrl}/llm/v1/messages`, { method: 'POST', headers: { authorization: `Bearer ${session.localSecret}` }, body: '{}' });
    assert.equal(idle.status, 503);
    const anon = await fetch(`${session.proxyUrl}/llm/v1/messages`, { method: 'POST', headers: { authorization: 'Bearer llm-3' }, body: '{}' });
    assert.equal(anon.status, 401);
    assert.ok(session.accepts(4.5));
    assert.ok(!session.accepts(4.8));
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    const cut = await run('hang', optionsFor(4, abort));
    assert.equal(interrupts, 1);
    assert.equal((cut.at(-1) as unknown as { subtype: string }).subtype, 'error_during_execution');
    assert.ok(!session.broken);
    assert.equal(session.turns, 4);
  } finally {
    await session.close();
    upstream.closeAllConnections();
    await new Promise<void>((r) => upstream.close(() => r()));
  }
});
