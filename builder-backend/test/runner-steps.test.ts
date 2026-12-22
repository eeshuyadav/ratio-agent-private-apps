import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commandClass, safeLabel, stepForTool, THINKING, workspacePath } from '../src/runner/steps.ts';

const WS = '/home/user/app';
const SECRET = 'sk-ant-api03-Zx9Qw8Er7Ty6Ui5Op4As3Df2';

test('tool events map to short human labels', () => {
  const cases: [string, Record<string, unknown>, string, string][] = [
    ['Read', { file_path: `${WS}/.builder/PLAN.md` }, 'read', 'Reading the plan'],
    ['Read', { file_path: `${WS}/.builder/STATE.json` }, 'read', 'Reading project notes'],
    ['Read', { file_path: 'src/handlers/settings.ts' }, 'read', 'Reading src/handlers/settings.ts'],
    ['Write', { file_path: `${WS}/src/handlers/settings.ts`, content: 'export const x = 1;' }, 'edit', 'Editing src/handlers/settings.ts'],
    ['Edit', { file_path: `${WS}/src/blocks/banner.tsx`, old_string: 'a', new_string: 'b' }, 'edit', 'Editing src/blocks/banner.tsx'],
    ['Edit', { file_path: `${WS}/.builder/DECISIONS.md` }, 'memory', 'Updating project notes'],
    ['Bash', { command: 'npm run check' }, 'run', 'Running checks'],
    ['Bash', { command: 'npx tsc --noEmit' }, 'run', 'Running checks'],
    ['Bash', { command: 'npm test -- --grep settings' }, 'run', 'Running tests'],
    ['Bash', { command: 'npm run build' }, 'run', 'Building the app'],
    ['Bash', { command: 'ls -la src' }, 'run', 'Running a command'],
    ['Glob', { pattern: '**/*.ts' }, 'read', 'Searching the code'],
    ['Grep', { pattern: 'TODO' }, 'read', 'Searching the code'],
    ['Skill', { skill: 'builder' }, 'skill', 'Using skill: builder'],
    ['Skill', { skill: 'evil; rm -rf /' }, 'skill', 'Using a skill'],
    ['TodoWrite', { todos: [] }, 'think', 'Planning the next steps'],
    ['mcp__builder__record_memory', { state: {} }, 'memory', 'Saving memory'],
    ['mcp__builder__request_provisioning', { kind: 'secret', reason: 'x' }, 'tool', 'Asking the backend to provision'],
    ['mcp__builder__run_checks', { mode: 'full' }, 'run', 'Running checks'],
    ['mcp__builder__emit_message', { message: { kind: 'progress', text: 'hi' } }, 'tool', 'Writing the reply'],
    ['SomethingNew', { x: 1 }, 'tool', 'Using a tool'],
  ];
  for (const [name, input, kind, label] of cases) assert.deepEqual(stepForTool(name, input, WS), { kind, label }, name);
  assert.deepEqual(THINKING, { kind: 'think', label: 'Thinking' });
});

test('labels never carry command arguments, file contents, env, or paths outside the workspace', () => {
  const inputs: [string, Record<string, unknown>][] = [
    ['Bash', { command: `curl -H "Authorization: Bearer ${SECRET}" https://api.example.com` }],
    ['Bash', { command: `ANTHROPIC_API_KEY=${SECRET} npm run check` }],
    ['Bash', { command: `echo ${SECRET} > .env && npm test` }],
    ['Write', { file_path: `${WS}/src/config.ts`, content: `export const key = "${SECRET}";` }],
    ['Edit', { file_path: `${WS}/src/a.ts`, old_string: 'x', new_string: SECRET }],
    ['Read', { file_path: '/etc/shadow' }],
    ['Read', { file_path: `${WS}/../../root/.aws/credentials` }],
    ['Read', { file_path: `${WS}/.env.local` }],
    ['Write', { file_path: `${WS}/certs/server.pem`, content: '-----BEGIN PRIVATE KEY-----' }],
    ['Write', { file_path: `${WS}/src/${SECRET}.ts`, content: 'x' }],
    ['Write', { file_path: `${WS}/src/token=abc123.ts`, content: 'x' }],
    ['Skill', { skill: SECRET }],
    ['mcp__builder__request_provisioning', { kind: 'secret', value: SECRET }],
  ];
  for (const [name, input] of inputs) {
    const s = stepForTool(name, input, WS);
    const text = JSON.stringify(s);
    assert.ok(!text.includes(SECRET), `${name}: ${text}`);
    assert.ok(!/BEGIN|Bearer|curl|echo|shadow|aws|credentials|\.env|\.pem|token=/i.test(s.label), `${name}: ${s.label}`);
    assert.ok(s.label.length <= 120);
  }
  assert.equal(stepForTool('Read', { file_path: '/etc/shadow' }, WS).label, 'Reading a reference file');
  assert.equal(stepForTool('Write', { file_path: `${WS}/.env.local`, content: 'A=1' }, WS).label, 'Editing a file');
});

