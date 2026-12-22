import path from 'node:path';
import type { TurnSpec } from './protocol.ts';

const PASS = ['PATH', 'HOME', 'USER', 'LANG', 'LC_ALL', 'TZ', 'NODE_EXTRA_CA_CERTS', 'SSL_CERT_FILE'] as const;

export function tmpDirFor(spec: TurnSpec): string {
  return path.join(spec.fence.workspace, '.builder', 'tmp');
}

export function buildChildEnv(parent: NodeJS.ProcessEnv, spec: TurnSpec): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS) {
    const v = parent[k];
    if (typeof v === 'string' && v !== '') env[k] = v;
  }
  env.ANTHROPIC_BASE_URL = spec.llm.baseUrl;
  env.ANTHROPIC_AUTH_TOKEN = spec.llm.token;
  env.CLAUDE_CONFIG_DIR = spec.configDir;
  env.TMPDIR = tmpDirFor(spec);
  env.DISABLE_AUTOUPDATER = '1';
  env.CLAUDE_CODE_MAX_RETRIES = '2';
  env.API_TIMEOUT_MS = '60000';
  env.DISABLE_TELEMETRY = '1';
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1';
  env.ENABLE_TOOL_SEARCH = 'false';
  env.CLAUDE_AGENT_SDK_CLIENT_APP = 'ratio-builder/0.1';
  return env;
}
