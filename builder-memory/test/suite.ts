import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { describe, test } from 'node:test';
import { BuilderMemory, type BuilderMemoryOptions, MemoryError, type MemoryStorage, memoryKey } from '../src/index.ts';

export type Clock = { now: () => Date; advance: (ms: number) => void };

export function clock(start = Date.parse('2026-12-01T10:00:00.000Z')): Clock {
  let t = start;
  return { now: () => new Date(t), advance: (ms) => (t += ms) };
}

const code = (c: string) => (e: unknown) => e instanceof MemoryError && e.code === c;

const uid = () => `app-${randomBytes(4).toString('hex')}`;

export function memorySuite(backend: string, makeStorage: () => Promise<MemoryStorage> | MemoryStorage, extra: Partial<BuilderMemoryOptions> = {}): void {
  describe(`builder memory on ${backend}`, () => {
    const setup = async (o: { budgetChars?: number } = {}) => {
      const storage = await makeStorage();
      const c = clock();
      const mem = new BuilderMemory({ storage, now: c.now, leaseTtlMs: 60_000, ...extra, ...o });
      const appId = uid();
      await mem.createApp(appId, { storeId: 'store-1' }, '1.4.0', { a2a: { taskId: 'task-1', contextId: 'ctx-1' } });
      return { storage, c, mem, appId };
    };

    test('createApp writes a valid STATE and refuses a second create', async () => {
      const { mem, appId, storage } = await setup();
      const st = (await mem.readAll(appId)).state;
      assert.equal(st.phase, 'intake');
      assert.equal(st.kitVersion, '1.4.0');
      assert.deepEqual(st.merchant, { storeId: 'store-1', mid: null });
      assert.deepEqual(st.a2a, { taskId: 'task-1', contextId: 'ctx-1' });
      assert.ok(await storage.get(`apps/${appId}/.builder/STATE.json`));
      await assert.rejects(mem.createApp(appId, { storeId: 'store-1' }, '1.4.0'), code('already_exists'));
    });

    test('begin, end, begin again round-trips every file', async () => {
      const { mem, appId, storage, c } = await setup();
      await storage.put(`apps/${appId}/draft/src/popup.tsx`, 'x', {});
      await storage.put(`apps/${appId}/draft/manifest.json`, '{}', {});
      await storage.put(`apps/${appId}/releases/1.10.0/bundle.zip`, 'z', {});
      await storage.put(`apps/${appId}/releases/1.2.0/bundle.zip`, 'z', {});
      await storage.put(`apps/${appId}/releases/v1/bundle.zip`, 'z', {});
      const b1 = await mem.beginTurn(appId, 'turn-1');
      assert.equal(b1.kitVersion, '1.4.0');
      assert.deepEqual(b1.draftFiles, ['manifest.json', 'src/popup.tsx']);
      assert.deepEqual(b1.releases, ['1.2.0', '1.10.0']);
      c.advance(1000);
      const r = await mem.endTurn(appId, 'turn-1', {
        state: {
          phase: 'plan_pending',
          draftVersion: '1.1.0',
          merchant: { mid: 'mid-42' },
          openQuestion: { id: 'q1', text: 'Show on mobile too?', options: [{ id: 'yes', label: 'Yes' }, { id: 'no', label: 'No' }], askedAt: c.now().toISOString() },
        },
        decisions: [{ question: 'When should the popup show?', answer: 'After 5 seconds, only on product pages', reason: 'Merchant wants less noise' }],
        plan: 'A popup on product pages that offers 10% off after 5 seconds.',
        prd: '## Popup\nTrigger: timer 5000 ms on /products/*',
        conversationSummary: 'Merchant asked for an exit popup, then changed to a timed popup.',
      });
      assert.deepEqual(r.written, ['decisions', 'plan', 'prd', 'conversation', 'state']);
      assert.deepEqual(r.decisionIds, ['D1']);
      c.advance(1000);
      const b2 = await mem.beginTurn(appId, 'turn-2');
      assert.equal(b2.state.phase, 'plan_pending');
      assert.equal(b2.state.draftVersion, '1.1.0');
      assert.equal(b2.state.merchant.mid, 'mid-42');
      assert.equal(b2.state.lastTurnId, 'turn-1');
      assert.equal(b2.state.openQuestion?.id, 'q1');
      assert.equal(b2.plan?.trim(), 'A popup on product pages that offers 10% off after 5 seconds.');
      assert.match(b2.prd ?? '', /timer 5000 ms/);
      assert.equal(b2.decisions[0].answer, 'After 5 seconds, only on product pages');
      assert.equal(b2.decisions[0].turnId, 'turn-1');
      assert.match(b2.conversation ?? '', /timed popup/);
      assert.match(b2.prompt.markdown, /After 5 seconds, only on product pages/);
      assert.match(b2.prompt.markdown, /Waiting on the merchant/);
      assert.match(b2.prompt.markdown, /^<app_memory app=".*" kit="1.4.0">/);
      await mem.endTurn(appId, 'turn-2', { changelog: { version: '1.0.0', summary: 'popup waits 5 s' } });
      const b3 = await mem.beginTurn(appId, 'turn-3');
      assert.equal(b3.changelog[0].summary, 'popup waits 5 s');
      assert.match(b3.prompt.markdown, /- 1\.0\.0 \(\d{4}-\d{2}-\d{2}\): popup waits 5 s/);
      await mem.abortTurn(appId, 'turn-3');
    });

    test('context bundle stays within budget and trims oldest history first', async () => {
      const { mem, appId, storage } = await setup({ budgetChars: 6000 });
      for (let i = 0; i < 120; i++) await storage.put(`apps/${appId}/draft/src/file-${String(i).padStart(3, '0')}.ts`, 'x', {});
      await mem.beginTurn(appId, 't-fill');
      await mem.endTurn(appId, 't-fill', {
        plan: 'PLAN-MARKER: a timed popup.',
        decisions: Array.from({ length: 30 }, (_, i) => ({ question: `Question number ${i}?`, answer: `Answer ${i} `.repeat(8), reason: 'Because the merchant said so.' })),
        conversationSummary: `OLD-CONVO ${'chatter '.repeat(600)} NEW-CONVO`,
        prd: 'PRD '.repeat(1500),
      });
      for (let v = 1; v <= 20; v++) await mem.recordRelease(appId, `1.${v}.0`, `release number ${v}`);
      const b = await mem.beginTurn(appId, 't-check');
      assert.ok(b.prompt.chars <= 6000, `prompt is ${b.prompt.chars} chars`);
      assert.equal(b.prompt.chars, b.prompt.markdown.length);
      assert.equal(b.prompt.hardCut, false);
      assert.match(b.prompt.markdown, /PLAN-MARKER/);
      assert.match(b.prompt.markdown, /"appId"/);
      assert.match(b.prompt.markdown, /Answer 29/);
      assert.doesNotMatch(b.prompt.markdown, /Answer 0 /);
      assert.match(b.prompt.markdown, /Trimmed to fit/);
      const sections = b.prompt.trimmed.map((t) => t.section);
      for (const s of ['changelog', 'draftFiles', 'conversation', 'decisions', 'prd']) assert.ok(sections.includes(s as never), `${s} trimmed`);
      const dec = b.prompt.trimmed.find((t) => t.section === 'decisions');
      assert.ok(dec && dec.kept >= 1 && dec.total === 30);
      assert.match(b.prompt.markdown, /1\.20\.0/);

      const roomy = await mem.beginTurn(appId, 't-check', { budgetChars: 200_000 });
      assert.deepEqual(roomy.prompt.trimmed, []);
      assert.match(roomy.prompt.markdown, /Answer 0 /);

      const mid = await mem.beginTurn(appId, 't-check', { budgetChars: 20_000 });
      const midSections = mid.prompt.trimmed.map((t) => t.section);
      assert.ok(!midSections.includes('decisions'), 'decisions are kept while older history can still be trimmed');
      assert.deepEqual(midSections, ['changelog', 'draftFiles', 'conversation']);
      assert.match(mid.prompt.markdown, /NEW-CONVO/);
      assert.doesNotMatch(mid.prompt.markdown, /OLD-CONVO/);
      await mem.abortTurn(appId, 't-check');
    });

    test('a held lease refuses a second beginTurn, an expired lease can be taken over', async () => {
      const { mem, appId, c } = await setup();
      await mem.beginTurn(appId, 'turn-a');
      await assert.rejects(mem.beginTurn(appId, 'turn-b'), code('lease_held'));
      c.advance(30_000);
      await assert.rejects(mem.beginTurn(appId, 'turn-b'), code('lease_held'));
      c.advance(31_000);
      const b = await mem.beginTurn(appId, 'turn-b');
      assert.equal(b.turnId, 'turn-b');
      await assert.rejects(mem.endTurn(appId, 'turn-a', { conversationSummary: 'stale' }), code('lease_lost'));
      await mem.endTurn(appId, 'turn-b', { conversationSummary: 'fresh' });
      assert.equal((await mem.readAll(appId)).conversation?.trim(), 'fresh');
      await assert.rejects(mem.endTurn(appId, 'turn-b', {}), code('lease_lost'));
      await mem.beginTurn(appId, 'turn-c');
      await mem.abortTurn(appId, 'turn-c');
      await mem.beginTurn(appId, 'turn-d');
      await mem.abortTurn(appId, 'turn-d');
    });

    test('renewLease keeps a long turn alive past the original expiry', async () => {
      const { mem, appId, c } = await setup();
      await mem.beginTurn(appId, 'long');
      c.advance(50_000);
      await mem.renewLease(appId, 'long');
      c.advance(50_000);
      await assert.rejects(mem.beginTurn(appId, 'other'), code('lease_held'));
      await mem.endTurn(appId, 'long', {});
    });

    test('concurrent beginTurn calls: exactly one wins', async () => {
      const { mem, appId } = await setup();
      const results = await Promise.allSettled(Array.from({ length: 8 }, (_, i) => mem.beginTurn(appId, `race-${i}`)));
      const won = results.filter((r) => r.status === 'fulfilled');
      assert.equal(won.length, 1);
      for (const r of results) if (r.status === 'rejected') assert.ok(code('lease_held')(r.reason), String(r.reason));
      await mem.abortTurn(appId, (won[0] as PromiseFulfilledResult<{ turnId: string }>).value.turnId);
    });

    test('a conflicting write is detected and nothing is overwritten', async () => {
      const { mem, appId, storage } = await setup();
      await mem.beginTurn(appId, 't1');
      await mem.endTurn(appId, 't1', { plan: 'original plan', decisions: [{ question: 'Colour?', answer: 'Blue', reason: 'brand' }] });
      await mem.beginTurn(appId, 't2');
      const planKey = memoryKey(appId, 'plan');
      const rogue = await storage.get(planKey);
      await storage.put(planKey, 'rogue plan\n', { ifMatch: rogue!.etag });
      await assert.rejects(
        mem.endTurn(appId, 't2', { plan: 'my plan', decisions: [{ question: 'Size?', answer: 'Large', reason: 'visibility' }] }),
        (e: unknown) => code('conflict')(e) && (e as MemoryError).details?.file === 'plan',
      );
      const after = await mem.readAll(appId);
      assert.equal(after.plan, 'rogue plan\n');
      assert.deepEqual(after.decisions.map((d) => d.answer), ['Blue']);
      assert.equal(after.state.lastTurnId, 't1');
      const b = await mem.beginTurn(appId, 't3');
      assert.equal(b.plan, 'rogue plan\n');
      await mem.abortTurn(appId, 't3');
    });

    test('a write that races between preflight and put is caught by the conditional put', async () => {
      const { mem, appId, storage } = await setup();
      await mem.beginTurn(appId, 't1');
      const stateKey = memoryKey(appId, 'state');
      const realPut = storage.put.bind(storage);
      let injected = false;
      storage.put = async (key, body, cond, ct) => {
        if (!injected && key === stateKey) {
          injected = true;
          const cur = await storage.get(stateKey);
          await realPut(stateKey, cur!.body.replace('"intake"', '"discovery"'), { ifMatch: cur!.etag });
        }
        return realPut(key, body, cond, ct);
      };
      try {
        await assert.rejects(mem.endTurn(appId, 't1', { state: { phase: 'building' } }), code('conflict'));
      } finally {
        storage.put = realPut;
      }
      assert.equal((await mem.readAll(appId)).state.phase, 'discovery');
    });

    test('append-only files keep every earlier entry, even when an update conflicts', async () => {
      const { mem, appId, storage } = await setup();
      for (let i = 1; i <= 3; i++) {
        await mem.beginTurn(appId, `t${i}`);
        await mem.endTurn(appId, `t${i}`, { decisions: [{ question: `Q${i}?`, answer: `A${i}`, reason: 'r' }] });
      }
      await mem.recordDecision(appId, 'helper-1', { question: 'Q4?', answer: 'A4', reason: 'r' });
      await mem.recordRelease(appId, '1.0.0', 'first release');
      await mem.recordRelease(appId, '1.0.1', 'popup waits 10 s');

      await mem.beginTurn(appId, 't-conflict');
      await mem.recordDecision(appId, 'outsider', { question: 'Q5?', answer: 'A5', reason: 'r' }).catch(() => undefined);
      const decKey = memoryKey(appId, 'decisions');
      const cur = await storage.get(decKey);
      await storage.put(decKey, cur!.body.replace(/<!-- entry .*"id":"D4".* -->\n?/, ''), { ifMatch: cur!.etag });
      await assert.rejects(mem.endTurn(appId, 't-conflict', { decisions: [{ question: 'Q6?', answer: 'A6', reason: 'r' }] }), code('conflict'));

      await storage.put(decKey, cur!.body, {});
      const all = await mem.readAll(appId);
      assert.deepEqual(all.decisions.map((d) => d.answer), ['A1', 'A2', 'A3', 'A4']);
      assert.deepEqual(all.changelog.map((c) => c.version), ['1.0.0', '1.0.1']);

      await mem.beginTurn(appId, 't-dup');
      await assert.rejects(mem.endTurn(appId, 't-dup', { decisions: [{ id: 'D1', question: 'Q1?', answer: 'changed', reason: 'r' }] }), code('append_only_violation'));
      await assert.rejects(mem.endTurn(appId, 't-dup', { changelog: { version: '1.0.1', summary: 'rewritten' } }), code('append_only_violation'));
      const r = await mem.endTurn(appId, 't-dup', { changelog: { version: '1.0.0', summary: 'first release' }, decisions: [{ id: 'D1', question: 'Q1?', answer: 'A1', reason: 'r' }, { question: 'Q7?', answer: 'A7', reason: 'r' }] });
      assert.deepEqual(r.decisionIds, ['D1', 'D5']);
      assert.deepEqual(r.written, ['decisions', 'state']);
      const final = await mem.readAll(appId);
      assert.deepEqual(final.decisions.map((d) => d.id), ['D1', 'D2', 'D3', 'D4', 'D5']);
      await assert.rejects(mem.recordRelease(appId, '1.0.1', 'again'), code('invalid_input'));
    });

    test('bad appIds and path traversal are rejected', async () => {
      const { mem, storage } = await setup();
      for (const bad of ['', 'ab', '../etc', 'a/b', 'App-Upper', '..', 'x'.repeat(65), 'a\\b', 'app..x/..', '-lead', 'app id']) {
        await assert.rejects(mem.createApp(bad, { storeId: 's' }, '1.0.0'), code('invalid_app_id'), bad);
        await assert.rejects(mem.beginTurn(bad, 't1'), code('invalid_app_id'), bad);
      }
      const { appId } = await setup();
      for (const bad of ['../x', 'a/b', '..', '', 'x'.repeat(200)]) await assert.rejects(mem.beginTurn(appId, bad), code('invalid_turn_id'), bad);
      await assert.rejects(storage.get('apps/../../etc/passwd'), code('invalid_path'));
      await assert.rejects(storage.put('apps/x/../../../evil', 'x', {}), code('invalid_path'));
      await assert.rejects(storage.list('../'), code('invalid_path'));
      await assert.rejects(storage.get('/etc/passwd'), code('invalid_path'));
    });

    test('secrets are stripped before anything is written', async () => {
      const { mem, appId, storage, c } = await setup();
      await mem.beginTurn(appId, 't1');
      const r = await mem.endTurn(appId, 't1', {
        decisions: [{ question: 'Which API key should the app use?', answer: 'use api_key=sk_live_abcdefghijklmnop1234 please', reason: 'merchant pasted it' }],
        plan: 'Connect with token ghp_abcdefghijklmnopqrstuvwxyz0123456789',
        conversationSummary: 'DB is mysql://admin:hunter2@db.internal/shop and AWS AKIAABCDEFGHIJKLMNOP',
        state: { openQuestion: { id: 'q1', text: 'Is password: hunter2 still valid?', options: [{ id: 'yes', label: 'Yes, password: hunter2' }, { id: 'no', label: 'No' }], askedAt: c.now().toISOString() } },
      });
      assert.ok(r.redactions >= 5, `redactions ${r.redactions}`);
      const raw = (await Promise.all(['decisions', 'plan', 'conversation', 'state'].map((f) => storage.get(memoryKey(appId, f as 'plan'))))).map((o) => o!.body).join('\n');
      for (const s of ['sk_live_abcdefghijklmnop1234', 'ghp_abcdefghijklmnopqrstuvwxyz0123456789', 'hunter2', 'AKIAABCDEFGHIJKLMNOP']) assert.ok(!raw.includes(s), `${s} leaked`);
      assert.match(raw, /\[REDACTED\]/);
      const b = await mem.beginTurn(appId, 't2');
      assert.ok(!b.prompt.markdown.includes('hunter2'));
      await mem.abortTurn(appId, 't2');
    });

    test('schema validation rejects bad updates and bad stored state', async () => {
      const { mem, appId, storage } = await setup();
      await mem.beginTurn(appId, 't1');
      await assert.rejects(mem.endTurn(appId, 't1', { state: { phase: 'shipping' as never } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { phase: 'paused' as never } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { kitVersion: '2.0.0' } as never }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { liveVersion: 3 as never } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { decisions: [{ question: '', answer: 'a', reason: 'r' }] }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { changelog: { version: '1.0.0', summary: 'two\nlines' } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { bogus: 1 } as never), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { plan: 'x'.repeat(20_000) }), code('too_large'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { work: { plan: { approvedHash: 'a'.repeat(64) } } as never } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { work: { plan: { hash: 'not-a-hash' } } } }), code('invalid_input'));
      await assert.rejects(mem.endTurn(appId, 't1', { state: { openQuestion: { id: 'q', text: 'x', options: [{ id: 'a', label: 'A' }], askedAt: '2026-12-01T10:00:00.000Z' } } }), code('invalid_input'));
      await mem.endTurn(appId, 't1', { state: { phase: 'discovery' } });

      const key = memoryKey(appId, 'state');
      const cur = await storage.get(key);
      const st = JSON.parse(cur!.body);
      await storage.put(key, JSON.stringify({ ...st, phase: 'shipping' }), {});
      await assert.rejects(mem.beginTurn(appId, 't2'), code('invalid_state'));
      await storage.put(key, JSON.stringify({ ...st, schemaVersion: 2 }), {});
      await assert.rejects(mem.beginTurn(appId, 't2'), code('invalid_state'));
      await storage.put(key, JSON.stringify({ ...st, extra: true }), {});
      await assert.rejects(mem.beginTurn(appId, 't2'), code('invalid_state'));
      await storage.put(key, cur!.body, {});
      const ok = await mem.beginTurn(appId, 't2');
      assert.equal(ok.state.phase, 'discovery');
      await mem.abortTurn(appId, 't2');
      await assert.rejects(mem.beginTurn('app-missing', 't1'), code('not_found'));
    });

    test('kit version is pinned until upgradeKit, which records a decision', async () => {
      const { mem, appId } = await setup();
      await mem.beginTurn(appId, 't1');
      await mem.endTurn(appId, 't1', { state: { phase: 'building' } });
      assert.equal((await mem.readAll(appId)).state.kitVersion, '1.4.0');
      const st = await mem.upgradeKit(appId, 't-kit', '1.5.0', 'Needs the new timer API');
      assert.equal(st.kitVersion, '1.5.0');
      const all = await mem.readAll(appId);
      assert.match(all.decisions.at(-1)!.question, /kit 1.4.0 to kit 1.5.0/);
    });

    test('pause and resume restore the previous phase', async () => {
      const { mem, appId } = await setup();
      await mem.beginTurn(appId, 't1');
      await mem.endTurn(appId, 't1', { state: { phase: 'building' } });
      const p = await mem.pause(appId, { reason: 'Merchant is on holiday until January' });
      assert.equal(p.phase, 'paused');
      assert.equal(p.pausedFrom, 'building');
      await assert.rejects(mem.pause(appId), code('invalid_input'));
      const b = await mem.beginTurn(appId, 't2');
      assert.equal(b.state.phase, 'paused');
      await assert.rejects(mem.endTurn(appId, 't2', { state: { phase: 'testing' } }), code('invalid_input'));
      const r = await mem.resume(appId, { turnId: 't2' });
      assert.equal(r.phase, 'building');
      assert.equal(r.pausedFrom, null);
      await mem.endTurn(appId, 't2', { state: { phase: 'testing' } });
      assert.equal((await mem.readAll(appId)).state.phase, 'testing');
      await assert.rejects(mem.resume(appId), code('invalid_input'));
      assert.match((await mem.readAll(appId)).decisions[0].answer, /holiday/);
    });

    test('gates open only through recordApproval with the current hash', async () => {
      const { mem, appId } = await setup();
      const plan = 'a'.repeat(64);
      const release = 'b'.repeat(64);
      await mem.beginTurn(appId, 't1');
      await mem.endTurn(appId, 't1', { state: { phase: 'plan_pending', work: { plan: { cardId: 'plan-1', hash: plan } } } });
      await assert.rejects(mem.recordApproval(appId, 't2', 'plan', { hash: plan, verified: false, decision: 'approve' }), code('invalid_input'));
      await assert.rejects(mem.recordApproval(appId, 't2', 'plan', { hash: 'c'.repeat(64), verified: true, decision: 'approve' }), code('invalid_input'));
      await assert.rejects(mem.recordApproval(appId, 't2', 'publish', { hash: release, verified: true, decision: 'approve' }), code('invalid_input'));
      const st = await mem.recordApproval(appId, 't2', 'plan', { hash: plan, verified: true, decision: 'approve' });
      assert.equal(st.work.plan.approvedHash, plan);
      await mem.beginTurn(appId, 't3');
      await mem.endTurn(appId, 't3', { state: { phase: 'publish_pending', work: { release: { cardId: 'publish-1', version: '1.0.0', hash: release, testsPassed: false } } } });
      await assert.rejects(mem.recordApproval(appId, 't4', 'publish', { hash: release, verified: true, decision: 'approve' }), code('invalid_input'));
      await mem.beginTurn(appId, 't5');
      await mem.endTurn(appId, 't5', { state: { work: { release: { testsPassed: true } } } });
      const done = await mem.recordApproval(appId, 't6', 'publish', { hash: release, verified: true, decision: 'approve' });
      assert.equal(done.work.release.approvedHash, release);
      assert.equal(done.work.plan.approvedHash, plan);
      await mem.beginTurn(appId, 't7');
      const edited = await mem.endTurn(appId, 't7', { state: { work: { plan: { hash: 'd'.repeat(64) } } } });
      assert.notEqual(edited.state.work.plan.approvedHash, edited.state.work.plan.hash);
    });

    test('recordRelease moves the app live and appends to the changelog', async () => {
      const { mem, appId } = await setup();
      await mem.beginTurn(appId, 't1');
      await mem.endTurn(appId, 't1', { state: { phase: 'publish_pending', draftVersion: '1.3.0' } });
      const st = await mem.recordRelease(appId, '1.3.0', 'popup waits 10 s');
      assert.equal(st.phase, 'live');
      assert.equal(st.liveVersion, '1.3.0');
      assert.equal(st.draftVersion, null);
      const all = await mem.readAll(appId);
      assert.deepEqual(all.changelog.map((c) => [c.version, c.summary]), [['1.3.0', 'popup waits 10 s']]);
      await assert.rejects(mem.recordRelease(appId, '1.2.9', 'older'), code('invalid_input'));
      await assert.rejects(mem.recordRelease(appId, '1.3.0', 'same'), code('invalid_input'));
      await assert.rejects(mem.recordRelease(appId, '4', 'not semver'), code('invalid_input'));
      const next = await mem.recordRelease(appId, '1.10.0', 'numeric not lexical order');
      assert.equal(next.liveVersion, '1.10.0');
    });
  });
}
