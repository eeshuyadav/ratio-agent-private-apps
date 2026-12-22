import { join } from 'node:path';
import { storageFromEnv } from '../../builder-memory/src/index.ts';
import { BuilderMemory } from '../../builder-memory/src/memory.ts';
import type { MemoryStorage } from '../../builder-memory/src/storage.ts';
import { type FakeTurnContext, SdkBuilderBackend } from './backend.ts';
import { CallbackServer } from './callbackServer.ts';
import { type BackendConfig, loadBackendConfig } from './config.ts';
import { loadKit } from './kit.ts';
import type { RuntimeControl } from './publish/runtime.ts';
import { publisherFromEnv } from './publish/select.ts';
import { SqliteBuilderRepository } from './repo.ts';
import { E2BSandboxProvider, LocalProcessSandboxProvider, type SandboxProvider } from './sandbox.ts';
import type { FakeScript } from './runner/protocol.ts';
import type { TurnTrace } from './trace.ts';
import { TurnTokens } from './tokens.ts';
import { TurnRegistry } from './turnRegistry.ts';

export interface BackendOverrides {
  readonly env?: NodeJS.ProcessEnv;
  readonly storage?: MemoryStorage;
  readonly fakeScript?: (c: FakeTurnContext) => FakeScript;
  readonly control?: RuntimeControl;
  readonly onTrace?: (t: TurnTrace) => void;
}

export interface RunningBackend {
  readonly backend: SdkBuilderBackend;
  readonly repo: SqliteBuilderRepository;
  readonly sandboxes: SandboxProvider;
  readonly callbackUrl: string;
  close(): Promise<void>;
}

export async function sdkBackendFromEnv(cfg: BackendConfig = loadBackendConfig(), x: BackendOverrides = {}): Promise<RunningBackend> {
  if (!cfg.tokenSecret) throw new Error('BUILDER_TOKEN_SECRET is required for BUILDER_BACKEND=sdk');
  if (!cfg.llmBaseUrl) throw new Error('BUILDER_LLM_BASE_URL is required: the control plane LLM proxy, for example https://cp.example.com/llm');
  if (cfg.sandbox === 'e2b' && !cfg.e2bApiKey) throw new Error('E2B_API_KEY is required for BUILDER_SANDBOX=e2b');
  if (cfg.sandbox === 'e2b' && !cfg.publicUrl?.startsWith('https://')) throw new Error('BUILDER_PUBLIC_URL must be an https URL reachable from E2B');
  const storage = x.storage ?? storageFromEnv();
  const memory = new BuilderMemory({ storage });
  const repo = new SqliteBuilderRepository(cfg.dbPath);
  const tokens = new TurnTokens(cfg.tokenSecret);
  const registry = new TurnRegistry();
  const server = new CallbackServer({ repo, tokens, registry, ...(cfg.adminToken ? { adminToken: cfg.adminToken } : {}) });
  const local = await server.listen(cfg.callbackPort, cfg.callbackHost);
  const sandboxes =
    cfg.sandbox === 'e2b'
      ? new E2BSandboxProvider({ apiKey: cfg.e2bApiKey as string, template: cfg.template, timeoutMs: cfg.sandboxTimeoutMs })
      : new LocalProcessSandboxProvider(cfg.localSandboxDir, { templateDir: process.env.BUILDER_LOCAL_TEMPLATE_DIR ?? join(cfg.kitDir, '..', 'starter') });
  const backend = new SdkBuilderBackend({
    repo,
    memory,
    storage,
    sandboxes,
    tokens,
    registry,
    kit: loadKit(cfg.kitDir),
    callbackBaseUrl: cfg.publicUrl ?? local,
    llmBaseUrl: cfg.llmBaseUrl,
    models: cfg.models,
    maxTurns: cfg.maxTurns,
    maxChainedTurns: cfg.maxChainedTurns,
    budgetUsd: cfg.budgetUsd,
    budgetTokens: cfg.budgetTokens,
    watchdog: { shortMs: cfg.watchdogShortMs, longMs: cfg.watchdogLongMs },
    caps: cfg.caps,
    maxLimitGrants: cfg.maxLimitGrants,
    busy: { retries: cfg.busyRetries, backoffMs: cfg.busyBackoffMs },
    idlePauseMs: cfg.idlePauseMs,
    sandboxTimeoutMs: cfg.sandboxTimeoutMs,
    liveRunner: cfg.liveRunner,
    log: (event, detail) => console.log(JSON.stringify({ at: new Date().toISOString(), builder: event, ...detail })),
    publisher: await publisherFromEnv(repo, x.env ?? process.env, x.control ? { control: x.control } : {}),
    ...(x.fakeScript ? { fakeScript: x.fakeScript } : {}),
    ...(x.onTrace ? { onTrace: x.onTrace } : {}),
  });
  return {
    backend,
    repo,
    sandboxes,
    callbackUrl: cfg.publicUrl ?? local,
    close: async () => {
      await backend.shutdown();
      await server.close();
      repo.close();
    },
  };
}
