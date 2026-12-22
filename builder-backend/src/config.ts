import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const num = (v: string | undefined, d: number): number => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export interface BackendConfig {
  readonly dbPath: string;
  readonly tokenSecret: string | undefined;
  readonly callbackPort: number;
  readonly callbackHost: string;
  readonly publicUrl: string | undefined;
  readonly llmBaseUrl: string | undefined;
  readonly models: { small: string; large: string; byPhase: Record<string, string>; smallPhases: string[] };
  readonly liveRunner: boolean;
  readonly sandbox: 'e2b' | 'local';
  readonly localSandboxDir: string;
  readonly e2bApiKey: string | undefined;
  readonly template: string;
  readonly sandboxTimeoutMs: number;
  readonly kitDir: string;
  readonly budgetUsd: number;
  readonly budgetTokens: number;
  readonly maxTurns: number;
  readonly maxChainedTurns: number;
  readonly watchdogShortMs: number;
  readonly watchdogLongMs: number;
  readonly caps: { build: { toolCalls: number; wallMs: number }; edit: { toolCalls: number; wallMs: number } };
  readonly maxLimitGrants: number;
  readonly busyRetries: number;
  readonly busyBackoffMs: number;
  readonly idlePauseMs: number;
  readonly adminToken: string | undefined;
}

export function loadBackendConfig(env: NodeJS.ProcessEnv = process.env): BackendConfig {
  return {
    dbPath: env.BUILDER_DB_PATH ?? join(root, 'data', 'builder.db'),
    tokenSecret: env.BUILDER_TOKEN_SECRET,
    callbackPort: num(env.BUILDER_CALLBACK_PORT, 8790),
    callbackHost: env.BUILDER_CALLBACK_HOST ?? '127.0.0.1',
    publicUrl: env.BUILDER_PUBLIC_URL?.replace(/\/$/, ''),
    llmBaseUrl: env.BUILDER_LLM_BASE_URL?.replace(/\/$/, ''),
    models: {
      small: env.BUILDER_MODEL_SMALL ?? 'claude-sonnet-5-5',
      large: env.BUILDER_MODEL_LARGE ?? 'claude-opus-5-5',
      byPhase: env.BUILDER_MODEL_BY_PHASE ? (JSON.parse(env.BUILDER_MODEL_BY_PHASE) as Record<string, string>) : {},
      smallPhases: (env.BUILDER_SMALL_PHASES ?? 'intake,discovery,plan_pending').split(',').map((p) => p.trim()).filter(Boolean),
    },
    liveRunner: !['0', 'false', 'off'].includes((env.BUILDER_LIVE_RUNNER ?? '').toLowerCase()),
    sandbox: env.BUILDER_SANDBOX === 'local' ? 'local' : 'e2b',
    localSandboxDir: env.BUILDER_LOCAL_SANDBOX_DIR ?? join(tmpdir(), 'ratio-builder-sandboxes'),
    e2bApiKey: env.E2B_API_KEY,
    template: env.BUILDER_TEMPLATE ?? env.SANDBOX_TEMPLATE_PRIVATE ?? 'ratio-private-app',
    sandboxTimeoutMs: num(env.BUILDER_SANDBOX_TIMEOUT_MS, 60 * 60_000),
    kitDir: env.BUILDER_KIT_DIR ?? join(root, '..', 'builder-kit'),
    budgetUsd: num(env.BUILDER_BUDGET_USD, 17.5),
    budgetTokens: num(env.BUILDER_BUDGET_TOKENS, 20_000_000),
    maxTurns: num(env.BUILDER_MAX_TURNS, 60),
    maxChainedTurns: num(env.BUILDER_MAX_CHAINED_TURNS, 20),
    watchdogShortMs: num(env.BUILDER_WATCHDOG_SHORT_MS, 180_000),
    watchdogLongMs: num(env.BUILDER_WATCHDOG_LONG_MS, 900_000),
    caps: {
      build: { toolCalls: num(env.BUILDER_BUILD_MAX_TOOL_CALLS, 600), wallMs: num(env.BUILDER_BUILD_MAX_WALL_MS, 3 * 3_600_000) },
      edit: { toolCalls: num(env.BUILDER_EDIT_MAX_TOOL_CALLS, 200), wallMs: num(env.BUILDER_EDIT_MAX_WALL_MS, 30 * 60_000) },
    },
    maxLimitGrants: num(env.BUILDER_MAX_LIMIT_GRANTS, 2),
    busyRetries: num(env.BUILDER_BUSY_RETRIES, 10),
    busyBackoffMs: num(env.BUILDER_BUSY_BACKOFF_MS, 30_000),
    idlePauseMs: num(env.BUILDER_IDLE_PAUSE_MS ?? env.A2A_PAUSE_AFTER_MS, 30 * 60_000),
    adminToken: env.BUILDER_ADMIN_TOKEN,
  };
}
