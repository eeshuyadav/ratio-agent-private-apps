import assert from 'node:assert/strict';
import { inspect } from 'node:util';
import { afterEach, beforeEach, test } from 'node:test';
import { developerCookieAuth } from '../src/auth.ts';
import { PublishError, publishPrivate } from '../src/pipeline.ts';
import { makeStoredZip } from '../src/zip.ts';
import { GATEWAY, type Harness, harness, input, MID } from './helpers.ts';

let h: Harness;
beforeEach(async () => {
  h = await harness();
});
afterEach(async () => {
  await h.stop();
});

const onlyApp = () => {
  assert.equal(h.mock.apps.size, 1);
  return [...h.mock.apps.values()][0]!;
};

test('first publish creates a private app, uploads, registers webhooks and stores credentials', async () => {
  const res = await publishPrivate(input(), h.deps());
  const app = onlyApp();
  assert.deepEqual(res, { appId: app.id, versionId: app.versions[0]!.id, version: '1.0.0', installed: false, needsMerchantUpdate: false });
  assert.equal(app.appType, 'private');
  assert.equal(app.name, `banner-${MID}`);
  assert.deepEqual(app.whitelist.map((w) => w.merchantId), [MID]);
  assert.equal(app.versions[0]!.status, 'published');
  assert.equal(app.activeStableVersionId, app.versions[0]!.id);
  assert.deepEqual(app.webhooks.map((w) => [w.eventName, w.defaultUrl]).sort(), [
    ['app/uninstalled', `${GATEWAY}/banner/webhook`],
    ['orders/create', `${GATEWAY}/banner/webhook`],
  ]);
  assert.ok(h.sink.matches('sandbox', app.id, app.clientSecret));
  assert.equal(h.sink.clientIdOf('sandbox', app.id), app.clientId);
  assert.equal(h.mock.calls('POST', /^\/applications$/), 1);
  assert.equal(h.mock.calls('POST', /upload-build$/), 1);
  assert.equal(h.mock.calls('POST', /private-merchants$/), 0);

  const before = h.mock.log.length;
  const again = await publishPrivate(input(), h.deps());
  assert.deepEqual(again, res);
  assert.equal(h.mock.log.length, before, 'a finished release makes no calls');
});

test('re-running after a crash at every request, before or after it reaches the server, converges', async () => {
  const clean = await harness();
  await publishPrivate(input(), clean.deps());
  const total = clean.mock.log.length;
  await clean.stop();
  assert.ok(total >= 10);

  let surfaced = 0;
  for (const mode of ['before', 'after'] as const) {
    for (let k = 1; k <= total; k++) {
      const t = await harness();
      try {
        let n = 0;
        const crashing: typeof fetch = async (url, init) => {
          n++;
          if (n === k && mode === 'before') throw new Error('process crashed');
          const res = await fetch(url, init);
          if (n === k) throw new Error('process crashed');
          return res;
        };
        const crashed = await publishPrivate(input(), t.deps({ fetch: crashing })).then(() => false, () => true);
        if (crashed) surfaced++;
        const res = await publishPrivate(input(), t.deps());
        assert.equal(t.mock.apps.size, 1, `one app after crash ${mode} ${k}`);
        const app = [...t.mock.apps.values()][0]!;
        assert.equal(app.versions.length, 1, `one version after crash ${mode} ${k}`);
        assert.equal(app.whitelist.length, 1);
        assert.equal(app.webhooks.length, 2, `no duplicate webhooks after crash ${mode} ${k}`);
        assert.deepEqual(res, { appId: app.id, versionId: app.versions[0]!.id, version: '1.0.0', installed: false, needsMerchantUpdate: false });
        assert.ok(t.sink.matches('sandbox', app.id, app.clientSecret));
      } finally {
        await t.stop();
      }
    }
  }
  assert.ok(surfaced >= 2 * total - 4, `only ${surfaced} of ${2 * total} crashes surfaced`);
});

test('a second version reuses the app, promotes, and reports installs', async () => {
  await publishPrivate(input(), h.deps());
  const app = onlyApp();
  app.installs = 1;
  const writes = h.sink.writes;
  const res = await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000002' }), h.deps());
  assert.equal(h.mock.calls('POST', /^\/applications$/), 1);
  assert.equal(app.versions.length, 2);
  assert.equal(res.versionId, app.versions[1]!.id);
  assert.equal(app.activeStableVersionId, res.versionId);
  assert.deepEqual({ installed: res.installed, needsMerchantUpdate: res.needsMerchantUpdate }, { installed: true, needsMerchantUpdate: false });
  assert.equal(h.mock.calls('POST', /\/bulk$/), 1, 'webhooks already present are not re-sent');
  assert.equal(h.mock.calls('GET', /\/credentials$/), 1, 'credentials are fetched once per app');
  assert.equal(h.sink.writes, writes);
});

