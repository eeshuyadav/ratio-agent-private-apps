import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { SessionFileAuthError, sessionFileAuth } from '../src/auth.ts';

const dir = mkdtempSync(join(tmpdir(), 'devsess-'));
const write = (name: string, v: unknown) => {
  const p = join(dir, name);
  writeFileSync(p, JSON.stringify(v), { mode: 0o600 });
  return p;
};

test('missing session file asks to run dev-login', async () => {
  await assert.rejects(sessionFileAuth(join(dir, 'nope.json')), (e: Error) => e instanceof SessionFileAuthError && /dev-login/.test(e.message));
});

test('expired session is refused before any call', async () => {
  const p = write('old.json', { baseUrl: 'https://x', accessToken: 'tok-old', exp: 100 });
  await assert.rejects(sessionFileAuth(p, () => 1000), (e: Error) => /expired/.test(e.message));
});

test('valid session sends bearer and agency, never leaks the token', async () => {
  const p = write('ok.json', { baseUrl: 'https://api.example/v1', accessToken: 'tok-secret-123', exp: 5000, developerId: 'dev-1', agencyId: 'ag-1' });
  const a = await sessionFileAuth(p, () => 1000);
  assert.equal(a.baseUrl, 'https://api.example/v1');
  assert.deepEqual(await a.headers(), { authorization: 'Bearer tok-secret-123', 'x-agency-id': 'ag-1' });
  assert.equal(await a.developerId?.(), 'dev-1');
  assert.ok(!JSON.stringify(a).includes('tok-secret-123'));
  assert.ok(!JSON.stringify(a.toJSON()).includes('tok-secret-123'));
  await assert.rejects(a.onUnauthorized(0), (e: Error) => /dev-login/.test(e.message));
});
