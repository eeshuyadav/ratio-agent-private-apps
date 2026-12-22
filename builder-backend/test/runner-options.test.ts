import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { SessionStore } from '@anthropic-ai/claude-agent-sdk';
import path from 'node:path';
import { buildChildEnv, tmpDirFor } from '../src/runner/childEnv.ts';
import { buildOptions } from '../src/runner/options.ts';
import { SKILL_NAMES, SKILL_TOOL_RULE } from '../src/runner/protocol.ts';
import { runnerSpec } from './support/runnerSpec.ts';

const store: SessionStore = { append: async () => undefined, load: async () => null };
const parentEnv = {
  PATH: '/usr/bin',
  HOME: '/home/user',
  ANTHROPIC_API_KEY: 'sk-ant-real',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-real',
  BUILDER_SESSION_TOKEN: 'session',
  AWS_SECRET_ACCESS_KEY: 'aws',
  E2B_API_KEY: 'e2b',
};

test('options use dontAsk with an explicit allow list, never bypass', () => {
  const o = buildOptions(runnerSpec(), { abort: new AbortController(), sessionStore: store, onDeny: () => undefined, parentEnv });
  assert.equal(o.permissionMode, 'dontAsk');
  assert.equal(o.allowDangerouslySkipPermissions, undefined);
  assert.deepEqual(o.allowedTools, ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'Skill', 'TodoWrite', 'mcp__builder__emit_message', 'mcp__builder__record_memory', 'mcp__builder__request_provisioning', 'mcp__builder__run_checks']);
  assert.deepEqual(o.tools, ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'Skill', 'TodoWrite']);
  for (const t of ['WebFetch', 'WebSearch', 'Task']) assert.ok(o.disallowedTools?.includes(t));
  assert.deepEqual(o.skills, [...SKILL_NAMES]);
  assert.equal(o.strictMcpConfig, true);
  assert.deepEqual(o.settingSources, ['project']);
  assert.deepEqual(o.systemPrompt, { type: 'preset', preset: 'claude_code', append: `You are the Ratio builder.\n${SKILL_TOOL_RULE}`, excludeDynamicSections: true });
  assert.deepEqual(o.mcpServers, { builder: { type: 'http', url: 'http://127.0.0.1:9/builder/mcp', headers: { Authorization: 'Bearer mcp-token' } } });
  assert.equal(o.maxTurns, 40);
  assert.equal(o.maxBudgetUsd, 2);
  assert.equal(o.includePartialMessages, true);
  assert.equal(o.hooks?.PreToolUse?.length, 1);
});

test('the child env is an allow list: only the per-turn proxy token reaches the claude process', () => {
  const spec = runnerSpec();
  const env = buildChildEnv(parentEnv, spec);
  assert.equal(env.ANTHROPIC_AUTH_TOKEN, 'llm-token');
  assert.equal(env.ANTHROPIC_BASE_URL, 'https://cp.example.test/llm');
  assert.equal(env.CLAUDE_CONFIG_DIR, spec.configDir);
  assert.equal(env.PATH, '/usr/bin');
  for (const k of ['ANTHROPIC_API_KEY', 'CLAUDE_CODE_OAUTH_TOKEN', 'BUILDER_SESSION_TOKEN', 'AWS_SECRET_ACCESS_KEY', 'E2B_API_KEY']) assert.equal(env[k], undefined, k);
  const text = JSON.stringify(env);
  assert.ok(!text.includes('session-token') && !text.includes('mcp-token'));
  const o = buildOptions(spec, { abort: new AbortController(), sessionStore: store, onDeny: () => undefined, parentEnv });
  assert.deepEqual(o.env, env);
});

test('a first turn starts a session with sessionId, a later turn resumes it', () => {
  const first = buildOptions(runnerSpec(), { abort: new AbortController(), sessionStore: store, onDeny: () => undefined, parentEnv });
  assert.equal(first.sessionId, '11111111-1111-4111-8111-111111111111');
  assert.equal(first.resume, undefined);
  const base = runnerSpec();
  const later = buildOptions({ ...base, session: { ...base.session, resume: true } }, { abort: new AbortController(), sessionStore: store, onDeny: () => undefined, parentEnv });
  assert.equal(later.resume, '11111111-1111-4111-8111-111111111111');
  assert.equal(later.sessionId, undefined);
  assert.equal(later.sessionStore, store);
});

test('the child env points TMPDIR inside the workspace, never at the parent temp dir', () => {
  const spec = runnerSpec();
  const env = buildChildEnv({ ...parentEnv, TMPDIR: '/tmp' }, spec);
  assert.equal(env.TMPDIR, path.join(spec.fence.workspace, '.builder', 'tmp'));
  assert.equal(env.TMPDIR, tmpDirFor(spec));
});
