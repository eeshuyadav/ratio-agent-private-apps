import assert from 'node:assert/strict';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { dashboardKeysFromJwks, verifyApproval } from '../../a2a/src/approval.ts';
import type { BuilderBackend, BuilderContext, BuilderInput } from '../../a2a/src/backend.ts';
import { parseSend, validateOutput } from '../../a2a/src/contract.ts';
import { Engine } from '../../a2a/src/engine.ts';
import { A2aError } from '../../a2a/src/errors.ts';
import { ScriptedFakeBackend } from '../../a2a/src/fakeBackend.ts';
import { SqliteRepository } from '../../a2a/src/store.ts';
import type { Principal } from '../../a2a/src/types.ts';
import { approvalMessage as kitApprovalMessage, planHash as kitPlanHash, versionHash as kitVersionHash } from '../../builder-kit/protocol/hash.ts';
import { FsStorage } from '../../builder-memory/src/fsStorage.ts';
import { BuilderMemory } from '../../builder-memory/src/memory.ts';
import { validateState } from '../../builder-memory/src/schema.ts';
import { compareSemver, type BuilderOutput, type PlanCard, type Schema, toTurnInput, type TurnInput, validate, validateBackendEvent, validateStepEvent } from '../src/index.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const repo = path.resolve(root, '..');
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const dir = (p: string) =>
  readdirSync(p)
    .filter((f) => f.endsWith('.json'))
    .map((f) => ({ name: f, value: json(path.join(p, f)) }));

const messages = json(path.join(root, 'schema/messages.schema.json')) as Schema;
const stateSchema = json(path.join(root, 'schema/state.schema.json')) as Schema;
const turnSchema = json(path.join(root, 'schema/turn-input.schema.json')) as Schema;
const eventSchema = json(path.join(root, 'schema/backend-events.schema.json')) as Schema;
const stepSchema = json(path.join(root, 'schema/step-event.schema.json')) as Schema;
const asOutput = (v: unknown) => validate(messages, v, { $ref: '#/$defs/BuilderOutput' });
const asInput = (v: unknown) => validate(messages, v, { $ref: '#/$defs/AryaInput' });

const STORE = 'store-0001';
const USER = 'user-0001';
const principal: Principal = { clientId: 'arya-test', storeId: STORE, userId: USER, mid: null, scopes: ['app.build', 'app.edit', 'app.read'] };

function envelope(data: unknown, taskId?: string): unknown {
  return {
    message: {
      messageId: randomUUID(),
      role: 'ROLE_USER',
      parts: [{ data }],
      ...(taskId ? { taskId } : {}),
      metadata: { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web' } },
    },
  };
}

function dashboard() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = 'dash-test';
  return { privateKey, kid, keys: dashboardKeysFromJwks({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid }] }) };
}

function signedApproval(dash: ReturnType<typeof dashboard>, cardId: string, hash: string, signedAt: string) {
  const value = sign(null, Buffer.from(kitApprovalMessage({ cardId, hash, decision: 'approve', storeId: STORE, signedAt }), 'utf8'), dash.privateKey).toString('base64url');
  return { kind: 'approval' as const, cardId, hash, decision: 'approve' as const, signature: { kid: dash.kid, signedAt, value } };
}

for (const { name, value } of dir(path.join(root, 'examples/outputs'))) {
  test(`contract output example ${name} passes the shared schema and the a2a validator unchanged`, () => {
    assert.deepEqual(asOutput(value), []);
    assert.deepEqual(validateOutput(value), value);
  });
}

for (const { name, value } of dir(path.join(root, 'examples/inputs'))) {
  test(`contract input example ${name} passes the shared schema and the a2a parser`, () => {
    assert.deepEqual(asInput(value), []);
    const parsed = parseSend(envelope(value, value.kind === 'new_request' ? undefined : 'task_1'), 'builder');
    assert.equal(parsed.input.kind, value.kind);
  });
}

for (const { name, value } of dir(path.join(root, 'examples/invalid'))) {
  test(`invalid example ${name} is refused by the shared schema and by the a2a validator`, () => {
    assert.notDeepEqual(asOutput(value), []);
    assert.throws(() => validateOutput(value));
  });
}

