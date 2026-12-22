import assert from 'node:assert/strict';
import { test } from 'node:test';
import { authorizeTurnToken, looksLikeTurnToken } from '../src/llmToken.ts';
import { TurnTokens } from '../src/tokens.ts';
import { SECRET } from './harness.ts';

const mint = (o: { aud?: 'llm' | 'mcp'; budgetUsd?: number; ttlMs?: number; scopes?: string[] } = {}) =>
  new TurnTokens(SECRET).mint({ aud: o.aud ?? 'llm', app: 'app_alpha', task: 'task_1', turn: 'turn-1', attempt: 1, scopes: o.scopes ?? ['messages'], budgetUsd: o.budgetUsd ?? 2, ttlMs: o.ttlMs ?? 60_000 });

test('the LLM proxy accepts a per-turn token, caps spend at its budget, and refuses other tokens', () => {
  const tok = mint();
  assert.equal(looksLikeTurnToken(tok), true);
  assert.equal(looksLikeTurnToken('cps_abc'), false);
  const ok = authorizeTurnToken(tok, SECRET, () => 0);
  assert.deepEqual(ok, { ok: true, projectId: 'builder:app_alpha:task_1:turn-1:1', capUsd: 2 });
  assert.deepEqual(authorizeTurnToken(tok, SECRET, () => 2.5), { ok: false, status: 403, error: 'turn budget reached' });
  assert.equal(authorizeTurnToken(mint({ aud: 'mcp' }), SECRET, () => 0).ok, false);
  assert.equal(authorizeTurnToken(mint({ ttlMs: -5000 }), SECRET, () => 0).ok, false);
  assert.equal(authorizeTurnToken(mint({ scopes: ['other'] }), SECRET, () => 0).ok, false);
  assert.equal(authorizeTurnToken(tok, undefined, () => 0).ok, false);
  assert.equal(authorizeTurnToken(tok, 'a-different-secret-'.padEnd(40, 'z'), () => 0).ok, false);
});
