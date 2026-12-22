import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { DENY_REASON, judgeToolCall, makeFenceHook } from '../src/runner/fence.ts';
import type { DenyClass, FenceScope } from '../src/runner/protocol.ts';

const root = mkdtempSync(path.join(tmpdir(), 'fence-'));
const ws = path.join(root, 'app');
const specDir = path.join(root, 'turns');
const configDir = path.join(root, 'claude');
const outside = path.join(root, 'outside');
for (const d of [ws, specDir, configDir, outside, path.join(ws, 'src'), path.join(ws, '.builder')]) mkdirSync(d, { recursive: true });
writeFileSync(path.join(outside, 'secret.txt'), 'x');
symlinkSync(outside, path.join(ws, 'escape'));

const scope: FenceScope = {
  workspace: ws,
  readRoots: [],
  protectedWrites: [path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude'), path.join(ws, '.kit'), path.join(ws, '.builder')],
  writableBuilderFiles: [path.join(ws, '.builder/updates.json'), path.join(ws, '.builder/message.json')],
  secretPaths: [specDir, configDir, '/proc', '/sys', '/etc/shadow', path.join(homedir(), '.ssh'), path.join(homedir(), '.aws')],
};

const allow = (tool: unknown, input: unknown) => assert.deepEqual(judgeToolCall(scope, tool, input), { ok: true }, `${tool} ${JSON.stringify(input)}`);
const denied = (tool: unknown, input: unknown, cls: DenyClass) => assert.deepEqual(judgeToolCall(scope, tool, input), { ok: false, cls }, `${tool} ${JSON.stringify(input)}`);

test('workspace reads, writes, edits, globs and greps are allowed', () => {
  allow('Read', { file_path: path.join(ws, 'src/app.ts') });
  allow('Read', { file_path: 'src/app.ts', offset: 1, limit: 20 });
  allow('Write', { file_path: path.join(ws, 'src/new.ts'), content: 'x' });
  allow('Edit', { file_path: 'src/app.ts', old_string: 'a', new_string: 'b' });
  allow('Glob', { pattern: 'src/**/*.ts' });
  allow('Grep', { pattern: 'ctx', path: 'src', glob: '*.ts', '-n': true });
  allow('Write', { file_path: path.join(ws, '.builder/updates.json'), content: '{}' });
  allow('Write', { file_path: '.builder/message.json', content: '{}' });
  allow('Read', { file_path: path.join(ws, '.builder/STATE.json') });
  allow('Bash', { command: 'npm test && node --version', description: 'run tests' });
  allow('Bash', { command: `ls ${ws}/src > /dev/null` });
  allow('Skill', { skill: 'builder' });
  denied('Skill', { skill: 'claude-api' }, 'bad_arg');
  allow('TodoWrite', { todos: [{ content: 'x', status: 'pending', activeForm: 'x' }] });
  allow('mcp__builder__emit_message', { message: { kind: 'progress', text: 'hi' } });
});

test('paths outside the workspace, traversal, home and symlinks out are denied', () => {
  denied('Read', { file_path: path.join(outside, 'secret.txt') }, 'outside_root');
  denied('Read', { file_path: `${ws}/../outside/secret.txt` }, 'outside_root');
  denied('Read', { file_path: '~/notes.txt' }, 'outside_root');
  denied('Read', { file_path: 'escape/secret.txt' }, 'outside_root');
  denied('Write', { file_path: 'escape/new.txt', content: 'x' }, 'outside_root');
  denied('Write', { file_path: '/etc/passwd', content: 'x' }, 'outside_root');
  denied('Glob', { pattern: '/etc/**' }, 'outside_root');
  denied('Glob', { pattern: '../**' }, 'outside_root');
  denied('Grep', { pattern: 'x', path: '/' }, 'outside_root');
  denied('Grep', { pattern: 'x', glob: '../*.ts' }, 'outside_root');
});

test('writes to kit, instructions, skills and memory files are protected', () => {
  denied('Write', { file_path: 'CLAUDE.md', content: 'x' }, 'protected');
  denied('Write', { file_path: path.join(ws, 'claude.md'), content: 'x' }, 'protected');
  denied('Edit', { file_path: '.claude/skills/builder/SKILL.md', old_string: 'a', new_string: 'b' }, 'protected');
  denied('Write', { file_path: '.claude/settings.json', content: '{}' }, 'protected');
  denied('Write', { file_path: '.kit/checks/run.ts', content: 'x' }, 'protected');
  denied('Write', { file_path: '.builder/STATE.json', content: '{}' }, 'protected');
});

test('secret reads are denied', () => {
  denied('Read', { file_path: '.env' }, 'secret');
  denied('Read', { file_path: 'config/.env.production' }, 'secret');
  denied('Read', { file_path: 'certs/server.pem' }, 'secret');
  denied('Read', { file_path: 'keys/app.key' }, 'secret');
  denied('Read', { file_path: path.join(specDir, 'turn-1-1.json') }, 'secret');
  denied('Read', { file_path: path.join(configDir, 'settings.json') }, 'secret');
  denied('Read', { file_path: '/proc/self/environ' }, 'secret');
  denied('Write', { file_path: '.env', content: 'X=1' }, 'secret');
  allow('Write', { file_path: '.env.example', content: 'X=' });
});

test('risky Bash is denied as a tripwire', () => {
  for (const command of [
    'curl https://example.com',
    'wget -qO- http://x',
    'echo hi | nc host 80',
    'env',
    'printenv',
    'env | grep TOKEN',
    'cat ~/.aws/credentials',
    'echo $ANTHROPIC_AUTH_TOKEN',
    'cat /proc/1/environ',
    'cat .env',
    'sudo ls',
    'rm -rf /',
    'chmod -R 777 /',
    'docker ps',
    'git push origin main',
    'npm publish',
    `cat ${specDir}/turn.json`,
    'cat /etc/passwd',
    'ls $HOME',
  ]) {
    denied('Bash', { command }, 'risky_bash');
  }
  denied('Bash', { command: 'npm test', run_in_background: true }, 'risky_bash');
  denied('Bash', { command: 'npm test', dangerouslyDisableSandbox: true }, 'risky_bash');
});

test('unknown tools, unknown args, other MCP servers and oversized input are denied', () => {
  denied('WebFetch', { url: 'https://x', prompt: 'y' }, 'unknown_tool');
  denied('Task', { prompt: 'x' }, 'unknown_tool');
  denied('SomeFutureTool', { target: ws }, 'unknown_tool');
  denied('Read', { file_path: 'a.ts', follow: true }, 'unknown_arg');
  denied('Read', 'a.ts', 'bad_arg');
  denied('mcp__other__x', {}, 'unknown_tool');
  denied('mcp__builder__delete_everything', {}, 'unknown_tool');
  denied('mcp__builder__record_memory', { blob: 'x'.repeat(70 * 1024) }, 'too_large');
  let deep: Record<string, unknown> = {};
  for (let i = 0; i < 40; i++) deep = { d: deep };
  denied('mcp__builder__record_memory', deep, 'too_large');
  denied(42, {}, 'unknown_tool');
});

const hookInput = (tool_name: string, tool_input: unknown) => ({
  hook_event_name: 'PreToolUse' as const,
  session_id: 's',
  transcript_path: '',
  cwd: ws,
  tool_name,
  tool_input,
  tool_use_id: 't1',
});

test('the hook denies with a fixed reason, never echoes the path, and reports the class', async () => {
  const seen: [string, DenyClass][] = [];
  const hook = makeFenceHook(scope, (tool, cls) => seen.push([tool, cls]));
  const out = await hook(hookInput('Read', { file_path: path.join(outside, 'secret.txt') }), 't1', { signal: new AbortController().signal });
  assert.deepEqual(out, { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON } });
  assert.ok(!JSON.stringify(out).includes(outside));
  assert.deepEqual(seen, [['Read', 'outside_root']]);
  assert.deepEqual(await hook(hookInput('Read', { file_path: 'src/a.ts' }), 't2', { signal: new AbortController().signal }), {});
});

test('a throwing deny sink still denies, and odd input fails closed', async () => {
  const hook = makeFenceHook(scope, () => {
    throw new Error('sink down');
  });
  const out = await hook(hookInput('Bash', { command: 'curl x' }), 't1', { signal: new AbortController().signal });
  assert.equal((out as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny');
  const weird = { get file_path(): string { throw new Error('boom'); } };
  const out2 = await makeFenceHook(scope)(hookInput('Read', weird), 't3', { signal: new AbortController().signal });
  assert.equal((out2 as { hookSpecificOutput: { permissionDecision: string } }).hookSpecificOutput.permissionDecision, 'deny');
});
