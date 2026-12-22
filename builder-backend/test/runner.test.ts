import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { FakeScript, Frame, TurnSpec } from '../src/runner/protocol.ts';
import { runTurn, validateSpec } from '../src/runner/runner.ts';
import { runnerSpec } from './support/runnerSpec.ts';

async function backend() {
  const appends: Record<string, unknown>[] = [];
  const toolCalls: { auth: string | undefined; args: unknown }[] = [];
  const srv = createServer(async (req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const body = chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : undefined;
    if (req.url?.startsWith('/builder/session/')) {
      const route = req.url.split('/').pop();
      if (route === 'append') appends.push(body);
      const reply = route === 'close' ? { complete: body.expectedAppends === appends.length, missing: [] } : route === 'load' ? { entries: null } : {};
      return void res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(reply));
    }
    if (req.url === '/builder/mcp') {
      const auth = req.headers.authorization;
      const server = new McpServer({ name: 'test', version: '0.0.0' });
      server.registerTool('emit_message', { description: 'emit', inputSchema: { message: z.record(z.string(), z.unknown()) } }, async (args) => {
        toolCalls.push({ auth, args });
        return { content: [{ type: 'text', text: 'accepted' }] };
      });
      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      res.on('close', () => {
        void transport.close();
        void server.close();
      });
      await server.connect(transport);
      return transport.handleRequest(req, res, body);
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${(srv.address() as AddressInfo).port}`;
  return { base, appends, toolCalls, close: () => new Promise<void>((r) => {
      srv.close(() => r());
      srv.closeAllConnections();
    }) };
}

function withScript(spec: TurnSpec, script: FakeScript): TurnSpec {
  const file = path.join(path.dirname(spec.cwd), 'fake-script.json');
  writeFileSync(file, JSON.stringify(script));
  return { ...spec, fake: { scriptPath: file } };
}

async function run(spec: TurnSpec) {
  const lines: string[] = [];
  const out = await runTurn(spec, { stdout: (l) => lines.push(l), env: {}, abortGraceMs: 500 });
  const frames = lines.map((l) => JSON.parse(l) as Frame);
  return { out, frames, kinds: frames.map((f) => f.t) };
}

test('a scripted turn streams start, delta, tool, fence and exactly one result', async () => {
  const b = await backend();
  const base = runnerSpec();
  const spec = withScript(
    { ...base, session: { ...base.session, url: `${b.base}/builder/session` }, mcp: { url: `${b.base}/builder/mcp`, token: 'mcp-token' } },
    {
      steps: [
        { op: 'text', text: 'Reading memory' },
        { op: 'append', entries: [{ uuid: 'e1' }] },
        { op: 'builtin', name: 'Read', input: { file_path: '/etc/passwd' } },
        { op: 'tool', name: 'emit_message', input: { message: { kind: 'progress', text: 'Working' } } },
        { op: 'cost', usd: 0.25, inputTokens: 1000, outputTokens: 200 },
      ],
    },
  );
  const { out, frames, kinds } = await run(spec);
  assert.equal(out.exitCode, 0);
  assert.equal(kinds[0], 'start');
  assert.deepEqual(kinds.filter((k) => k !== 'session' && k !== 'keepalive' && k !== 'step'), ['start', 'delta', 'tool', 'fence', 'tool', 'result']);
  assert.equal(kinds.filter((k) => k === 'result' || k === 'error').length, 1);
  const fence = frames.find((f) => f.t === 'fence');
  assert.deepEqual(fence && fence.t === 'fence' ? [fence.tool, fence.cls] : null, ['Read', 'outside_root']);
  const result = frames.at(-1);
  assert.ok(result?.t === 'result');
  assert.equal(result.result.usage.costUsd, 0.25);
  assert.equal(result.result.usage.inputTokens, 1000);
  assert.deepEqual(result.result.toolCalls, ['Read', 'mcp__builder__emit_message']);
  assert.deepEqual(result.result.sessionClose, { complete: true, missing: [] });
  assert.equal(b.appends.length, 1);
  assert.equal(b.toolCalls.length, 1);
  assert.equal(b.toolCalls[0]?.auth, 'Bearer mcp-token');
  assert.deepEqual(b.toolCalls[0]?.args, { message: { kind: 'progress', text: 'Working' } });
  const start = frames[0];
  assert.ok(start?.t === 'start' && start.fake === true && start.sdkVersion === '0.3.356');
  await b.close();
});

test('a sleep past the deadline gives one timeout error frame', async () => {
  const b = await backend();
  const base = runnerSpec();
  const spec = withScript({ ...base, deadlineAt: Date.now() + 150, session: { ...base.session, url: `${b.base}/builder/session` } }, { steps: [{ op: 'sleep', ms: 5000 }, { op: 'text', text: 'late' }] });
  const t = Date.now();
  const { out, frames, kinds } = await run(spec);
  assert.ok(Date.now() - t < 2000);
  assert.equal(out.exitCode, 1);
  assert.deepEqual(kinds.filter((k) => k === 'result' || k === 'error'), ['error']);
  const err = frames.at(-1);
  assert.ok(err?.t === 'error' && err.code === 'timeout');
  assert.ok(!kinds.includes('delta'));
  await b.close();
});

test('cost over maxBudgetUsd gives a budget error frame with usage', async () => {
  const b = await backend();
  const base = runnerSpec();
  const spec = withScript({ ...base, maxBudgetUsd: 1, session: { ...base.session, url: `${b.base}/builder/session` } }, { steps: [{ op: 'cost', usd: 0.6 }, { op: 'cost', usd: 0.6 }, { op: 'text', text: 'never' }] });
  const { out, frames } = await run(spec);
  assert.equal(out.exitCode, 1);
  const err = frames.at(-1);
  assert.ok(err?.t === 'error' && err.code === 'budget');
  assert.equal(err.usage?.costUsd, 1.2);
  assert.equal(frames.filter((f) => f.t === 'result' || f.t === 'error').length, 1);
  await b.close();
});

test('an external abort gives one aborted frame; max turns maps to max_turns', async () => {
  const b = await backend();
  const base = runnerSpec();
  const spec = withScript({ ...base, session: { ...base.session, url: `${b.base}/builder/session` } }, { steps: [{ op: 'sleep', ms: 5000 }] });
  const abort = new AbortController();
  const lines: string[] = [];
  setTimeout(() => abort.abort(), 50);
  const out = await runTurn(spec, { stdout: (l) => lines.push(l), env: {}, abort, abortGraceMs: 500 });
  assert.equal(out.exitCode, 1);
  assert.equal((out.terminal as { code?: string }).code, 'aborted');
  assert.equal(lines.map((l) => JSON.parse(l).t).filter((t) => t === 'error' || t === 'result').length, 1);
  const spec2 = withScript({ ...base, session: { ...base.session, url: `${b.base}/builder/session` } }, { steps: [{ op: 'result', subtype: 'error_max_turns' }] });
  const r2 = await run(spec2);
  const last = r2.frames.at(-1);
  assert.ok(last?.t === 'error' && last.code === 'max_turns');
  await b.close();
});

test('validateSpec refuses a spec with a missing token or wrong protocol', () => {
  const s = runnerSpec();
  assert.equal(validateSpec(JSON.parse(JSON.stringify(s))).turnId, 'turn-1');
  assert.throws(() => validateSpec({ ...s, protocol: 2 }), /protocol/);
  assert.throws(() => validateSpec({ ...s, mcp: { url: 'x', token: '' } }), /mcp/);
  assert.throws(() => validateSpec({ ...s, deadlineAt: 'soon' }), /deadlineAt/);
});
