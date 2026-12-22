import { randomUUID } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { parseSend } from '../../../a2a/src/contract.ts';
import { Engine } from '../../../a2a/src/engine.ts';
import { SqliteRepository } from '../../../a2a/src/store.ts';
import type { BuilderOutput } from '../../../a2a/src/types.ts';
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
const t0 = Date.now();
try {
  const msg = { message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [{ data: { kind: 'new_request', text: 'Show a thank-you banner on the order confirmation page', storeFacts: { currency: 'INR' } } }], metadata: { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web' } } } };
  const r = await engine.send(principal, parseSend(msg, 'builder'));
  await new Promise((res) => setImmediate(res));
  await engine.idle();
  const task = await engine.repo.getTask(r.task.id);
  console.log(JSON.stringify({ seconds: Math.round((Date.now() - t0) / 1000), state: task?.state, outputs, spend: await repo.spend(r.task.id), traces: traces.map((t) => ({ turnId: t.turnId, outcome: t.outcome, failure: t.failure, tools: t.tools, denials: t.denials, usage: t.usage, events: t.events.slice(0, 40) })) }, null, 2));
  const rec = await repo.getSandbox(r.task.appId);
  if (rec) await sandboxes.kill(rec.sandboxId).catch(() => undefined);
} finally {
  await backend.shutdown();
  await server.close();
  repo.close();
}
