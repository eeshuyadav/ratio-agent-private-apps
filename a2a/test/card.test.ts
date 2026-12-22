import assert from 'node:assert/strict';
import { after, before, test } from 'node:test';
import { start, type Harness } from './helpers.ts';

let h: Harness;
before(async () => {
  h = await start();
});
after(() => h.close());

test('serves the agent card at the well-known path with an etag', async () => {
  const res = await fetch(`${h.url}/.well-known/agent-card.json`);
  assert.equal(res.status, 200);
  const card = (await res.json()) as any;
  assert.deepEqual(card.supportedInterfaces, [{ url: `${h.url}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }]);
  assert.equal(card.capabilities.streaming, true);
  assert.equal(card.capabilities.pushNotifications, false);
  assert.deepEqual(card.skills.map((s: any) => s.id), ['app.build', 'app.edit']);
  const flow = card.securitySchemes.builderOAuth.oauth2SecurityScheme.flows.clientCredentials;
  assert.equal(flow.tokenUrl, `${h.url}/oauth/token`);
  assert.deepEqual(Object.keys(flow.scopes).sort(), ['app.build', 'app.edit', 'app.read']);
  const etag = res.headers.get('etag') as string;
  const again = await fetch(`${h.url}/.well-known/agent-card.json`, { headers: { 'if-none-match': etag } });
  assert.equal(again.status, 304);
});
