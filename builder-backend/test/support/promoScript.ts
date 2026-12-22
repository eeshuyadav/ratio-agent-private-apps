import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type PlanScope, planHash } from '../../../contract/src/index.ts';
import type { FakeTurnContext } from '../../src/backend.ts';
import type { FakeScript, FakeStep } from '../../src/runner/protocol.ts';

const starter = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../starter');

export const PROMO_SLUG = 'promo-bar';
export const PROMO_VERSION = '1.0.0';

export const PROMO_QUESTION = {
  kind: 'question',
  questionId: 'q-placement',
  text: 'Where should the promo bar sit?',
  options: [
    { id: 'top', label: 'Top of every page' },
    { id: 'bottom', label: 'Bottom of every page' },
  ],
  allowFreeText: false,
  why: 'The layout of the bar depends on where it sits.',
};

export const PROMO_PLAN = (() => {
  const content = {
    title: 'Promo bar with a discount code',
    shopperSees: ['A bar at the top of every page with the discount code'],
    merchantControls: ['Bar text', 'Discount code', 'Background colour'],
    storeData: { reads: [] as string[], changes: [] as string[] },
    wontDo: ['Create discount codes'],
    acceptance: [
      { id: 'AC1', text: 'Shoppers see the bar with the code' },
      { id: 'AC2', text: 'The merchant can change the background colour' },
    ],
    scopes: [] as PlanScope[],
  };
  return { kind: 'plan_card' as const, cardId: 'plan-promo-1', planHash: planHash(content), ...content };
})();

const mem = (updates: Record<string, unknown>): FakeStep => ({ op: 'tool', name: 'record_memory', input: { updates } });
const emit = (message: unknown): FakeStep => ({ op: 'tool', name: 'emit_message', input: { message: message as Record<string, unknown> } });

export function promoManifest(slug = PROMO_SLUG): string {
  const m = JSON.parse(readFileSync(path.join(starter, 'manifest.json'), 'utf8')) as Record<string, unknown>;
  return `${JSON.stringify({ ...m, slug, name: 'Promo Bar' }, null, 2)}\n`;
}

export function promoScript(o: { slug?: string; version?: string } = {}): (c: FakeTurnContext) => FakeScript {
  const version = o.version ?? PROMO_VERSION;
  return (c) => {
    const ev = c.event.kind;
    const steps: FakeStep[] = [{ op: 'append', entries: [{ type: 'user', uuid: randomUUID(), message: { role: 'user', content: `${c.turnId}:${ev}` } }] }, { op: 'cost', usd: 0.01, inputTokens: 100, outputTokens: 20 }];
    if (ev === 'new_request') steps.push(mem({ state: { phase: 'discovery' }, conversationSummary: 'Merchant wants a promo bar.' }), emit(PROMO_QUESTION));
    else if (ev === 'answer') steps.push(mem({ plan: '# Plan\n\nPromo bar with a code and a colour.\n' }), emit(PROMO_PLAN));
    else if (ev === 'approval' && c.phase === 'plan_pending')
      steps.push({ op: 'builtin', name: 'Write', input: { file_path: 'manifest.json', content: promoManifest(o.slug) }, apply: true }, mem({ state: { phase: 'building' } }), emit({ kind: 'progress', text: 'Building the promo bar' }));
    else if (c.phase === 'building') steps.push({ op: 'tool', name: 'run_checks', input: {} }, mem({ state: { phase: 'testing' } }), emit({ kind: 'progress', text: 'Testing the promo bar' }));
    else if (c.phase === 'testing') steps.push(emit({ kind: 'test_report', passed: true, items: [{ name: 'Promo bar shows', type: 'screen', result: 'pass', screenshots: [] }] }));
    else if (c.phase === 'publish_pending') steps.push(emit({ kind: 'publish_card', cardId: 'publish-promo-1', version, versionHash: '0'.repeat(64), goesLive: ['A promo bar with your discount code'], canAccess: ['Nothing from your store data'] }));
    else steps.push(emit({ kind: 'problem', code: 'internal', what: `unexpected ${ev} in ${c.phase}`, next: 'stop', retrying: false }));
    return { steps };
  };
}
