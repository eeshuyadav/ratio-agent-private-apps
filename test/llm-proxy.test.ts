import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';

process.env.DATA_DIR = mkdtempSync(path.join(tmpdir(), 'cp-llm-'));
const { costUsd, DEFAULT_PRICES, defaultPrices, pricesFor } = await import('../src/services/llmProxy.ts');

const usage = (model: string | null, o: Partial<{ input: number; cacheWrite: number; cacheRead: number; output: number }> = {}) => ({ model, input: 0, cacheWrite: 0, cacheRead: 0, output: 0, ...o });
const close = (a: number, b: number) => assert.ok(Math.abs(a - b) < 1e-9, `${a} != ${b}`);

test('built-in defaults carry the current Claude prices per model', () => {
  assert.deepEqual(DEFAULT_PRICES['claude-opus-5-5'], { in: 4, out: 20 });
  assert.deepEqual(DEFAULT_PRICES['claude-sonnet-5-5'], { in: 2, out: 10 });
  assert.deepEqual(DEFAULT_PRICES['claude-haiku-5-5'], { in: 0.1, out: 0.5 });
  assert.deepEqual(defaultPrices('claude-sonnet-5-5-20260101'), { in: 2, out: 10 });
  assert.deepEqual(defaultPrices('claude-haiku-4-5'), { in: 0.1, out: 0.5 });
  assert.deepEqual(defaultPrices('some-unknown-model'), { in: 4, out: 20 });
  assert.deepEqual(defaultPrices(null), { in: 4, out: 20 });
});

test('unset or zero env prices fall back to the model defaults and warn once per model', () => {
  const warnings: string[] = [];
  const warn = (m: string) => warnings.push(m);
  assert.deepEqual(pricesFor('claude-opus-5-5', {}, warn), { in: 4, out: 20 });
  assert.deepEqual(pricesFor('claude-opus-5-5', { PRICE_IN_PER_MTOK: '0', PRICE_OUT_PER_MTOK: '0' }, warn), { in: 4, out: 20 });
  assert.deepEqual(pricesFor('claude-sonnet-5-5', { PRICE_IN_PER_MTOK: '', PRICE_OUT_PER_MTOK: 'x' }, warn), { in: 2, out: 10 });
  assert.deepEqual(pricesFor('claude-haiku-5-5', { PRICE_IN_PER_MTOK: '1' }, warn), { in: 1, out: 0.5 });
  assert.equal(warnings.length, 3);
  assert.match(warnings[0] as string, /claude-opus-5-5.*built-in defaults/);
  assert.ok(!warnings.some((w) => /sk-ant|token/i.test(w)));
});

test('configured env prices win and do not warn', () => {
  const warnings: string[] = [];
  assert.deepEqual(pricesFor('claude-opus-5-5', { PRICE_IN_PER_MTOK: '3', PRICE_OUT_PER_MTOK: '15' }, (m) => warnings.push(m)), { in: 3, out: 15 });
  assert.equal(warnings.length, 0);
});

test('cost applies the cache write and read multipliers, so the per-turn cap is never zero', () => {
  const u = usage('claude-opus-5-5', { input: 1_000_000, cacheWrite: 1_000_000, cacheRead: 1_000_000, output: 1_000_000 });
  close(costUsd(u, { in: 4, out: 20 }), 4 + 4 * 1.25 + 4 * 0.1 + 20);
  close(costUsd(usage('claude-sonnet-5-5', { output: 100_000 }), { in: 2, out: 10 }), 1);
  const saved = { i: process.env.PRICE_IN_PER_MTOK, o: process.env.PRICE_OUT_PER_MTOK };
  process.env.PRICE_IN_PER_MTOK = '0';
  process.env.PRICE_OUT_PER_MTOK = '0';
  const origWarn = console.warn;
  console.warn = () => undefined;
  try {
    close(costUsd(usage('claude-haiku-5-5', { input: 1_000_000, output: 1_000_000 })), 0.6);
    assert.ok(costUsd(usage('claude-opus-5-5', { input: 1000 })) > 0);
  } finally {
    console.warn = origWarn;
    if (saved.i === undefined) delete process.env.PRICE_IN_PER_MTOK;
    else process.env.PRICE_IN_PER_MTOK = saved.i;
    if (saved.o === undefined) delete process.env.PRICE_OUT_PER_MTOK;
    else process.env.PRICE_OUT_PER_MTOK = saved.o;
  }
});