for (const { name, value } of dir(path.join(repo, 'builder-kit/protocol/examples'))) {
  test(`kit protocol example ${name} passes the shared schema and the a2a validator`, () => {
    assert.deepEqual(asOutput(value), []);
    assert.deepEqual(validateOutput(value), value);
  });
}

for (const { name, value } of dir(path.join(root, 'examples/events'))) {
  test(`backend event example ${name} passes the events schema, the validator and the turn input schema`, () => {
    assert.deepEqual(validate(eventSchema, value), []);
    assert.deepEqual(validateBackendEvent(value), value);
    const turn = toTurnInput(value, { taskId: 'task_1', turnId: 'turn-1', appId: value.appId, merchant: { storeId: STORE, mid: null, userId: USER }, intent: 'app.edit', publishedVersion: value.version });
    assert.deepEqual(validate(turnSchema, turn), []);
  });
}

for (const { name, value } of dir(path.join(root, 'examples/events/invalid'))) {
  test(`invalid backend event ${name} is refused by the events schema and the validator`, () => {
    assert.notDeepEqual(validate(eventSchema, value), []);
    assert.throws(() => validateBackendEvent(value));
  });
}

test('backend events are not A2A messages', () => {
  for (const { value } of dir(path.join(root, 'examples/events'))) {
    assert.notDeepEqual(asOutput(value), []);
    assert.notDeepEqual(asInput(value), []);
    assert.throws(() => validateOutput(value));
  }
});

for (const { name, value } of dir(path.join(root, 'examples/steps'))) {
  test(`step example ${name} passes the step schema and the validator, and is not an A2A message`, () => {
    assert.deepEqual(validate(stepSchema, value), []);
    assert.deepEqual(validateStepEvent(value), value);
    assert.notDeepEqual(asOutput(value), []);
    assert.throws(() => validateOutput(value));
  });
}

for (const { name, value } of dir(path.join(root, 'examples/steps/invalid'))) {
  test(`invalid step ${name} is refused by the step schema and the validator`, () => {
    assert.notDeepEqual(validate(stepSchema, value), []);
    assert.throws(() => validateStepEvent(value));
  });
}

test('the step validator refuses labels that look like secrets', () => {
  const base = { seq: 1, at: '2026-12-23T10:00:00.000Z', kind: 'run' };
  for (const label of ['Running sk-ant-api03-abcdefghijklmnop', 'token=abc123', 'Bearer eyJhbGciOiJFZERTQSJ9.eyJzdWIiOiJ4In0', 'ghp_abcdefghijklmnopqrstu', 'x'.repeat(40)]) {
    assert.throws(() => validateStepEvent({ ...base, label }), /secret/, label);
  }
  for (const label of ['Editing src/handlers/settings.ts', 'Editing src/components/admin/SettingsFormWithPreview.tsx', 'Editing src/lib/tokens.ts', 'Using skill: builder']) assert.equal(validateStepEvent({ ...base, label }).label, label);
});

test('compareSemver orders numerically and refuses non-semver', () => {
  assert.equal(compareSemver('1.10.0', '1.9.9'), 1);
  assert.equal(compareSemver('1.0.0', '1.0.0'), 0);
  assert.equal(compareSemver('0.9.0', '1.0.0'), -1);
  assert.deepEqual(['1.10.0', '1.2.0', '0.1.0', '1.2.10'].sort(compareSemver), ['0.1.0', '1.2.0', '1.2.10', '1.10.0']);
  assert.throws(() => compareSemver('v1', '1.0.0'));
  assert.throws(() => compareSemver('01.0.0', '1.0.0'));
});

test('the kit schema copies are byte-identical to contract/schema', () => {
  for (const f of ['messages.schema.json', 'turn-input.schema.json', 'state.schema.json', 'backend-events.schema.json']) {
    assert.equal(readFileSync(path.join(repo, 'builder-kit/protocol', f), 'utf8'), readFileSync(path.join(root, 'schema', f), 'utf8'), f);
  }
});

