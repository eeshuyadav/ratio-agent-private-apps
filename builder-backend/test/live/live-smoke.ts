import { randomUUID } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSend } from '../../../a2a/src/contract.ts';
import { Engine } from '../../../a2a/src/engine.ts';
import { SqliteRepository } from '../../../a2a/src/store.ts';
import type { BuilderOutput } from '../../../a2a/src/types.ts';
import { type Schema, validate } from '../../../contract/src/jsonschema.ts';
import { FsStorage } from '../../../builder-memory/src/fsStorage.ts';
import { BuilderMemory } from '../../../builder-memory/src/memory.ts';
import { SdkBuilderBackend } from '../../src/backend.ts';
import { CallbackServer } from '../../src/callbackServer.ts';
import { loadBackendConfig } from '../../src/config.ts';
import { loadKit } from '../../src/kit.ts';
import { SqliteBuilderRepository } from '../../src/repo.ts';
import { E2BSandboxProvider } from '../../src/sandbox.ts';
import { TurnTokens } from '../../src/tokens.ts';
import type { TurnTrace } from '../../src/trace.ts';
import { TurnRegistry } from '../../src/turnRegistry.ts';
import { dashboard, principal, STORE, USER } from '../harness.ts';

if (process.env.BUILDER_LIVE !== '1') {
  console.log('skipped: set BUILDER_LIVE=1 to run one real turn in E2B (costs money)');
  process.exit(0);
}
const cfg = loadBackendConfig();
const need = { E2B_API_KEY: cfg.e2bApiKey, BUILDER_TOKEN_SECRET: cfg.tokenSecret, BUILDER_PUBLIC_URL: cfg.publicUrl, BUILDER_LLM_BASE_URL: cfg.llmBaseUrl };
const missing = Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);

const dir = mkdtempSync(path.join(tmpdir(), 'builder-live-'));
const storage = new FsStorage(path.join(dir, 'memory'));
const repo = new SqliteBuilderRepository(path.join(dir, 'builder.db'));
const tokens = new TurnTokens(cfg.tokenSecret as string);
const registry = new TurnRegistry();
const server = new CallbackServer({ repo, tokens, registry });
await server.listen(cfg.callbackPort, cfg.callbackHost);
const sandboxes = new E2BSandboxProvider({ apiKey: cfg.e2bApiKey as string, template: cfg.template, timeoutMs: 15 * 60_000 });
const traces: TurnTrace[] = [];
const outputs: BuilderOutput[] = [];
const backend = new SdkBuilderBackend({
  repo,
  memory: new BuilderMemory({ storage }),
  storage,
  sandboxes,
  tokens,
  registry,
  kit: loadKit(cfg.kitDir),
  callbackBaseUrl: cfg.publicUrl as string,
  llmBaseUrl: cfg.llmBaseUrl as string,
  models: cfg.models,
  budgetUsd: Number(process.env.BUILDER_LIVE_BUDGET_USD ?? 1),
  maxChainedTurns: 1,
  maxTurns: 20,
  maxLimitGrants: 0,
  watchdog: { shortMs: 240_000, longMs: 240_000 },
  onTrace: (t) => traces.push(t),
});
const engine = new Engine({
  repo: new SqliteRepository(':memory:'),
  backend: { name: backend.name, handle: (i, c) => backend.handle(i, { ...c, emit: async (o) => { outputs.push(o); await c.emit(o); } }) },
  dashboardKeys: dashboard().keys,
  metadataKey: 'builder',
});
const schema = JSON.parse(readFileSync(new URL('../../../contract/schema/messages.schema.json', import.meta.url), 'utf8')) as Schema;
const outputSchema = { $ref: '#/$defs/BuilderOutput' } as Schema;
const meta = { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web' } };
const report = (label: string, t0: number, from: number) => ({
  label,
  seconds: Math.round((Date.now() - t0) / 1000),
  outputs: outputs.slice(from).map((o) => ({ output: o, schemaErrors: validate(schema, (o as { message?: unknown }).message ?? o, outputSchema) })),
  traces: traces.slice(from ? -1 : 0).map((t) => ({ turnId: t.turnId, outcome: t.outcome, failure: t.failure, tools: t.tools, denials: t.denials, usage: t.usage, events: t.events.slice(0, 60) })),
});
let taskId: string | undefined;
try {
  const t0 = Date.now();
  const text = process.env.BUILDER_LIVE_REQUEST ?? 'Show a promo bar with a discount code on my store';
  const msg = { message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ data: { kind: 'new_request', text, storeFacts: { currency: 'INR' } } }], metadata: meta } };
  const r = await engine.send(principal, parseSend(msg, 'builder'));
  taskId = r.task.id;
  await new Promise((res) => setImmediate(res));
  await engine.idle();
  const task = await engine.repo.getTask(r.task.id);
  console.log(JSON.stringify({ ...report('turn1', t0, 0), state: task?.state, spend: await repo.spend(r.task.id) }, null, 2));
  const answer = process.env.BUILDER_LIVE_ANSWER;
  const q = outputs.map((o) => (o as { message?: { kind?: string; questionId?: string } }).message ?? (o as { kind?: string; questionId?: string })).filter((m) => m.kind === 'question').pop();
  if (answer && q?.questionId && task?.state === 'TASK_STATE_INPUT_REQUIRED') {
    const t1 = Date.now();
    const from = outputs.length;
    const am = { message: { messageId: randomUUID(), role: 'ROLE_USER', taskId: r.task.id, parts: [{ data: { kind: 'answer', questionId: q.questionId, text: answer } }], metadata: meta } };
    await engine.send(principal, parseSend(am, 'builder'));
    await new Promise((res) => setImmediate(res));
    await engine.idle();
    const task2 = await engine.repo.getTask(r.task.id);
    console.log(JSON.stringify({ ...report('turn2', t1, from), state: task2?.state, spend: await repo.spend(r.task.id) }, null, 2));
  }
} finally {
  const appId = taskId ? (await engine.repo.getTask(taskId))?.appId : undefined;
  const rec = appId ? await repo.getSandbox(appId) : undefined;
  if (rec) await sandboxes.kill(rec.sandboxId).catch(() => undefined);
  console.log(JSON.stringify({ killedSandbox: rec?.sandboxId ?? null }));
  await backend.shutdown();
  await server.close();
  repo.close();
}
