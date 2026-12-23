import assert from 'node:assert/strict';
import { createServer, type IncomingMessage } from 'node:http';
import type { AddressInfo } from 'node:net';
import { after, before, test } from 'node:test';
import { PlatformSecretSink } from '../src/platformSecretSink.ts';

const KEY = 'test-internal-key';
const seen: { method?: string; url?: string; key?: string; type?: string; body?: unknown }[] = [];
const read = async (req: IncomingMessage): Promise<string> => {
  let s = '';
  for await (const c of req) s += c;
  return s;
};
const server = createServer(async (req, res) => {
  const body = await read(req);
  seen.push({ method: req.method, url: req.url, key: req.headers['x-internal-key'] as string | undefined, type: req.headers['content-type'], body: body ? JSON.parse(body) : undefined });
  if (req.headers['x-internal-key'] !== KEY) {
    res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}');
    return;
  }
  const slug = req.url?.split('/')[3];
  res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ok: true, app: slug }));
});
let url = '';
before(async () => {
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => server.close());

const ref = { environment: 'sandbox' as const, appSlug: 'promo-banner', merchantId: 'm1', appId: 'a1' };

test('PUTs the credentials to the internal endpoint with the internal key', async () => {
  seen.length = 0;
  await new PlatformSecretSink({ platformUrl: `${url}/`, internalKey: KEY }).putAppCredentials(ref, { clientId: 'cid', clientSecret: 'csecret' });
  assert.equal(seen.length, 1);
  assert.deepEqual(seen[0], { method: 'PUT', url: '/internal/apps/promo-banner/credentials', key: KEY, type: 'application/json', body: { client_id: 'cid', client_secret: 'csecret' } });
});

test('a 401 throws with the status and without the secret', async () => {
  const sink = new PlatformSecretSink({ platformUrl: url, internalKey: 'wrong' });
  await assert.rejects(sink.putAppCredentials(ref, { clientId: 'cid', clientSecret: 'csecret' }), (e: Error) => {
    assert.match(e.message, /401/);
    assert.doesNotMatch(e.message, /csecret|wrong/);
    return true;
  });
});

test('without an internal key the constructor names RUNTIME_INTERNAL_KEY', () => {
  const saved = process.env.RUNTIME_INTERNAL_KEY;
  delete process.env.RUNTIME_INTERNAL_KEY;
  try {
    assert.throws(() => new PlatformSecretSink({ platformUrl: url }), /RUNTIME_INTERNAL_KEY/);
  } finally {
    if (saved !== undefined) process.env.RUNTIME_INTERNAL_KEY = saved;
  }
});

test('defaults come from RUNTIME_PLATFORM_URL and RUNTIME_INTERNAL_KEY', async () => {
  const saved = { u: process.env.RUNTIME_PLATFORM_URL, k: process.env.RUNTIME_INTERNAL_KEY };
  process.env.RUNTIME_PLATFORM_URL = url;
  process.env.RUNTIME_INTERNAL_KEY = KEY;
  try {
    seen.length = 0;
    const sink = new PlatformSecretSink();
    assert.equal(sink.platformUrl, url);
    assert.doesNotMatch(JSON.stringify(sink), new RegExp(KEY));
    await sink.putAppCredentials(ref, { clientId: 'c2', clientSecret: 's2' });
    assert.equal(seen[0]?.key, KEY);
  } finally {
    for (const [k, v] of [['RUNTIME_PLATFORM_URL', saved.u], ['RUNTIME_INTERNAL_KEY', saved.k]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});