test('STATE.json written by builder-memory matches the shared schema at every step', async () => {
  const storage = new FsStorage(mkdtempSync(path.join(tmpdir(), 'contract-mem-')));
  let t = Date.parse('2026-12-23T10:00:00.000Z');
  const mem = new BuilderMemory({ storage, now: () => new Date((t += 1000)) });
  const appId = 'app_7f3a9c';
  const states: unknown[] = [];
  const read = async () => JSON.parse((await storage.get(`apps/${appId}/.builder/STATE.json`))!.body);
  await mem.createApp(appId, { storeId: STORE }, '0.2.0', { a2a: { taskId: 'task_1', contextId: appId } });
  states.push(await read());
  const card = json(path.join(root, 'examples/outputs/plan_card.json')) as PlanCard;
  const question = json(path.join(root, 'examples/outputs/question.json'));
  await mem.beginTurn(appId, 'turn-1');
  await mem.endTurn(appId, 'turn-1', {
    state: { phase: 'discovery', openQuestion: { id: question.questionId, text: question.text, options: question.options, askedAt: '2026-12-23T10:00:05.000Z' } },
  });
  states.push(await read());
  await mem.beginTurn(appId, 'turn-2');
  await mem.endTurn(appId, 'turn-2', {
    state: { phase: 'plan_pending', openQuestion: null, work: { plan: { cardId: card.cardId, hash: kitPlanHash(card) }, slices: [{ id: 'S1', title: 'settings and admin', status: 'todo' }] } },
  });
  states.push(await read());
  await mem.recordApproval(appId, 'turn-3', 'plan', { hash: card.planHash, verified: true, decision: 'approve' });
  states.push(await read());
  await mem.beginTurn(appId, 'turn-4');
  await mem.endTurn(appId, 'turn-4', { state: { phase: 'reviewing', work: { attempts: { turns: 4, fix: { AC2: 1 } } } } });
  await mem.pause(appId, { turnId: 'turn-5' });
  states.push(await read());
  for (const s of states) assert.deepEqual(validate(stateSchema, s), []);
  assert.equal((states[3] as { work: { plan: { approvedHash: string } } }).work.plan.approvedHash, card.planHash);
});

test('the kit state.md example passes builder-memory validation and the shared schema', () => {
  const md = readFileSync(path.join(repo, 'builder-kit/protocol/state.md'), 'utf8');
  const example = JSON.parse(/```json\n([\s\S]*?)\n```/.exec(md)![1]);
  assert.deepEqual(validate(stateSchema, example), []);
  assert.deepEqual(validateState(example), example);
});

test('the kit plan hash and the a2a approval check agree on a sample plan', () => {
  const dash = dashboard();
  const card = json(path.join(root, 'examples/outputs/plan_card.json')) as PlanCard;
  const hash = kitPlanHash(card);
  assert.equal(hash, card.planHash);
  const now = Date.parse('2026-12-23T10:00:00.000Z');
  const approval = signedApproval(dash, card.cardId, hash, new Date(now).toISOString());
  assert.deepEqual(asInput(approval), []);
  assert.deepEqual(verifyApproval(approval, STORE, dash.keys, now), { ok: true });
  assert.deepEqual(verifyApproval(approval, 'store-0002', dash.keys, now), { ok: false, reason: 'signature' });
  const edited = { ...card, wontDo: [...card.wontDo, 'Run on weekends'] };
  assert.notEqual(kitPlanHash(edited), hash);
  assert.throws(() => validateOutput(edited), /planHash/);
  assert.deepEqual(validateOutput({ ...edited, planHash: kitPlanHash(edited) }).kind, 'plan_card');
  const v = { planHash: hash, version: '1.0.0', manifestSha256: 'a'.repeat(64), bundleSha256: 'b'.repeat(64) };
  assert.match(kitVersionHash(v), /^[0-9a-f]{64}$/);
  assert.notEqual(kitVersionHash(v), kitVersionHash({ ...v, version: '1.0.1' }));
});

