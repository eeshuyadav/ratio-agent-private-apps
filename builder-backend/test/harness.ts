import { execFileSync } from 'node:child_process';
import { generateKeyPairSync, randomUUID, sign } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dashboardKeysFromJwks } from '../../a2a/src/approval.ts';
import { parseSend } from '../../a2a/src/contract.ts';
import { Engine } from '../../a2a/src/engine.ts';
import { SqliteRepository } from '../../a2a/src/store.ts';
import type { BuilderOutput, Principal } from '../../a2a/src/types.ts';
import { approvalMessage, type PlanScope, planHash, type StepInput } from '../../contract/src/index.ts';
import { FsStorage } from '../../builder-memory/src/fsStorage.ts';
import { BuilderMemory } from '../../builder-memory/src/memory.ts';
import { type FakeTurnContext, SdkBuilderBackend, type SdkBackendOptions } from '../src/backend.ts';
import { CallbackServer } from '../src/callbackServer.ts';
import { type Kit, loadKit, packKit } from '../src/kit.ts';
import { SqliteBuilderRepository } from '../src/repo.ts';
import type { FakeScript, FakeStep } from '../src/runner/protocol.ts';
import { LocalProcessSandboxProvider, type SandboxProvider } from '../src/sandbox.ts';
import { TurnTokens } from '../src/tokens.ts';
import { TurnRegistry } from '../src/turnRegistry.ts';
import type { TurnTrace } from '../src/trace.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
export const KIT_DIR = path.resolve(here, '../../builder-kit');
export const STARTER_DIR = path.resolve(here, '../../starter');
export const STORE = 'store-0001';
export const USER = 'user-0001';
export const SECRET = 'test-secret-'.padEnd(48, 'x');
export const principal: Principal = { clientId: 'arya-test', storeId: STORE, userId: USER, mid: null, scopes: ['app.build', 'app.edit', 'app.read'] };

export const PLAN = (() => {
  const content = {
    title: 'Home page banner for returning shoppers',
    shopperSees: ['A banner on the home page for returning shoppers'],
    merchantControls: ['Banner text'],
    storeData: { reads: ['Past orders of the signed-in shopper'], changes: [] as string[] },
    wontDo: ['Change prices'],
    acceptance: [
      { id: 'AC1', text: 'A returning shopper sees the banner' },
      { id: 'AC2', text: 'A first-time shopper sees no banner' },
    ],
    scopes: ['read_orders'] as PlanScope[],
  };
  return { kind: 'plan_card' as const, cardId: 'plan-1', planHash: planHash(content), ...content };
})();

export const VERSION = '1.0.0';

export const mem = (updates: Record<string, unknown>): FakeStep => ({ op: 'tool', name: 'record_memory', input: { updates } });
export const emit = (message: unknown): FakeStep => ({ op: 'tool', name: 'emit_message', input: { message: message as Record<string, unknown> } });
export const append = (label: string): FakeStep => ({ op: 'append', entries: [{ type: 'user', uuid: randomUUID(), message: { role: 'user', content: label } }] });
export const QUESTION = { kind: 'question', questionId: 'q-audience', text: 'Who should see the banner?', options: [{ id: 'all', label: 'Every shopper' }, { id: 'returning', label: 'Returning shoppers' }], allowFreeText: true, why: 'The banner content depends on the audience.' };

