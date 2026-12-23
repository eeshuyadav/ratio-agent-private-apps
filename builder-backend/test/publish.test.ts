import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { bearerAuth, checkAdminZip, EcosystemClient } from '../../publisher/src/index.ts';
import { MockEcosystem } from '../../publisher/test/mockEcosystem.ts';
import { runE2ELocal } from '../scripts/e2e-local.ts';
import { type PublishRequest, publishEmissions, RecordingPublisher } from '../src/backend.ts';
import { freezeWorkspace, frozenDir } from '../src/freeze.ts';
import { developerAuth, ecosystemUpload } from '../src/publish/ecosystem.ts';
import { LocalRuntimePublisher } from '../src/publish/local.ts';
import { publisherFromEnv, publisherMode } from '../src/publish/select.ts';
import { SqliteBuilderRepository } from '../src/repo.ts';
import { LocalProcessSandboxProvider } from '../src/sandbox.ts';
import { STARTER_DIR } from './harness.ts';
import { PROMO_SLUG, promoManifest } from './support/promoScript.ts';
import { dockerUp, FakeRuntimeControl, fakePlatform, processRuntime, runtimeBinDir, tempRuntime } from './support/runtime.ts';

const ASSETS = { gatewayUrl: 'http://127.0.0.1:4000', dashboardOrigins: 'https://dashboard.example.test', widgetCdnBase: 'http://127.0.0.1:8080/cdn', nodeModulesFallback: path.join(STARTER_DIR, 'node_modules'), trustedScriptsDir: path.join(STARTER_DIR, 'scripts') };

async function frozenRequest(dir: string, o: { mid?: string | null; publishedVersion?: string | null; breakApp?: boolean } = {}): Promise<PublishRequest> {
  const sandboxes = new LocalProcessSandboxProvider(path.join(dir, 'sandboxes'), { templateDir: STARTER_DIR });
  const sbx = await sandboxes.create('app_pub');
  await sbx.writeFile(`${sbx.layout.workspace}/manifest.json`, promoManifest());
  if (o.breakApp) await sbx.writeFile(`${sbx.layout.workspace}/app.ts`, `import fs from "node:fs";\n${readFileSync(path.join(STARTER_DIR, 'app.ts'), 'utf8')}\nexport const leak = fs;\n`);
  const tree = await freezeWorkspace(sbx, '1.0.0');
  const frozen = { appId: 'app_pub', version: '1.0.0', versionHash: 'f'.repeat(64), planHash: 'e'.repeat(64), bundleSha256: tree.bundleSha256, manifestSha256: tree.manifestSha256, files: tree.files, path: frozenDir(sbx, '1.0.0'), sandboxId: sbx.id, frozenAt: Date.now(), goesLive: ['A promo bar'] };
  return { appId: 'app_pub', taskId: 'task_pub', version: '1.0.0', versionHash: frozen.versionHash, frozen, sandbox: sbx, merchant: { storeId: 'store-0001', mid: o.mid === undefined ? 'midpub0001' : o.mid }, publishedVersion: o.publishedVersion ?? null, plan: { title: 'Promo bar', scopes: [] } };
}