class Recorder implements BuilderBackend {
  readonly name = 'recorder';
  readonly turns: TurnInput[] = [];
  readonly outputs: BuilderOutput[] = [];
  readonly states: unknown[] = [];
  private readonly inner = new ScriptedFakeBackend({ stepMs: 0, now: () => Date.parse('2026-12-23T10:00:00.000Z') });
  async handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    this.turns.push(toTurnInput(input, ctx));
    const wrapped: BuilderContext = {
      ...ctx,
      emit: async (out) => {
        this.outputs.push(out);
        await ctx.emit(out);
        const raw = await ctx.memory.read('.builder/STATE.json');
        if (raw) this.states.push(JSON.parse(raw));
      },
    };
    await this.inner.handle(input, wrapped);
  }
}

test('a full a2a run: every output, turn input and STATE.json matches the contract, and kit hashes open both gates', async () => {
  const now = Date.parse('2026-12-23T10:00:00.000Z');
  const dash = dashboard();
  const backend = new Recorder();
  const engine = new Engine({ repo: new SqliteRepository(':memory:'), backend, dashboardKeys: dash.keys, metadataKey: 'builder', now: () => now });
  const send = async (data: unknown, taskId?: string) => {
    const r = await engine.send(principal, parseSend(envelope(data, taskId), 'builder'));
    await new Promise((resolve) => setImmediate(resolve));
    await engine.idle();
    return r.task.id;
  };
  const openCard = async (taskId: string) => {
    const t = await engine.repo.getTask(taskId);
    assert.ok(t?.open && t.open.kind !== 'question');
    const artifact = (await engine.repo.artifacts(taskId)).find((a) => a.metadata.kind === t.open!.kind && a.artifactId.endsWith(t.open!.id));
    return artifact!.parts[0].data as BuilderOutput;
  };

  const taskId = await send(json(path.join(root, 'examples/inputs/new_request.json')));
  await send({ kind: 'answer', questionId: 'q-audience', optionIds: ['returning'] }, taskId);
  const plan = (await openCard(taskId)) as PlanCard;
  assert.equal(plan.kind, 'plan_card');
  assert.equal(kitPlanHash(plan), plan.planHash);

  const forged = signedApproval(dash, plan.cardId, kitPlanHash({ ...plan, wontDo: ['Nothing'] }), new Date(now).toISOString());
  await assert.rejects(send(forged, taskId), (e: unknown) => e instanceof A2aError && e.code === 'hash_mismatch');

  await send(signedApproval(dash, plan.cardId, kitPlanHash(plan), new Date(now).toISOString()), taskId);
  const pub = await openCard(taskId);
  assert.equal(pub.kind, 'publish_card');
  await send(signedApproval(dash, pub.cardId, pub.versionHash, new Date(now).toISOString()), taskId);

  const task = await engine.repo.getTask(taskId);
  assert.equal(task?.state, 'TASK_STATE_COMPLETED');
  assert.deepEqual(
    backend.outputs.map((o) => o.kind),
    ['progress', 'question', 'progress', 'plan_card', 'progress', 'preview', 'progress', 'test_report', 'publish_card', 'progress', 'install_ready', 'done'],
  );
  for (const o of backend.outputs) assert.deepEqual(asOutput(o), [], o.kind);
  for (const t of backend.turns) assert.deepEqual(validate(turnSchema, t), [], t.event.kind);
  const approvals = backend.turns.filter((t) => t.event.kind === 'approval');
  assert.equal(approvals.length, 2);
  for (const a of approvals) assert.equal(a.event.kind === 'approval' && a.event.verified, true);
  assert.ok(backend.states.length > 0);
  for (const s of backend.states) assert.deepEqual(validate(stateSchema, s), []);
  const final = JSON.parse((await engine.repo.readMemory(task!.appId, '.builder/STATE.json'))!);
  assert.deepEqual(validate(stateSchema, final), []);
  assert.equal(final.work.plan.approvedHash, plan.planHash);
  assert.equal(final.work.release.approvedHash, pub.kind === 'publish_card' ? pub.versionHash : null);
});
