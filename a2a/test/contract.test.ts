import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { planHash } from '../../contract/src/index.ts';
import { validateOutput } from '../src/contract.ts';

const examples = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../contract/examples');
const load = (sub: string) => readdirSync(path.join(examples, sub)).map((f) => JSON.parse(readFileSync(path.join(examples, sub, f), 'utf8')));

test('every shared output example is accepted unchanged', () => {
  for (const o of load('outputs')) assert.deepEqual(validateOutput(o), o);
});

test('every shared invalid example is refused', () => {
  for (const o of load('invalid')) assert.throws(() => validateOutput(o), JSON.stringify(o).slice(0, 80));
});

test('a plan card is refused unless planHash is the shared hash of its content', () => {
  const card = load('outputs').find((o) => o.kind === 'plan_card');
  assert.equal(card.planHash, planHash(card));
  assert.throws(() => validateOutput({ ...card, shopperSees: ['Something else'] }), /planHash/);
  assert.throws(() => validateOutput({ ...card, planHash: card.planHash.toUpperCase() }), /hex/);
});
