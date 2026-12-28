import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { bearerAuth } from '../src/auth.ts';
import { EcosystemClient, EcosystemError } from '../src/client.ts';
import { redact } from '../src/redact.ts';
import { checkAdminZip, makeStoredZip, zipEntries } from '../src/zip.ts';
import { DEV_ID, type Harness, harness, MID, zipV1 } from './helpers.ts';

let h: Harness;
let c: EcosystemClient;
beforeEach(async () => {
  h = await harness();
  c = new EcosystemClient({ baseUrl: h.mock.baseUrl, auth: bearerAuth({ token: h.token }) });
});
afterEach(async () => {
  await h.stop();
});

test('typed client covers every endpoint the flow needs', async () => {
  const app = await c.createApplication({ name: 'banner-x', description: 'A private test app', categoryIds: ['other'], appType: 'private', merchantIds: [MID], appKind: 'embedded' });
  assert.equal(app.appType, 'private');
  assert.ok(!('clientSecret' in app));
  const page = await c.getApplicationsByDeveloper(DEV_ID, { search: 'banner' });
  assert.deepEqual(page.applications.map((a) => a.id), [app.id]);
  assert.deepEqual((await c.listPrivateMerchants(app.id)).map((m) => m.merchantId), [MID]);
  assert.deepEqual(await c.addPrivateMerchants(app.id, { merchantIds: ['otherstore01'] }), { added: 1, total: 2 });
  await c.removePrivateMerchant(app.id, 'otherstore01');
  assert.equal((await c.listPrivateMerchants(app.id)).length, 1);
  const v = await c.uploadBuild(app.id, { zip: zipV1, version: '1.0.0', changelog: 'first' });
  assert.equal(v.status, 'published');
  const list = await c.listVersions(app.id);
  assert.equal(list[0]!.id, v.id);
  assert.equal((await c.getVersion(v.id)).version, '1.0.0');
  const p = await c.promoteVersion(app.id, v.id, { reason: 'test' });
  assert.deepEqual(await c.getPromotionProgress(app.id, p.promotionId), { install_count: 0, updated: 0, pending_reauth: 0, failed: 0 });
  const creds = await c.getCredentials(app.id);
  const rotated = await c.rotateSecret(app.id);
  assert.equal(rotated.clientId, creds.clientId);
  assert.notEqual(rotated.clientSecret, creds.clientSecret);
  const w = await c.createWebhook(app.id, { eventName: 'orders/create', webhookUrl: 'https://gw.example.test/banner/webhook' });
  assert.equal(w.defaultUrl, 'https://gw.example.test/banner/webhook');
  const bulk = await c.createWebhooksBulk(app.id, { webhookUrl: 'https://gw.example.test/banner/webhook', eventNames: ['orders/create', 'app/uninstalled', 'order.created'] });
  assert.deepEqual([bulk.created.length, bulk.skipped, bulk.errors.map((e) => e.eventName)], [1, ['orders/create'], ['order.created']]);
  assert.equal((await c.listWebhooks(app.id)).length, 2);
  assert.deepEqual(await c.validateManifest(app.id, { name: 'x' }), { success: true, errors: [] });
});

test('errors carry status and the server message', async () => {
  const err = await c.getCredentials('00000000-0000-0000-0000-000000000000').then(() => null, (e: unknown) => e);
  assert.ok(err instanceof EcosystemError);
  assert.equal(err.status, 404);
  assert.match(err.message, /Application not found/);
});

test('by-developer accepts the spec array shape and treats 404 as empty', async () => {
  const fake: typeof fetch = async (url) => (String(url).includes('/developer/a') ? Response.json({ success: true, data: [{ id: 'x', name: 'n', status: 'draft' }] }) : Response.json({ statusCode: 404, message: 'No applications found for this developer' }, { status: 404 }));
  const fc = new EcosystemClient({ baseUrl: 'https://eco.example.test/api/v1', auth: bearerAuth({ token: 't0ken-value' }), fetch: fake });
  assert.equal((await fc.getApplicationsByDeveloper('a')).applications.length, 1);
  assert.equal((await fc.getApplicationsByDeveloper('b')).total, 0);
});

test('non-https base URLs are refused except loopback', () => {
  assert.throws(() => new EcosystemClient({ baseUrl: 'http://eco.example.test/api/v1', auth: bearerAuth({ token: 'abcdef' }) }));
});

test('redact strips JWTs, bearer tokens and secret pairs', () => {
  const s = redact('Bearer abc.def clientSecret=xyz123 eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NSJ9.c2lnbmF0dXJlLXg mine', ['mine']);
  assert.ok(!/abc\.def|xyz123|eyJhbGci|mine/.test(s));
});

test('zip helpers list entries and enforce the root layout', () => {
  assert.deepEqual(zipEntries(zipV1), ['index.html', 'assets/app.js']);
  assert.deepEqual(checkAdminZip(zipV1), []);
  assert.match(checkAdminZip(makeStoredZip({ 'a.txt': 'x' })).join(), /index.html is missing/);
  assert.match(checkAdminZip(makeStoredZip({ 'index.html': 'x', '../evil': 'y' })).join(), /unsafe path/);
  assert.match(checkAdminZip(new Uint8Array([1, 2, 3])).join(), /not a zip/);
});

test('deleteApplication removes the app from the developer list', async () => {
  const app = await c.createApplication({ name: 'gone-app', description: 'A private test app', categoryIds: ['other'], appType: 'private', merchantIds: [MID], appKind: 'embedded' });
  await c.deleteApplication(app.id);
  assert.deepEqual((await c.getApplicationsByDeveloper(DEV_ID, { search: 'gone' })).applications, []);
  await assert.rejects(c.deleteApplication(app.id), (e: { status?: number }) => e.status === 404);
});