test('full local flow: fake query, a2a over http with signed approvals, LocalRuntimePublisher into a temp runtime with a mocked restart', async () => {
  const runtimeDir = tempRuntime();
  const platform = await fakePlatform();
  const control = new FakeRuntimeControl();
  const mid = 'e2emidtest01';
  control.installedMids.add(mid);
  try {
    const r = await runE2ELocal({ mid, control, runtimeCheck: false, env: { ...platform.env, RUNTIME_DIR: runtimeDir, BUILDER_PUBLISHER: 'local', BUILDER_NODE_MODULES: path.join(STARTER_DIR, 'node_modules') }, log: () => {} });
    assert.deepEqual(r.failures, []);
    assert.equal(r.state, 'TASK_STATE_COMPLETED');
    assert.deepEqual(r.steps, ['new_request', 'answer:q-placement', 'approve_plan:plan-promo-1', 'approve_publish:publish-promo-1']);
    assert.deepEqual(r.outputs.map((o) => o.kind).sort(), ['done', 'install_ready', 'plan_card', 'progress', 'publish_card', 'question', 'test_report']);
    assert.equal(r.slug, PROMO_SLUG);
    assert.equal(r.bundle, 'passed');
    const app = path.join(runtimeDir, 'apps', PROMO_SLUG);
    assert.equal(JSON.parse(readFileSync(path.join(app, 'manifest.json'), 'utf8')).slug, PROMO_SLUG);
    assert.match(readFileSync(path.join(app, 'platform/errors.ts'), 'utf8'), /\.\.\/\.\.\/\.\.\/shim\/src\/shim\.ts/);
    assert.deepEqual(control.calls, ['reload', `installed:${PROMO_SLUG}:${mid}`, `sync:${PROMO_SLUG}:${mid}`]);
    const pending = r.pendingSteps as { kind: string; detail: { path: string; version: string } }[];
    assert.equal(pending.length, 1);
    assert.equal(pending[0]!.kind, 'upload_admin_zip');
    assert.equal(pending[0]!.detail.version, '1.0.0');
    const ready = r.outputs.find((o) => o.kind === 'install_ready')!;
    assert.deepEqual((ready.meta?.publish as { pendingSteps: unknown[] }).pendingSteps, pending);
    assert.deepEqual(platform.calls, [`GET ${PROMO_SLUG}`, `PUT ${PROMO_SLUG}`]);
    assert.equal(platform.store.get(PROMO_SLUG)?.client_id, `dev-${PROMO_SLUG}`);
    const done = r.outputs.find((o) => o.kind === 'done')!;
    assert.equal(done.data.version, '1.0.0');
    assert.deepEqual(done.data.changes, ['A promo bar with your discount code']);
  } finally {
    await platform.close();
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('LocalRuntimePublisher builds the admin zip and widget from the frozen copy, and returns done with the zip as a pending step on a later version', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pub-local-'));
  const runtimeDir = tempRuntime();
  const platform = await fakePlatform();
  const control = new FakeRuntimeControl();
  try {
    const req = await frozenRequest(dir, { publishedVersion: '0.9.0' });
    const pub = new LocalRuntimePublisher({ runtimeDir, stageDir: path.join(dir, 'stage'), assets: ASSETS, control, credentials: platform.credentials });
    const out = await pub.publish(req);
    assert.equal(out.kind, 'done');
    const zipPath = (out.pendingSteps[0]!.detail as { path: string }).path;
    assert.deepEqual(checkAdminZip(readFileSync(zipPath)), []);
    assert.ok(existsSync(path.join(path.dirname(zipPath), 'widget.js')));
    assert.deepEqual(control.calls, ['reload', `installed:${PROMO_SLUG}:midpub0001`]);
    assert.equal((out.details as { runtime: { webhooks: string } }).runtime.webhooks, 'not_installed');
    const frozenAfter = await import('../src/freeze.ts').then((m) => m.hashTree(req.sandbox, req.frozen.path));
    assert.equal(frozenAfter.bundleSha256, req.frozen.bundleSha256, 'the frozen tree is not touched by the build');
    const em = publishEmissions(out, req.frozen, '0.9.0');
    assert.deepEqual(em.map((e) => e.message.kind), ['done']);
    assert.equal(platform.store.get(PROMO_SLUG)?.client_id, `dev-${PROMO_SLUG}`);
  } finally {
    await platform.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('a failing bundle check refuses to publish: nothing lands in the runtime and nothing restarts', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pub-bad-'));
  const runtimeDir = tempRuntime();
  const platform = await fakePlatform();
  const control = new FakeRuntimeControl();
  try {
    const req = await frozenRequest(dir, { breakApp: true });
    const pub = new LocalRuntimePublisher({ runtimeDir, stageDir: path.join(dir, 'stage'), assets: ASSETS, control, credentials: platform.credentials });
    await assert.rejects(pub.publish(req), /bundle check failed/);
    assert.equal(existsSync(path.join(runtimeDir, 'apps', PROMO_SLUG)), false);
    assert.deepEqual(control.calls, []);
    assert.deepEqual(platform.calls, []);
  } finally {
    await platform.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('local+ecosystem: uploads the admin zip as a private app version, stores the app credentials in the Platform API, no manual step', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pub-eco-'));
  const runtimeDir = tempRuntime();
  const platform = await fakePlatform();
  const control = new FakeRuntimeControl();
  const mock = new MockEcosystem();
  const devId = '6f1c2b9e-1111-4a5b-9c1d-000000000001';
  mock.addDeveloper({ id: devId, email: 'builder@ratio.example', password: 'pw-correct-horse-1', agencyId: 'ag-77' });
  mock.merchants.add('midpub0001');
  await mock.start();
  try {
    const client = new EcosystemClient({ baseUrl: mock.baseUrl, auth: bearerAuth({ token: mock.issueToken(devId, 3600) }) });
    const upload = ecosystemUpload({ environment: 'sandbox', client, stateDir: path.join(dir, 'eco'), gatewayBaseUrl: 'https://gw.example.test', developerId: devId, pollIntervalMs: 0, sleep: async () => {} });
    const req = await frozenRequest(dir);
    const pub = new LocalRuntimePublisher({ runtimeDir, stageDir: path.join(dir, 'stage'), assets: { ...ASSETS, gatewayUrl: 'https://gw.example.test' }, control, credentials: platform.credentials, ecosystem: upload });
    const out = await pub.publish(req);
    assert.equal(out.kind, 'install_ready');
    assert.deepEqual(out.pendingSteps, []);
    const eco = (out.details as { ecosystem: { appId: string } }).ecosystem;
    const app = mock.app(eco.appId);
    const creds = await platform.credentials.creds(PROMO_SLUG);
    assert.equal(creds?.clientId, app.clientId);
    assert.equal(creds?.clientSecret, app.clientSecret);
    assert.ok(!JSON.stringify(out).includes(app.clientSecret));
    assert.equal(mock.calls('POST', /upload-build$/), 1);
    assert.deepEqual(control.calls, ['reload', `installed:${PROMO_SLUG}:midpub0001`]);
    const again = await pub.publish(req);
    assert.equal(again.kind, 'install_ready');
    assert.equal(mock.calls('POST', /upload-build$/), 1, 'a retried publish of the same version uploads nothing');
  } finally {
    await mock.stop();
    await platform.close();
    rmSync(dir, { recursive: true, force: true });
    rmSync(runtimeDir, { recursive: true, force: true });
  }
});

test('publisher selection by BUILDER_PUBLISHER', async () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'pub-sel-'));
  const repo = new SqliteBuilderRepository(':memory:');
  try {
    assert.equal(publisherMode(undefined), 'recording');
    assert.throws(() => publisherMode('s3'), /BUILDER_PUBLISHER/);
    assert.ok((await publisherFromEnv(repo, {})) instanceof RecordingPublisher);
    assert.ok((await publisherFromEnv(repo, { BUILDER_PUBLISHER: 'local', RUNTIME_DIR: dir }, { control: new FakeRuntimeControl() })) instanceof LocalRuntimePublisher);
    await assert.rejects(publisherFromEnv(repo, { BUILDER_PUBLISHER: 'local+ecosystem', RUNTIME_DIR: dir }), /PUBLIC_BASE_URL/);
    const a = developerAuth({ RATIO_BUILDER_DEV_EMAIL: 'svc@example.test', RATIO_BUILDER_DEV_PASSWORD: 'x' }, 'https://portal.example.test/api/v1');
    assert.equal(a.source, 'service-account');
    assert.equal(a.baseUrl, 'https://portal.example.test/api/v1');
    const ecoEnv = { RUNTIME_DIR: dir, PUBLIC_BASE_URL: 'https://gw.example.test', RATIO_BUILDER_DEV_EMAIL: 'svc@example.test', RATIO_BUILDER_DEV_PASSWORD: 'x' };
    await assert.rejects(publisherFromEnv(repo, { ...ecoEnv, BUILDER_PUBLISHER: 'local+ecosystem', RUNTIME_INTERNAL_KEY: '' }, { control: new FakeRuntimeControl() }), /RUNTIME_INTERNAL_KEY/);
    const both = await publisherFromEnv(repo, { ...ecoEnv, BUILDER_PUBLISHER: 'local+ecosystem', RUNTIME_INTERNAL_KEY: 'k', RUNTIME_PLATFORM_URL: 'http://127.0.0.1:9/' }, { control: new FakeRuntimeControl() });
    assert.ok(both instanceof LocalRuntimePublisher);
    assert.equal((both as LocalRuntimePublisher).credentials.platformUrl, 'http://127.0.0.1:9');
    await assert.rejects(publisherFromEnv(repo, { ...ecoEnv, BUILDER_PUBLISHER: 'ecosystem', RUNTIME_INTERNAL_KEY: '' }), /RUNTIME_INTERNAL_KEY/);
  } finally {
    repo.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

const realRuntime = process.env.BUILDER_E2E_RUNTIME === '1' && runtimeBinDir() !== null && dockerUp();
test('full local flow against real runtime processes on free ports (BUILDER_E2E_RUNTIME=1)', { skip: realRuntime ? false : 'set BUILDER_E2E_RUNTIME=1 with built runtime binaries and Docker' }, async () => {
  const runtimeDir = tempRuntime();
  const rt = await processRuntime(runtimeDir, runtimeBinDir() as string);
  try {
    const r = await runE2ELocal({
      control: rt.control,
      runtimeCheck: { gatewayUrl: rt.gatewayUrl, platformUrl: rt.platformUrl, internalKey: rt.control.internalKey, appsDir: path.join(runtimeDir, 'apps') },
      env: { RUNTIME_PLATFORM_URL: rt.platformUrl, RUNTIME_INTERNAL_KEY: rt.control.internalKey, RUNTIME_DIR: runtimeDir, BUILDER_PUBLISHER: 'local', BUILDER_NODE_MODULES: path.join(STARTER_DIR, 'node_modules'), BUILDER_ADMIN_GATEWAY_URL: rt.gatewayUrl },
      log: () => {},
    });
    assert.deepEqual(r.failures, []);
    assert.ok(r.routes.length > 0);
    assert.ok(r.routes.every((x) => x.status === 200));
    assert.equal(r.unauthenticatedStatus, 401);
    assert.equal(rt.control.reloads, 2);
  } finally {
    await rt.stop();
  }
});

