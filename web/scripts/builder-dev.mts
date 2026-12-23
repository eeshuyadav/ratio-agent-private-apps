import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { loadKeys, writePublicJwks } from '../src/lib/builder/keys.ts';

const root = new URL('../../', import.meta.url).pathname.replace(/\/$/, '');
const backend = process.env.BUILDER_BACKEND ?? 'fake';
if (backend !== 'fake' && backend !== 'sdk') throw new Error('BUILDER_BACKEND must be fake or sdk');
const a2aPort = process.env.A2A_PORT ?? '8787';
const webPort = process.env.WEB_PORT ?? '3001';
const callbackPort = process.env.BUILDER_CALLBACK_PORT ?? '8790';
const children: ChildProcess[] = [];

function log(tag: string, line: string): void {
  process.stdout.write(`[${tag}] ${line}\n`);
}

function envDir(): string {
  if (process.env.BUILDER_ENV_DIR) return process.env.BUILDER_ENV_DIR;
  if (existsSync(join(root, '.env'))) return root;
  try {
    const common = execFileSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], { cwd: root, encoding: 'utf8' }).trim();
    if (existsSync(join(dirname(common), '.env'))) return dirname(common);
  } catch {}
  return root;
}

function parseEnvFile(file: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(file)) return out;
  for (const raw of readFileSync(file, 'utf8').split('\n')) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const at = line.indexOf('=');
    if (at <= 0) continue;
    let v = line.slice(at + 1).trim();
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1);
    out[line.slice(0, at).replace(/^export\s+/, '').trim()] = v;
  }
  return out;
}

function run(tag: string, cmd: string, args: string[], cwd: string, env: NodeJS.ProcessEnv, onLine?: (line: string) => void): ChildProcess {
  const child = spawn(cmd, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) {
    let buf = '';
    stream?.on('data', (chunk: Buffer) => {
      buf += chunk.toString('utf8');
      let at: number;
      while ((at = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, at);
        buf = buf.slice(at + 1);
        onLine?.(line);
        if (tag !== 'tunnel' || /error|trycloudflare|registered/i.test(line)) log(tag, line);
      }
    });
  }
  child.on('exit', (code) => {
    log(tag, `exited with ${code}`);
    if (tag === 'a2a' || tag === 'web') shutdown(1);
  });
  return child;
}

let stopping = false;
function shutdown(code = 0): void {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.exitCode === null) c.kill('SIGTERM');
  setTimeout(() => process.exit(code), 1500).unref();
}
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));

async function reachable(url: string, ok: (status: number) => boolean, timeoutMs: number): Promise<boolean> {
  const until = Date.now() + timeoutMs;
  while (Date.now() < until) {
    try {
      const r = await fetch(url, { signal: AbortSignal.timeout(5000) });
      if (ok(r.status)) return true;
    } catch {}
    await new Promise((r) => setTimeout(r, 1500));
  }
  return false;
}

function quickTunnel(target: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`cloudflared gave no URL for ${target}`)), 60_000);
    run('tunnel', 'cloudflared', ['tunnel', '--no-autoupdate', '--url', target], root, process.env, (line) => {
      const m = /https:\/\/[a-z0-9-]+\.trycloudflare\.com/.exec(line);
      if (m) {
        clearTimeout(timer);
        resolve(m[0]);
      }
    });
  });
}

const keysFile = join(root, 'data', 'builder-web', 'builder-keys.json');
const keys = loadKeys(keysFile);
const jwks = writePublicJwks(join(root, 'data', 'builder-web'), keys);
log('dev', `dashboard keys ready (service kid ${keys.service.kid.slice(0, 8)}, approval kid ${keys.approval.kid.slice(0, 8)})`);

const adminToken = process.env.BUILDER_ADMIN_TOKEN ?? randomBytes(24).toString('base64url');
const a2aEnv: NodeJS.ProcessEnv = {
  ...process.env,
  A2A_PORT: a2aPort,
  A2A_HOST: '127.0.0.1',
  A2A_AUTH_MODES: 'service_jwt',
  A2A_JWT_JWKS_FILE: jwks.service,
  A2A_DASHBOARD_JWKS_FILE: jwks.approval,
  A2A_JWT_ISSUER: 'arya',
  A2A_JWT_AUDIENCE: 'builder',
  A2A_DB_PATH: process.env.A2A_DB_PATH ?? join(root, 'a2a', 'data', `builder-dev-${backend}.db`),
  A2A_FAKE_STEP_MS: process.env.A2A_FAKE_STEP_MS ?? '700',
  BUILDER_BACKEND: backend,
  BUILDER_ADMIN_TOKEN: adminToken,
  BUILDER_CALLBACK_PORT: callbackPort,
};

