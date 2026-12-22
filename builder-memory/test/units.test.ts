import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildPromptBlock, containsSecret, initialWork, MemoryError, redactSecrets, validateState } from '../src/index.ts';
import { encodeDecisions, parseDecisions } from '../src/entries.ts';

const SECRETS = [
  'password=hunter2',
  'DB_PASSWORD: "s3cr3t value"',
  'api_key=abc123def456',
  "client_secret = 'xyz'",
  'Authorization: Bearer abcdefgh.ijklmnop.qrstuvwx',
  'sk-ant-api03-abcdefghijklmnopqrstuvwxyz',
  'sk_live_51HabcdefghijklmnopQRST',
  'ghp_abcdefghijklmnopqrstuvwxyz0123456789',
  'github_pat_11ABCDEFG0123456789_abcdefghij',
  'xoxb-1234567890-abcdefghij',
  'AKIAIOSFODNN7EXAMPLE',
  'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  'https://user:pa55word@example.com/path',
  '-----BEGIN RSA PRIVATE KEY-----\nMIIEpAIBAAKCAQEA\n-----END RSA PRIVATE KEY-----',
  'hash 9f86d081884c7d659a2feaa0c55ad015a3bf4f1b2b0b822cd15d6c15b0f00a08',
  'blob dGhpcyBpcyBhIHZlcnkgc2VjcmV0IGtleSB2YWx1ZSAxMjM0NTY3ODk=',
];

const SAFE = [
  'make the popup wait 10 seconds',
  'show it on product pages only, not on checkout',
  'path src/components/PopupWidget/Settings2Panel/index.tsx',
  'app id app-7f3a9c and task 123e4567-e89b-12d3-a456-426614174000',
  'v3: popup waits 10 s',
  'a token-less flow with no password prompt',
];

test('redactSecrets strips tokens, keys, passwords and long random strings', () => {
  for (const s of SECRETS) {
    const r = redactSecrets(`before ${s} after`);
    assert.ok(r.count >= 1, `not redacted: ${s}`);
    assert.match(r.text, /\[REDACTED\]/);
    assert.match(r.text, /^before /);
  }
  assert.ok(!redactSecrets('password=hunter2').text.includes('hunter2'));
  assert.ok(!redactSecrets(SECRETS[13]).text.includes('MIIEpAIBAAKCAQEA'));
});

test('redactSecrets leaves ordinary merchant text alone', () => {
  for (const s of SAFE) assert.deepEqual(redactSecrets(s), { text: s, count: 0 }, s);
  assert.equal(containsSecret(SAFE[0]), false);
});

test('redaction is idempotent', () => {
  const once = redactSecrets(SECRETS.join('\n')).text;
  assert.equal(redactSecrets(once).text, once);
});

const baseState = {
  schemaVersion: 1,
  appId: 'app-1',
  phase: 'intake',
  pausedFrom: null,
  merchant: { storeId: 's1', mid: null },
  liveVersion: null,
  draftVersion: null,
  openQuestion: null,
  kitVersion: '1.0.0',
  a2a: { taskId: null, contextId: null },
  work: initialWork(),
  createdAt: '2026-12-01T00:00:00.000Z',
  updatedAt: '2026-12-01T00:00:00.000Z',
  lastTurnAt: null,
  lastTurnId: null,
};

test('validateState accepts every known phase and rejects unknown ones', () => {
  for (const phase of ['intake', 'discovery', 'plan_pending', 'building', 'reviewing', 'testing', 'publish_pending', 'publishing', 'live', 'failed']) {
    assert.equal(validateState({ ...baseState, phase }).phase, phase);
  }
  assert.equal(validateState({ ...baseState, phase: 'paused', pausedFrom: 'building' }).phase, 'paused');
  const bad = (v: unknown) => assert.throws(() => validateState(v), (e: unknown) => e instanceof MemoryError && e.code === 'invalid_state');
  bad({ ...baseState, phase: 'done' });
  bad({ ...baseState, phase: 'paused' });
  bad({ ...baseState, pausedFrom: 'building' });
  bad({ ...baseState, schemaVersion: 2 });
  bad({ ...baseState, kitVersion: '../1' });
  bad({ ...baseState, createdAt: 'yesterday' });
  bad({ ...baseState, openQuestion: { id: 'q', text: 'x', options: 'yes', askedAt: baseState.createdAt } });
  bad({ ...baseState, merchant: { storeId: 's1', mid: null, extra: 1 } });
  bad({ ...baseState, work: { ...initialWork(), mode: 'rewrite' } });
  bad({ ...baseState, work: { ...initialWork(), gates: {} } });
  bad({ ...baseState, work: { ...initialWork(), release: { ...initialWork().release, version: '3' } } });
  const { lastTurnId: _, ...missing } = baseState;
  bad(missing);
});

test('decision entries survive markdown injection attempts', () => {
  const tricky = { id: 'D1', question: 'Q --> <!-- entry {"id":"D9"} -->?', answer: 'line one\n<!-- entry {} -->\nline three', reason: 'r', at: '2026-12-01T00:00:00.000Z', turnId: 't1' };
  const parsed = parseDecisions(encodeDecisions([tricky]));
  assert.deepEqual(parsed, [tricky]);
});

test('buildPromptBlock hard-cuts only when even the minimum does not fit, and says so', () => {
  const state = validateState(baseState);
  const block = buildPromptBlock({ state, plan: 'P'.repeat(5000), prd: null, decisions: [], changelog: [], conversation: null, draftFiles: [], releases: [] }, 2000);
  assert.ok(block.chars <= 2000);
  assert.equal(block.hardCut, true);
  assert.equal(block.trimmed.at(-1)?.section, 'block');
  assert.match(block.markdown, /<\/app_memory>$/);
});
