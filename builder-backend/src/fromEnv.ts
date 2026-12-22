import { join } from 'node:path';
import { storageFromEnv } from '../../builder-memory/src/index.ts';
import { BuilderMemory } from '../../builder-memory/src/memory.ts';
import { SdkBuilderBackend } from './backend.ts';
import { CallbackServer } from './callbackServer.ts';
import { type BackendConfig, loadBackendConfig } from './config.ts';
import { loadKit } from './kit.ts';
import { SqliteBuilderRepository } from './repo.ts';
import { E2BSandboxProvider, LocalProcessSandboxProvider } from './sandbox.ts';
import { TurnTokens } from './tokens.ts';
import { TurnRegistry } from './turnRegistry.ts';

export interface RunningBackend {
  readonly backend: SdkBuilderBackend;
  readonly callbackUrl: string;
  close(): Promise<void>;
}

export async function sdkBackendFromEnv(cfg: BackendConfig = loadBackendConfig()): Promise<RunningBackend> {
  if (!cfg.tokenSecret) throw new Error('BUILDER_TOKEN_SECRET is required for BUILDER_BACKEND=sdk');
  if (!cfg.llmBaseUrl) throw new Error('BUILDER_LLM_BASE_URL is required: the control plane LLM proxy, for example https://cp.example.com/llm');
  if (cfg.sandbox === 'e2b' && !cfg.e2bApiKey) throw new Error('E2B_API_KEY is required for BUILDER_SANDBOX=e2b');
  if (cfg.sandbox === 'e2b' && !cfg.publicUrl?.startsWith('https://')) throw new Error('BUILDER_PUBLIC_URL must be an https URL reachable from E2B');
  const storage = storageFromEnv();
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
  });
  return {
    backend,
    callbackUrl: cfg.publicUrl ?? local,
    close: async () => {
      await backend.shutdown();
      await server.close();
      repo.close();
    },
  };
}