test('a second version that adds a scope or cannot be promoted needs a merchant update', async () => {
  await publishPrivate(input(), h.deps());
  const r2 = await publishPrivate(input({ version: '1.1.0', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000003', scopes: ['read_orders'] }), h.deps());
  assert.equal(r2.needsMerchantUpdate, true);
  h.mock.fault('POST', /\/promote$/, 400, 1, "Only 'stable' track versions can be promoted");
  h.zips.set('/builds/v3.zip', makeStoredZip({ 'index.html': 'v3' }));
  const r3 = await publishPrivate(input({ version: '1.1.1', adminZipPath: '/builds/v3.zip', releaseHash: 'rel-0000000000000004', scopes: ['read_orders'] }), h.deps());
  assert.equal(r3.needsMerchantUpdate, true);
});

test('a merchant missing from the allowlist is added back', async () => {
  await publishPrivate(input(), h.deps());
  const app = onlyApp();
  app.whitelist.length = 0;
  await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000005' }), h.deps());
  assert.deepEqual(app.whitelist.map((w) => w.merchantId), [MID]);
  assert.equal(h.mock.calls('POST', /private-merchants$/), 1);
});

test('an unknown merchant fails with merchant_not_found and creates nothing', async () => {
  await assert.rejects(publishPrivate(input({ merchantId: 'nosuchstore' }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'merchant_not_found');
  assert.equal(h.mock.apps.size, 0);
});

test('webhooks already registered to the gateway are skipped, new topics are added', async () => {
  await publishPrivate(input({ webhooks: ['orders/create'] }), h.deps());
  const app = onlyApp();
  await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000006', webhooks: ['orders/create', 'app/uninstalled'] }), h.deps());
  assert.deepEqual(app.webhooks.map((w) => w.eventName).sort(), ['app/uninstalled', 'orders/create']);
  const bulkBodies = h.mock.calls('POST', /\/bulk$/);
  assert.equal(bulkBodies, 2);
});

test('a webhook topic the gateway URL already has, found via bulk skip, does not fail', async () => {
  await publishPrivate(input({ webhooks: [] }), h.deps());
  const app = onlyApp();
  app.webhooks.push({ id: 'w1', appId: app.id, eventName: 'orders/create', defaultUrl: `${GATEWAY}/banner/webhook`, hasSecretKey: false, isActive: true, createdAt: '', updatedAt: '' });
  await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000007' }), h.deps());
  assert.equal(app.webhooks.filter((w) => w.eventName === 'orders/create').length, 1);
  assert.equal(app.webhooks.length, 2);
});

test('credentials and auth secrets never appear in logs, results, state or errors', async () => {
  const errors: string[] = [];
  const res = await publishPrivate(input(), h.deps());
  const app = onlyApp();
  h.mock.fault('GET', /\/versions$/, 500, 1, `boom Bearer ${h.token} clientSecret=${app.clientSecret}`);
  await publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000008' }), h.deps()).catch((e: Error) => errors.push(`${e.message} ${inspect(e)}`));
  assert.equal(errors.length, 1);
  const cookieAuth = developerCookieAuth({ cookie: 'dev_token=cookie-secret-value-123', agencyId: 'ag-77' });
  const deps = h.deps({ auth: cookieAuth });
  const haystack = [
    JSON.stringify(h.logs),
    JSON.stringify(res),
    JSON.stringify([...h.state.releases.values(), ...h.state.apps.values()]),
    errors.join('\n'),
    JSON.stringify(deps.client),
    inspect(deps.client),
    inspect(cookieAuth),
    JSON.stringify(h.sink),
  ].join('\n');
  for (const secret of [app.clientSecret, h.token, 'cookie-secret-value-123']) assert.ok(!haystack.includes(secret), 'secret leaked');
  assert.ok(!('clientSecret' in res));
});

test('prod is refused without allowProd and makes no call', async () => {
  await assert.rejects(publishPrivate(input({ environment: 'prod' }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'prod_not_allowed');
  assert.equal(h.mock.log.length, 0);
  const res = await publishPrivate(input({ environment: 'prod', allowProd: true }), h.deps());
  assert.ok(res.appId);
  assert.ok(h.sink.has('prod', res.appId));
});

test('a zip with a dist folder wrapper is refused before any call', async () => {
  h.zips.set('/builds/bad.zip', makeStoredZip({ 'dist/index.html': 'x' }));
  await assert.rejects(publishPrivate(input({ adminZipPath: '/builds/bad.zip' }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'bad_zip' && /inside dist/.test(e.message));
  assert.equal(h.mock.log.length, 0);
});

test('a version that does not auto-publish stops with not_auto_published', async () => {
  h.mock.autoPublishPrivate = false;
  await assert.rejects(publishPrivate(input(), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'not_auto_published');
});

test('an existing version with a different build is a version_conflict', async () => {
  await publishPrivate(input(), h.deps());
  await assert.rejects(publishPrivate(input({ adminZipPath: '/builds/v2.zip', releaseHash: 'rel-0000000000000009' }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'version_conflict');
});

test('a releaseHash reused for another version is refused', async () => {
  await publishPrivate(input(), h.deps());
  await assert.rejects(publishPrivate(input({ version: '1.0.1', adminZipPath: '/builds/v2.zip' }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'release_hash_reused');
});

test('manifest validation errors stop before upload', async () => {
  await assert.rejects(publishPrivate(input({ ecosystemManifest: { invalid: true } }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'manifest_invalid');
  assert.equal(h.mock.calls('POST', /upload-build$/), 0);
});

test('unknown webhook topics and http gateways are refused up front', async () => {
  await assert.rejects(publishPrivate(input({ webhooks: ['order.created'] }), h.deps()), (e: unknown) => e instanceof PublishError && e.code === 'invalid_input');
  await assert.rejects(publishPrivate(input(), { ...h.deps(), gatewayBaseUrl: 'http://gw.example.test' }), (e: unknown) => e instanceof PublishError && e.code === 'invalid_input');
  assert.equal(h.mock.log.length, 0);
});

test('developer cookie auth sends the cookie and agency id', async () => {
  const cookie = h.mock.issueCookie('6f1c2b9e-1111-4a5b-9c1d-000000000001');
  await publishPrivate(input(), h.deps({ auth: developerCookieAuth({ cookie, agencyId: 'ag-77' }) }));
  assert.ok(h.mock.receivedAgency.every((a) => a === 'ag-77'));
  assert.equal(h.mock.receivedAuth.length, 0);
});
