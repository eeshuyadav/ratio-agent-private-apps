import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { type BuilderPublishRequest, EcosystemPublisher } from '../src/builder.ts';
import { FileStateStore, type PublishResult } from '../src/state.ts';
import { harness, MID } from './helpers.ts';

test('EcosystemPublisher maps a builder publish request onto publishPrivate with a file state store', async () => {
  const h = await harness();
  const dir = await mkdtemp(path.join(tmpdir(), 'pub-state-'));
  try {
    const published: PublishResult[] = [];
    const pub = new EcosystemPublisher({
      environment: 'sandbox',
      deps: { ...h.deps(), state: new FileStateStore(dir) },
      resolve: async (r) => ({ appSlug: 'banner', merchantId: MID, adminZipPath: r.version === '1.0.0' ? '/builds/v1.zip' : '/builds/v2.zip', scopes: [], webhooks: ['app/uninstalled'], redirectUri: '' }),
      onPublished: async (_r, res) => {
        published.push(res);
      },
    });
    const req = (version: string, versionHash: string): BuilderPublishRequest => ({ appId: 'app_1', taskId: 't1', version, versionHash, frozen: { appId: 'app_1', version, versionHash, bundleSha256: 'b'.repeat(64), path: '/frozen' } });
    await pub.publish(req('1.0.0', 'a'.repeat(64)));
    await pub.publish(req('1.0.0', 'a'.repeat(64)));
    await pub.publish(req('1.0.1', 'c'.repeat(64)));
    assert.equal(published.length, 3);
    assert.deepEqual(published[0], published[1]);
    assert.equal(published[2]!.appId, published[0]!.appId);
    assert.equal(h.mock.apps.size, 1);
    const files = [...(await readdir(path.join(dir, 'releases'))), ...(await readdir(path.join(dir, 'apps')))];
    assert.equal(files.length, 3);
    const app = [...h.mock.apps.values()][0]!;
    for (const f of await readdir(path.join(dir, 'releases'))) assert.ok(!(await readFile(path.join(dir, 'releases', f), 'utf8')).includes(app.clientSecret));
  } finally {
    await rm(dir, { recursive: true, force: true });
    await h.stop();
  }
});
