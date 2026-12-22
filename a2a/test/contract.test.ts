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

test('plan card title, acceptance and scopes are checked and covered by planHash', () => {
  const card = load('outputs').find((o) => o.kind === 'plan_card');
  const rehash = (c: Record<string, unknown>) => ({ ...c, planHash: planHash(c as never) });
  assert.throws(() => validateOutput({ ...card, scopes: [...card.scopes, 'write_orders'] }), /planHash/);
  assert.throws(() => validateOutput({ ...card, title: 'Another title' }), /planHash/);
  assert.throws(() => validateOutput({ ...card, acceptance: [{ id: 'AC1', text: 'Only one' }] }), /planHash/);
  assert.throws(() => validateOutput(rehash({ ...card, scopes: ['read_orders', 'read_orders'] })), /unique/);
  assert.throws(() => validateOutput(rehash({ ...card, scopes: ['admin'] })), /scopes\[0\]/);
  assert.throws(() => validateOutput(rehash({ ...card, acceptance: [{ id: 'AC1', text: 'a' }, { id: 'AC1', text: 'b' }] })), /unique/);
  assert.throws(() => validateOutput(rehash({ ...card, acceptance: [] })), /acceptance/);
  assert.throws(() => validateOutput(rehash({ ...card, title: ' ' })), /title/);
  const ok = rehash({ ...card, scopes: [] });
  assert.deepEqual(validateOutput(ok), ok);
});

test('a problem needs a known code and may carry question-shaped options', () => {
  const p = load('outputs').find((o) => o.kind === 'problem');
  assert.deepEqual(validateOutput({ ...p, code: 'budget_exceeded', options: undefined }).kind, 'problem');
  assert.throws(() => validateOutput({ ...p, code: 'stuck' }), /code/);
  assert.throws(() => validateOutput({ ...p, options: [{ id: 'a', label: 'A' }, { id: 'a', label: 'B' }] }), /unique/);
  assert.throws(() => validateOutput({ ...p, options: [{ id: 'a', label: 'A', extra: 1 }, { id: 'b', label: 'B' }] }), /unknown field/);
});