test('redaction helpers: secret-looking labels fall back, long paths are trimmed, commands are only classed', () => {
  assert.equal(safeLabel('run', `Running ${SECRET}`), 'Running a command');
  assert.equal(safeLabel('edit', 'Editing\nsrc/a.ts\u0000'), 'Editing src/a.ts');
  assert.equal(safeLabel('read', 'x'.repeat(10) + ' ' + 'y'.repeat(20)).length <= 120, true);
  assert.equal(safeLabel('think', ''), 'Thinking');
  const deep = `${WS}/${'nested/'.repeat(20)}file.ts`;
  const p = workspacePath(deep, WS);
  assert.ok(p && p.length <= 80 && p.endsWith('file.ts') && p.startsWith('.../'), String(p));
  assert.equal(workspacePath(WS, WS), null);
  assert.equal(workspacePath(42, WS), null);
  assert.equal(commandClass(`npm run check -- ${SECRET}`), 'checks');
  assert.equal(commandClass(undefined), 'other');
});

test('runTurn emits a step frame per tool call and per model turn, and no frame carries the secret', async () => {
  const { runTurn } = await import('../src/runner/runner.ts');
  const { runnerSpec } = await import('./support/runnerSpec.ts');
  const spec = runnerSpec();
  const ws = spec.fence.workspace;
  const tool = (name: string, input: Record<string, unknown>) => ({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: `t_${name}`, name, input }] } });
  const messages = [
    { type: 'stream_event', event: { type: 'message_start', message: {} } },
    tool('Read', { file_path: `${ws}/.builder/PLAN.md` }),
    { type: 'stream_event', event: { type: 'message_start', message: {} } },
    tool('Write', { file_path: `${ws}/src/handlers/settings.ts`, content: `const k = "${SECRET}";` }),
    tool('Bash', { command: `TOKEN=${SECRET} npm run check` }),
    tool('mcp__builder__record_memory', { updates: { note: SECRET } }),
    tool('Skill', { skill: 'builder' }),
    tool('mcp__builder__emit_message', { message: { kind: 'progress', text: SECRET } }),
    { type: 'result', subtype: 'success', num_turns: 2, session_id: 's', total_cost_usd: 0, usage: {} },
  ];
  const lines: string[] = [];
  const out = await runTurn(spec, {
    stdout: (l) => lines.push(l),
    env: {},
    abortGraceMs: 200,
    fetchImpl: (async () => new Response(JSON.stringify({ complete: true, missing: [] }), { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch,
    query: async function* () {
      for (const m of messages) yield m as never;
    },
  });
  assert.equal(out.exitCode, 0, lines.join('\n'));
  const steps = lines.map((l) => JSON.parse(l)).filter((f) => f.t === 'step');
  assert.deepEqual(
    steps.map((f) => [f.kind, f.label]),
    [
      ['think', 'Thinking'],
      ['read', 'Reading the plan'],
      ['think', 'Thinking'],
      ['edit', 'Editing src/handlers/settings.ts'],
      ['run', 'Running checks'],
      ['memory', 'Saving memory'],
      ['skill', 'Using skill: builder'],
      ['tool', 'Writing the reply'],
    ],
  );
  for (const f of steps) assert.deepEqual(Object.keys(f).sort(), ['at', 'kind', 'label', 't']);
  assert.ok(!steps.some((f) => JSON.stringify(f).includes(SECRET)));
});
