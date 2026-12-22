import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { assertion, CLIENT_ID, data, jwksServer, keyPair, message, rpc, start, tokenRequest, type Harness } from './helpers.ts';

let h: Harness;
before(async () => {
  h = await start();
});
after(() => h.close());

test('exchanges an Ed25519 client assertion for a bearer token', async () => {
  const jwt = await assertion(h.arya, `${h.url}/oauth/token`, h.clock.now, ['app.build', 'app.read']);
  const res = await tokenRequest(h.url, jwt, 'app.build app.read');
  assert.equal(res.status, 200);
  assert.equal(res.body.token_type, 'Bearer');
  assert.equal(res.body.expires_in, 900);
  assert.equal(res.body.scope, 'app.build app.read');
  assert.match(String(res.body.access_token), /^bat_/);
});

test('refuses a replayed jti, a wrong audience, an unknown key, an over-long assertion and an unknown scope', async () => {
  const aud = `${h.url}/oauth/token`;
  const jwt = await assertion(h.arya, aud, h.clock.now, ['app.read'], { jti: 'fixed-jti' });
  assert.equal((await tokenRequest(h.url, jwt)).status, 200);
  const replay = await tokenRequest(h.url, jwt);
  assert.deepEqual([replay.status, replay.body.error], [400, 'invalid_grant']);
  const wrongAud = await tokenRequest(h.url, await assertion(h.arya, 'https://elsewhere.example/oauth/token', h.clock.now, ['app.read']));
  assert.deepEqual([wrongAud.status, wrongAud.body.error], [400, 'invalid_grant']);
  const stranger = await tokenRequest(h.url, await assertion(await keyPair(), aud, h.clock.now, ['app.read']));
  assert.deepEqual([stranger.status, stranger.body.error], [401, 'invalid_client']);
  const long = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.read'], { ttl: 600 }));
  assert.deepEqual([long.status, long.body.error], [400, 'invalid_grant']);
  const scope = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.publish']));
  assert.deepEqual([scope.status, scope.body.error], [400, 'invalid_scope']);
  const unknownClient = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.read'], { iss: 'someone-else' }));
  assert.equal(unknownClient.status, 401);
});

test('verifies assertions against a JWKS fetched from the client URL', async () => {
  const arya = await keyPair();
  const jwks = await jwksServer([arya.jwk]);
  const remote = await start({ arya, clients: () => [{ clientId: CLIENT_ID, jwksUrl: jwks.url, scopes: ['app.read'] }] });
  try {
    const res = await tokenRequest(remote.url, await assertion(arya, `${remote.url}/oauth/token`, remote.clock.now, ['app.read']));
    assert.equal(res.status, 200);
    assert.ok(jwks.hits() >= 1);
  } finally {
    await remote.close();
    await jwks.close();
  }
});

test('a call without a valid bearer is 401 with a typed error', async () => {
  const none = await rpc(h.url, null, 'ListTasks', {});
  assert.equal(none.status, 401);
  assert.equal(none.body.error.data.code, 'unauthorized');
  const bad = await rpc(h.url, 'bat_nope', 'ListTasks', {});
  assert.equal(bad.status, 401);
});

test('checks the scope per method and per skill', async () => {
  const readOnly = await h.token(['app.read']);
  const r1 = await rpc(h.url, readOnly, 'SendMessage', message(data({ kind: 'new_request', text: 'a banner' })));
  assert.deepEqual([r1.body.error.data.code, r1.body.error.data.reason], ['forbidden', 'scope']);
  const buildOnly = await h.token(['app.build']);
  const r2 = await rpc(h.url, buildOnly, 'ListTasks', {});
  assert.deepEqual([r2.body.error.data.code, r2.body.error.data.reason], ['forbidden', 'scope']);
  const r3 = await rpc(h.url, buildOnly, 'SendMessage', message(data({ kind: 'new_request', text: 'change it', appId: 'app_x' })));
  assert.deepEqual([r3.body.error.data.code, r3.body.error.data.reason], ['forbidden', 'scope']);
  const r4 = await rpc(h.url, buildOnly, 'SendMessage', message(data({ kind: 'new_request', text: 'a banner' })));
  assert.equal(r4.body.result.task.status.state, 'TASK_STATE_SUBMITTED');
});

test('refuses a merchant id that is not in the token', async () => {
  const t = await h.token(['app.build']);
  const other = await rpc(h.url, t, 'SendMessage', message(data({ kind: 'new_request', text: 'x' }), { store: 'store-9999' }));
  assert.deepEqual([other.body.error.data.code, other.body.error.data.reason], ['forbidden', 'merchant']);
  const mid = await rpc(h.url, t, 'SendMessage', message(data({ kind: 'new_request', text: 'x' }), { mid: 'MID123456' }));
  assert.deepEqual([mid.body.error.data.code, mid.body.error.data.reason], ['forbidden', 'merchant']);
  const withMid = await h.token(['app.build', 'app.read'], { mid: 'MID123456' });
  const ok = await rpc(h.url, withMid, 'SendMessage', message(data({ kind: 'new_request', text: 'x' }), { mid: 'MID123456' }));
  assert.equal(ok.body.result.task.metadata.builder.mid, 'MID123456');
});

test('refuses a missing or wrong A2A-Version header', async () => {
  const t = await h.token(['app.read']);
  const r = await rpc(h.url, t, 'ListTasks', {}, { 'a2a-version': '0.3' });
  assert.equal(r.body.error.code, -32009);
});

test('store and merchant ids use the memory charset A-Za-z0-9._:- in token claims and message metadata', async () => {
  const aud = `${h.url}/oauth/token`;
  const store = 'store.with.dots:1';
  const ok = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.build', 'app.read'], { store, mid: 'mid:42.a' }));
  assert.equal(ok.status, 200);
  const token = String(ok.body.access_token);
  const sent = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'A banner' }), { store, mid: 'mid:42.a' }));
  assert.equal(sent.status, 200);
  assert.equal(sent.body.result.task.metadata.builder.storeId, store);
  for (const bad of ['store/1', 'a..b']) {
    const r = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.read'], { store: bad }));
    assert.deepEqual([r.status, r.body.error], [400, 'invalid_scope'], bad);
    const m = await tokenRequest(h.url, await assertion(h.arya, aud, h.clock.now, ['app.read'], { mid: bad }));
    assert.deepEqual([m.status, m.body.error], [400, 'invalid_grant'], bad);
    const s = await rpc(h.url, token, 'SendMessage', message(data({ kind: 'new_request', text: 'A banner' }), { store: bad }));
    assert.equal(s.body.error?.data?.code, 'invalid_request', bad);
  }
});