const runtimeEnvFile = process.env.RUNTIME_ENV_FILE ?? join(envDir(), '.env');
const runtimeKeys = Object.entries(parseEnvFile(runtimeEnvFile)).filter(([k]) => k.startsWith('RUNTIME_'));
for (const [k, v] of runtimeKeys) if (a2aEnv[k] === undefined) a2aEnv[k] = v;
a2aEnv.RUNTIME_ENV_FILE = runtimeEnvFile;
log('dev', `runtime env: ${runtimeKeys.length ? runtimeKeys.map(([k]) => k).join(', ') : 'no RUNTIME_* keys'} from ${runtimeEnvFile}`);

if (backend === 'sdk') {
  const dir = envDir();
  const loaded = { ...parseEnvFile(join(dir, '.env')), ...parseEnvFile(join(dir, 'data', 'builder-live.env')) };
  const env = { ...loaded, ...process.env } as Record<string, string | undefined>;
  log('dev', `sdk mode: env from ${dir}/.env and ${dir}/data/builder-live.env`);
  const missing = ['E2B_API_KEY', 'BUILDER_TOKEN_SECRET'].filter((k) => !env[k]);
  if (!env.ANTHROPIC_API_KEY && !env.CLAUDE_CODE_OAUTH_TOKEN) missing.push('ANTHROPIC_API_KEY or CLAUDE_CODE_OAUTH_TOKEN');
  if (missing.length) {
    log('dev', `missing: ${missing.join(', ')}`);
    process.exit(1);
  }
  const cpPort = env.PORT ?? '4000';
  let llmBase = env.BUILDER_LLM_BASE_URL;
  if (!llmBase) {
    if (await reachable(`http://127.0.0.1:${cpPort}/health`, (s) => s === 200, 1500)) {
      log('dev', `control plane already on :${cpPort}; it must run with the same BUILDER_TOKEN_SECRET`);
    } else {
      run('cp', process.execPath, ['src/server.ts'], root, { ...(env as NodeJS.ProcessEnv), PORT: cpPort });
      if (!(await reachable(`http://127.0.0.1:${cpPort}/health`, (s) => s === 200, 30_000))) throw new Error('control plane did not start');
    }
    const cpTunnel = await quickTunnel(`http://127.0.0.1:${cpPort}`);
    if (!(await reachable(`${cpTunnel}/health`, (s) => s === 200, 90_000))) throw new Error('control plane tunnel is not reachable');
    llmBase = `${cpTunnel}/llm`;
  }
  const publicUrl = env.BUILDER_PUBLIC_URL ?? (await quickTunnel(`http://127.0.0.1:${callbackPort}`));
  log('dev', `LLM proxy ${llmBase}`);
  log('dev', `builder callbacks ${publicUrl}`);
  Object.assign(a2aEnv, env, {
    ...a2aEnv,
    BUILDER_PUBLIC_URL: publicUrl,
    BUILDER_LLM_BASE_URL: llmBase,
    BUILDER_TEMPLATE: env.BUILDER_TEMPLATE ?? 'ratio-private-app',
    BUILDER_SANDBOX: env.BUILDER_SANDBOX ?? 'e2b',
    BUILDER_MEMORY_STORE: env.BUILDER_MEMORY_STORE ?? 'local',
  });
}

run('a2a', process.execPath, ['src/main.ts'], join(root, 'a2a'), a2aEnv);
if (!(await reachable(`http://127.0.0.1:${a2aPort}/healthz`, (s) => s === 200, 60_000))) {
  log('dev', 'a2a server did not start');
  shutdown(1);
} else {
  if (backend === 'sdk' && a2aEnv.BUILDER_PUBLIC_URL) {
    const up = await reachable(`${a2aEnv.BUILDER_PUBLIC_URL}/builder/traces/x`, (s) => s > 0 && s < 500, 90_000);
    log('dev', up ? 'callback tunnel reachable' : 'callback tunnel not reachable yet; the first turn may fail');
  }
  run('web', join(root, 'web', 'node_modules', '.bin', 'next'), ['dev', '--port', webPort], join(root, 'web'), {
    ...process.env,
    A2A_URL: `http://127.0.0.1:${a2aPort}`,
    BUILDER_KEYS_FILE: keysFile,
    BUILDER_TASKS_FILE: join(root, 'data', 'builder-web', `builder-tasks-${backend}.json`),
    BUILDER_ADMIN_TOKEN: adminToken,
    BUILDER_TRACE_URL: `http://127.0.0.1:${callbackPort}`,
  });
  if (await reachable(`http://127.0.0.1:${webPort}/api/builder/session`, (s) => s === 200, 120_000)) log('dev', `ready: open http://localhost:${webPort}/builder (backend ${backend})`);
}
