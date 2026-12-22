import assert from 'node:assert/strict';
import { afterEach, beforeEach, test } from 'node:test';
import { main } from '../src/cli.ts';

const realFetch = globalThis.fetch;
beforeEach(() => {
  globalThis.fetch = (() => {
    throw new Error('dry run must not use the network');
  }) as typeof fetch;
});
afterEach(() => {
  globalThis.fetch = realFetch;
});

const run = async (args: string[]) => {
  const lines: string[] = [];
  const code = await main(args, (s) => lines.push(s));
  return { code, text: lines.join('\n') };
};

test('dry run prints the planned calls and sends nothing', async () => {
  const { code, text } = await run(['--dry-run', '--slug', 'banner', '--mid', '19g6jle2d5p3', '--webhooks', 'orders/create', '--service-account']);
  assert.equal(code, 0);
  assert.match(text, /DRY RUN: nothing is sent/);
  assert.match(text, /POST \/developers\/signin/);
  assert.match(text, /POST \/applications /);
  assert.match(text, /"appType":"private","merchantIds":\["19g6jle2d5p3"\]/);
  assert.match(text, /POST \/applications\/:appId\/upload-build/);
  assert.match(text, /POST \/app-webhooks\/developer\/:appId\/bulk/);
  assert.match(text, /https:\/\/gateway.invalid\/banner\/webhook/);
  assert.match(text, /GET \/applications\/:appId\/credentials/);
});

test('without --dry-run the CLI refuses', async () => {
  const { code } = await run(['--slug', 'banner', '--mid', '19g6jle2d5p3']);
  assert.equal(code, 2);
});

test('prod dry run is refused without --allow-prod', async () => {
  const refused = await run(['--dry-run', '--slug', 'banner', '--mid', '19g6jle2d5p3', '--env', 'prod']);
  assert.equal(refused.code, 1);
  assert.match(refused.text, /prod_not_allowed/);
  const allowed = await run(['--dry-run', '--slug', 'banner', '--mid', '19g6jle2d5p3', '--env', 'prod', '--allow-prod']);
  assert.equal(allowed.code, 0);
  assert.match(allowed.text, /api\.ratio\.store\/aes\/api\/v1/);
});