export function happyScript(c: FakeTurnContext): FakeScript {
  const ev = c.event.kind;
  const steps: FakeStep[] = [append(`${c.turnId}:${ev}`), { op: 'text', text: `turn ${c.turnId}` }, { op: 'cost', usd: 0.05, inputTokens: 1000, outputTokens: 200 }];
  if (ev === 'new_request') {
    steps.push(mem({ state: { phase: 'discovery' }, conversationSummary: 'Merchant wants a banner.' }), emit(QUESTION));
  } else if (ev === 'answer') {
    steps.push(mem({ decisions: [{ question: 'Who should see the banner?', answer: 'Returning shoppers', reason: 'Merchant choice' }], plan: '# Plan\n\nBanner for returning shoppers.\n' }), emit(PLAN));
  } else if (ev === 'approval' && c.phase === 'plan_pending') {
    steps.push(
      { op: 'builtin', name: 'Write', input: { file_path: 'src/banner.ts', content: 'export const x = 1;\n' } },
      { op: 'builtin', name: 'Read', input: { file_path: '.env' } },
      mem({ state: { phase: 'building', work: { slices: [{ id: 'S1', title: 'banner', status: 'doing' }] } } }),
      emit({ kind: 'progress', text: 'Building the banner' }),
    );
  } else if (ev === 'approval') {
    steps.push(mem({ state: { phase: 'publishing' } }), emit({ kind: 'install_ready', version: VERSION }));
  } else if (c.phase === 'building') {
    steps.push({ op: 'tool', name: 'run_checks', input: {} }, mem({ state: { phase: 'testing' } }), emit({ kind: 'preview', url: `https://preview.example.test/${c.appId}/`, expiresAt: '2027-01-01T00:00:00.000Z' }));
  } else if (c.phase === 'testing') {
    steps.push(emit({ kind: 'test_report', passed: true, items: [{ name: 'Banner shows', type: 'screen', result: 'pass', screenshots: [] }] }));
  } else if (c.phase === 'publish_pending') {
    steps.push(emit({ kind: 'publish_card', cardId: 'publish-1', version: VERSION, versionHash: '0'.repeat(64), goesLive: ['Home page banner'], canAccess: ['Read orders'] }));
  } else if (c.phase === 'publishing') {
    steps.push(emit({ kind: 'done', summary: 'Your banner is live.', changes: ['Added a home page banner'], version: VERSION }));
  } else {
    steps.push(emit({ kind: 'problem', code: 'internal', what: `unexpected ${ev} in ${c.phase}`, next: 'stop', retrying: false }));
  }
  return { steps };
}

export function dashboard() {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const jwk = publicKey.export({ format: 'jwk' });
  const kid = 'dash-test';
  return { privateKey, kid, keys: dashboardKeysFromJwks({ keys: [{ kty: 'OKP', crv: 'Ed25519', x: jwk.x, kid }] }) };
}

export interface World {
  readonly dir: string;
  readonly engine: Engine;
  readonly backend: SdkBuilderBackend;
  readonly repo: SqliteBuilderRepository;
  readonly memory: BuilderMemory;
  readonly storage: FsStorage;
  readonly sandboxes: LocalProcessSandboxProvider;
  readonly server: CallbackServer;
  readonly tokens: TurnTokens;
  readonly registry: TurnRegistry;
  readonly callbackUrl: string;
  readonly traces: TurnTrace[];
  readonly outputs: BuilderOutput[];
  readonly steps: StepInput[];
  readonly dash: ReturnType<typeof dashboard>;
  send(data: unknown, taskId?: string): Promise<string>;
  approve(cardId: string, hash: string, taskId: string): Promise<string>;
  openCard(taskId: string): Promise<BuilderOutput>;
  restartBackend(): Promise<void>;
  close(): Promise<void>;
}

export function bakeKit(kit: Kit, dir: string): string {
  mkdirSync(dir, { recursive: true });
  const archive = path.join(dir, '.kit.tgz');
  writeFileSync(archive, packKit(kit));
  execFileSync('tar', ['-xzf', archive, '-C', dir]);
  rmSync(archive);
  return dir;
}

