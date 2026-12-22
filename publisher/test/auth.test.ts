import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { inspect } from 'node:util';
import { afterEach, beforeEach, test } from 'node:test';
import { envSecretSource, fileSecretSource, jwtExp, type SecretSource, ServiceAccountAuth, ServiceAccountAuthError } from '../src/auth.ts';
import { EcosystemClient, type LogEvent } from '../src/client.ts';
import { publishPrivate } from '../src/pipeline.ts';
import { DEV_ID, type Harness, harness, input } from './helpers.ts';

const EMAIL = 'builder@ratio.example';
const PASSWORD = 'pw-correct-horse-1';

let h: Harness;
let clock: number;
beforeEach(async () => {
  h = await harness();
  clock = Date.now();
  h.mock.clock = () => clock;
});
afterEach(async () => {
  await h.stop();
});

const source = (password = PASSWORD): SecretSource & { reads: number } => {
  const s = {
    reads: 0,
    async getDeveloperLogin() {
      s.reads++;
      return { email: EMAIL, password };
    },
  };
  return s;
};

const make = (o: { password?: string; agencyId?: string; logs?: LogEvent[] } = {}) => {
  const auth = new ServiceAccountAuth({ baseUrl: h.mock.baseUrl, source: source(o.password), now: () => clock, agencyId: o.agencyId });
  const client = new EcosystemClient({ baseUrl: h.mock.baseUrl, auth, logger: (e) => o.logs?.push(e) });
  return { auth, client };
};

test('signs in once, sends the bearer token, and exposes the developer id', async () => {
  const { auth, client } = make();
  assert.equal(await auth.developerId(), DEV_ID);
  await client.getApplicationsByDeveloper(DEV_ID);
  await client.getApplicationsByDeveloper(DEV_ID);
  await client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(h.mock.signins, 1, 'token is reused');
  assert.equal(auth.signinCount, 1);
  assert.ok(h.mock.receivedAuth.every((x) => x.startsWith('Bearer eyJ')));
});

test('agency id comes from the signin response unless config sets one', async () => {
  const a = make();
  await a.client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(h.mock.receivedAgency.at(-1), 'ag-77');
  const b = make({ agencyId: 'ag-config' });
  await b.client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(h.mock.receivedAgency.at(-1), 'ag-config');
});

test('refreshes shortly before exp', async () => {
  h.mock.tokenTtlSec = 300;
  const { auth, client } = make();
  await client.getApplicationsByDeveloper(DEV_ID);
  clock += 200_000;
  await client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(auth.signinCount, 1);
  clock += 50_000;
  await client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(auth.signinCount, 2, 'within 60 s of exp a new token is fetched');
});

test('signs in again once on a 401 and retries the call', async () => {
  const { auth, client } = make();
  await client.getApplicationsByDeveloper(DEV_ID);
  h.mock.revokeAllTokens();
  const page = await client.getApplicationsByDeveloper(DEV_ID);
  assert.equal(page.total, 0);
  assert.equal(auth.signinCount, 2);
});

test('a 401 that survives a fresh signin is a typed unauthorized error', async () => {
  const { client } = make();
  h.mock.fault('GET', /^\/applications\/developer\//, 401, 2);
  await assert.rejects(client.getApplicationsByDeveloper(DEV_ID), (e: unknown) => e instanceof ServiceAccountAuthError && e.code === 'unauthorized');
});

test('a wrong password is a typed invalid_credentials error without the secret', async () => {
  const { client } = make({ password: 'pw-wrong-guess-9' });
  const err = await client.getApplicationsByDeveloper(DEV_ID).then(() => null, (e: unknown) => e);
  assert.ok(err instanceof ServiceAccountAuthError);
  assert.equal(err.code, 'invalid_credentials');
  const text = `${err.message} ${inspect(err)} ${JSON.stringify(err)}`;
  assert.ok(!text.includes('pw-wrong-guess-9') && !text.includes(EMAIL));
});

test('concurrent calls share one signin', async () => {
  const { auth, client } = make();
  await Promise.all(Array.from({ length: 6 }, () => client.getApplicationsByDeveloper(DEV_ID)));
  assert.equal(auth.signinCount, 1);
  assert.equal(h.mock.signins, 1);
});

test('the full pipeline runs on the service account and leaks no login or token', async () => {
  const logs: LogEvent[] = [];
  const { auth, client } = make({ logs });
  const deps = { ...h.deps(), client, developerId: undefined, logger: (e: LogEvent) => logs.push(e) };
  const res = await publishPrivate(input(), deps);
  h.mock.revokeAllTokens();
  const res2 = await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-00000000000000sa' }), deps);
  assert.equal(res2.appId, res.appId);
  const token = auth.secrets()[0]!;
  assert.ok(token);
  const hay = [JSON.stringify(logs), JSON.stringify(res), JSON.stringify(res2), inspect(auth), JSON.stringify(auth), JSON.stringify(client), JSON.stringify([...h.state.releases.values()])].join('\n');
  for (const s of [PASSWORD, EMAIL, token]) assert.ok(!hay.includes(s), 'secret leaked');
});

test('env and file secret sources', async () => {
  const env = envSecretSource({ RATIO_BUILDER_DEV_EMAIL: EMAIL, RATIO_BUILDER_DEV_PASSWORD: PASSWORD });
  assert.deepEqual(await env.getDeveloperLogin(), { email: EMAIL, password: PASSWORD });
  await assert.rejects(envSecretSource({}).getDeveloperLogin(), (e: unknown) => e instanceof ServiceAccountAuthError && e.code === 'missing_credentials');
  const dir = await mkdtemp(path.join(tmpdir(), 'pub-auth-'));
  try {
    const f = path.join(dir, 'sa.json');
    await writeFile(f, JSON.stringify({ email: EMAIL, password: PASSWORD }));
    assert.deepEqual(await fileSecretSource(f).getDeveloperLogin(), { email: EMAIL, password: PASSWORD });
    await assert.rejects(fileSecretSource(path.join(dir, 'none.json')).getDeveloperLogin(), (e: unknown) => e instanceof ServiceAccountAuthError && e.code === 'missing_credentials');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('jwtExp reads exp without verifying', () => {
  const t = h.mock.issueToken(DEV_ID, 100);
  assert.equal(jwtExp(t), Math.floor(clock / 1000) + 100);
  assert.equal(jwtExp('not-a-jwt'), undefined);
});
