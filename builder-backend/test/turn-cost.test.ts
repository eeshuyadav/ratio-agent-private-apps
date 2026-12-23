import assert from 'node:assert/strict';
import { test } from 'node:test';
import { SqliteBuilderRepository } from '../src/repo.ts';

test('turn cost is the change in the session total, and a reset counts the new total', async () => {
  const repo = new SqliteBuilderRepository(':memory:');
  try {
    const r = (sid: string, total: number) => repo.turnCost(sid, total).then((v) => Math.round(v * 100) / 100);
    assert.equal(await r('s1', 0.1), 0.1);
    assert.equal(await r('s1', 0.29), 0.19);
    assert.equal(await r('s1', 0.34), 0.05);
    assert.equal(await r('s2', 0.5), 0.5);
    assert.equal(await r('s1', 0.07), 0.07);
    assert.equal(await r('s1', 0.2), 0.13);
  } finally {
    repo.close();
  }
});
