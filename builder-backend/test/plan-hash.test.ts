import assert from 'node:assert/strict';
import { test } from 'node:test';
import { planHash } from '../../contract/src/hash.ts';
import { acceptMessage } from '../src/turnRegistry.ts';

test('emit_message fills the plan hash from the card fields', () => {
  const card = {
    kind: 'plan_card',
    cardId: 'card_1',
    planHash: 'not-a-real-hash',
    title: 'Promo bar',
    shopperSees: ['A bar at the top of every page'],
    merchantControls: ['Message', 'Code', 'Colours'],
    storeData: { reads: [], changes: [] },
    wontDo: ['Create discount codes'],
    scopes: [],
    acceptance: [{ id: 'AC1', text: 'Bar shows on the home page' }],
  };
  const turn = { message: undefined } as never;
  let out: ReturnType<typeof acceptMessage>;
  try {
    out = acceptMessage(turn, structuredClone(card));
  } catch (e) {
    assert.fail(`card rejected: ${(e as Error).message}`);
  }
  assert.equal(out.kind, 'plan_card');
  assert.equal((out as { planHash: string }).planHash, planHash(card as never));
});

test('emit_message accepts a publish card without a version hash; the freeze step sets the real one', () => {
  const card = {
    kind: 'publish_card',
    cardId: 'card_pub_1',
    version: '1.0.1',
    versionHash: 'placeholder',
    goesLive: ['A thank-you note on the order confirmation page'],
    canAccess: ['Its own saved settings only'],
  };
  const turn = { message: undefined } as never;
  let out: ReturnType<typeof acceptMessage>;
  try {
    out = acceptMessage(turn, structuredClone(card));
  } catch (e) {
    assert.fail(`card rejected: ${(e as Error).message}`);
  }
  assert.equal(out.kind, 'publish_card');
  assert.equal((out as { versionHash: string }).versionHash, '0'.repeat(64));
});
