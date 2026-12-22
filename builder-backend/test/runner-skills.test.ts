import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { test } from 'node:test';
import type { Options } from '@anthropic-ai/claude-agent-sdk';
import { buildUserMessage, SYSTEM_APPEND } from '../src/kit.ts';
import { fakeQuery } from '../src/runner/fakeQuery.ts';
import { judgeToolCall } from '../src/runner/fence.ts';
import { systemAppendFor } from '../src/runner/options.ts';
import { type FakeScript, type Frame, SKILL_NAMES, SKILL_TOOL_RULE } from '../src/runner/protocol.ts';
import { type QueryFn, runTurn } from '../src/runner/runner.ts';
import { runnerSpec } from './support/runnerSpec.ts';

async function sessionServer() {
  const srv = createServer((req, res) => {
    req.resume();
    req.on('end', () => {
      const route = req.url?.split('/').pop();
      const body = route === 'close' ? { complete: true, missing: [] } : route === 'load' ? { entries: null } : {};
      res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(body));
    });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(srv.address() as AddressInfo).port}/builder/session`,
    close: () => new Promise<void>((r) => {
      srv.close(() => r());
      srv.closeAllConnections();
    }),
  };
}

test('the real system append tells the agent to invoke skills through the Skill tool, with no volatile bytes', () => {
  assert.ok(SYSTEM_APPEND.includes(SKILL_TOOL_RULE));
  assert.match(SYSTEM_APPEND, /invoke it with the Skill tool/);
  assert.ok(!/Skills in \.claude\/skills/.test(SYSTEM_APPEND));
  for (const name of SKILL_NAMES) assert.ok(SKILL_TOOL_RULE.includes(name), name);
  assert.ok(!/\d{4}-\d{2}-\d{2}|[0-9a-f]{8}-[0-9a-f]{4}-/i.test(SYSTEM_APPEND));
  const a = systemAppendFor({ ...runnerSpec(), systemAppend: SYSTEM_APPEND });
  const b = systemAppendFor({ ...runnerSpec({ turnId: 'turn-9', attempt: 2 }), systemAppend: SYSTEM_APPEND });
  assert.equal(a, SYSTEM_APPEND);
  assert.equal(a, b);
});

test('a fake query sees the Skill tool rule in its options and prompt, and the fence allows only the 9 kit skills', async () => {
  const srv = await sessionServer();
  const base = runnerSpec();
  const prompt = buildUserMessage({ kind: 'new_request', text: 'a size chart' } as never, '<memory/>');
  const script: FakeScript = {
    steps: [
      { op: 'builtin', name: 'Skill', input: { skill: 'intake' } },
      { op: 'builtin', name: 'Skill', input: { skill: 'claude-api' } },
      { op: 'builtin', name: 'Bash', input: { command: 'cat .claude/skills/intake/SKILL.md' } },
    ],
  };
  const scriptPath = path.join(path.dirname(base.cwd), 'skills-script.json');
  writeFileSync(scriptPath, JSON.stringify(script));
  const seen: { options: Options; prompt: string }[] = [];
  const query: QueryFn = (p) => {
    const it = (async function* () {
      for await (const m of p.prompt) {
        const c = (m as { message?: { content?: unknown } }).message?.content;
        seen.push({ options: p.options, prompt: typeof c === 'string' ? c : '' });
        yield m;
        return;
      }
    })();
    return fakeQuery({ prompt: it, options: p.options, scriptPath });
  };
  const lines: string[] = [];
  await runTurn({ ...base, prompt, systemAppend: SYSTEM_APPEND, session: { ...base.session, url: srv.url } }, { query, stdout: (l) => lines.push(l), env: {}, abortGraceMs: 500 });
  await srv.close();
  const first = seen[0];
  assert.ok(first);
  const sp = first.options.systemPrompt as { type: string; append: string };
  assert.ok(sp.append.includes(SKILL_TOOL_RULE));
  assert.ok(first.options.tools && (first.options.tools as string[]).includes('Skill'));
  assert.ok(first.options.allowedTools?.includes('Skill'));
  assert.deepEqual(first.options.skills, [...SKILL_NAMES]);
  assert.equal(first.prompt, prompt);
  assert.match(prompt, /invoking the skill for this phase with the Skill tool/);
  const frames = lines.map((l) => JSON.parse(l) as Frame);
  const fences = frames.flatMap((f) => (f.t === 'fence' ? [[f.tool, f.cls]] : []));
  assert.deepEqual(fences, [
    ['Skill', 'bad_arg'],
    ['Bash', 'risky_bash'],
  ]);
  for (const name of SKILL_NAMES) assert.deepEqual(judgeToolCall(base.fence, 'Skill', { skill: name }), { ok: true }, name);
  for (const skill of ['claude-api', 'update-config', 'Intake', 'intake ', '../intake', '']) assert.equal(judgeToolCall(base.fence, 'Skill', { skill }).ok, false, skill);
  assert.equal(SKILL_NAMES.length, 9);
});
