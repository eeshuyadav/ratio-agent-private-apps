import assert from 'node:assert/strict';
import { test } from 'node:test';
import { ServiceAccountAuthError, keychainSecretSource } from '../src/auth.ts';

test('reads account and password from the keychain via security', async () => {
  const calls: string[][] = [];
  const run = async (_cmd: string, args: readonly string[]) => {
    calls.push([...args]);
    if (args.includes('-w')) return { code: 0, stdout: 'pw-123\n' };
    return { code: 0, stdout: 'keychain: "login"\n    "acct"<blob>="dev@example.com"\n    "svce"<blob>="ratio-builder-dev-portal"\n' };
  };
  const login = await keychainSecretSource('ratio-builder-dev-portal', run).getDeveloperLogin();
  assert.deepEqual(login, { email: 'dev@example.com', password: 'pw-123' });
  assert.deepEqual(calls[1], ['find-generic-password', '-s', 'ratio-builder-dev-portal', '-a', 'dev@example.com', '-w']);
});

test('missing keychain item gives a typed error pointing at dev-credentials', async () => {
  const run = async () => ({ code: 44, stdout: '' });
  await assert.rejects(keychainSecretSource('svc', run).getDeveloperLogin(), (e: Error) => e instanceof ServiceAccountAuthError && /dev-credentials/.test(e.message));
});
