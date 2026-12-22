import { mkdirSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { RUNNER_PROTOCOL, type TurnSpec } from '../../src/runner/protocol.ts';

export function runnerSpec(over: Partial<TurnSpec> = {}): TurnSpec {
  const root = mkdtempSync(path.join(tmpdir(), 'runner-'));
  const ws = path.join(root, 'app');
  const turns = path.join(root, 'turns');
  const configDir = path.join(root, 'claude', 'turn-1', '1');
  mkdirSync(ws, { recursive: true });
  mkdirSync(turns, { recursive: true });
  return {
    protocol: RUNNER_PROTOCOL,
    appId: 'app_test',
    taskId: 'task_1',
    turnId: 'turn-1',
    attempt: 1,
    cwd: ws,
    configDir,
    specPath: path.join(turns, 'turn-1-1.json'),
    prompt: 'hello',
    systemAppend: 'You are the Ratio builder.',
    model: 'claude-opus-5-5',
    maxTurns: 40,
    maxBudgetUsd: 2,
    maxToolCalls: 200,
    deadlineAt: Date.now() + 30_000,
    llm: { baseUrl: 'https://cp.example.test/llm', token: 'llm-token' },
    session: { url: 'http://127.0.0.1:9/builder/session', token: 'session-token', sessionId: '11111111-1111-4111-8111-111111111111', resume: false, projectKey: 'app_test' },
    mcp: { url: 'http://127.0.0.1:9/builder/mcp', token: 'mcp-token' },
    fence: {
      workspace: ws,
      readRoots: [],
      protectedWrites: [path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude'), path.join(ws, '.kit'), path.join(ws, '.builder')],
      writableBuilderFiles: [path.join(ws, '.builder/updates.json'), path.join(ws, '.builder/message.json')],
      secretPaths: [turns, path.join(root, 'claude'), '/proc', '/sys'],
    },
    ...over,
  };
}