export async function world(o: { script?: (c: FakeTurnContext) => FakeScript; backend?: Partial<SdkBackendOptions>; sandboxes?: (local: LocalProcessSandboxProvider) => SandboxProvider; pauseAfterMs?: number; bakedKit?: boolean } = {}): Promise<World> {
  const dir = mkdtempSync(path.join(tmpdir(), 'builder-backend-'));
  const storage = new FsStorage(path.join(dir, 'memory'));
  const memory = new BuilderMemory({ storage });
  const repo = new SqliteBuilderRepository(path.join(dir, 'builder.db'));
  const tokens = new TurnTokens(SECRET);
  const registry = new TurnRegistry();
  const server = new CallbackServer({ repo, tokens, registry, adminToken: 'admin-token-for-tests' });
  const callbackUrl = await server.listen(0);
  const kit = loadKit(KIT_DIR);
  const local = new LocalProcessSandboxProvider(path.join(dir, 'sandboxes'), { templateDir: STARTER_DIR, ...(o.bakedKit ? { bakedKit: bakeKit(kit, path.join(dir, 'opt-builder-kit')) } : {}) });
  const traces: TurnTrace[] = [];
  const provider = o.sandboxes ? o.sandboxes(local) : local;
  const make = () => new SdkBuilderBackend({
    repo,
    memory,
    storage,
    sandboxes: provider,
    tokens,
    registry,
    kit,
    callbackBaseUrl: callbackUrl,
    llmBaseUrl: 'http://127.0.0.1:9/llm',
    fakeScript: o.script ?? happyScript,
    busy: { retries: 3, backoffMs: 5 },
    onTrace: (t) => traces.push(t),
    ...o.backend,
  });
  let backend = make();
  const outputs: BuilderOutput[] = [];
  const steps: StepInput[] = [];
  const dash = dashboard();
  const wrapped = {
    name: 'claude-agent-sdk',
    handle: (input: Parameters<SdkBuilderBackend['handle']>[0], ctx: Parameters<SdkBuilderBackend['handle']>[1]) =>
      backend.handle(input, {
        ...ctx,
        emit: async (out, meta) => {
          outputs.push(out);
          await ctx.emit(out, meta);
        },
        progress: (step) => {
          steps.push(step);
          ctx.progress?.(step);
        },
      }),
  };
  const engine = new Engine({ repo: new SqliteRepository(':memory:'), backend: wrapped, dashboardKeys: dash.keys, metadataKey: 'builder', ...(o.pauseAfterMs !== undefined ? { pauseAfterMs: o.pauseAfterMs } : {}) });
  const envelope = (data: unknown, taskId?: string) => ({
    message: { messageId: randomUUID(), role: 'ROLE_USER', parts: [typeof data === 'string' ? { text: data } : { data }], ...(taskId ? { taskId } : {}), metadata: { builder: { storeId: STORE, actor: { userId: USER }, channel: 'web' } } },
  });
  const send = async (data: unknown, taskId?: string) => {
    const r = await engine.send(principal, parseSend(envelope(data, taskId), 'builder'));
    await new Promise((resolve) => setImmediate(resolve));
    await engine.idle();
    return r.task.id;
  };
  return {
    dir,
    engine,
    get backend() {
      return backend;
    },
    repo,
    memory,
    storage,
    sandboxes: local,
    server,
    tokens,
    registry,
    callbackUrl,
    traces,
    outputs,
    steps,
    dash,
    send,
    approve: (cardId, hash, taskId) => {
      const signedAt = new Date().toISOString();
      const value = sign(null, Buffer.from(approvalMessage({ cardId, hash, decision: 'approve', storeId: STORE, signedAt }), 'utf8'), dash.privateKey).toString('base64url');
      return send({ kind: 'approval', cardId, hash, decision: 'approve', signature: { kid: dash.kid, signedAt, value } }, taskId);
    },
    openCard: async (taskId) => {
      const t = await engine.repo.getTask(taskId);
      if (!t?.open) throw new Error('no open card');
      const a = (await engine.repo.artifacts(taskId)).find((x) => x.metadata.kind === t.open!.kind && x.artifactId.endsWith(t.open!.id));
      return a!.parts[0]!.data as BuilderOutput;
    },
    restartBackend: async () => {
      await backend.shutdown();
      backend = make();
    },
    close: async () => {
      await backend.shutdown();
      await server.close();
      repo.close();
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
