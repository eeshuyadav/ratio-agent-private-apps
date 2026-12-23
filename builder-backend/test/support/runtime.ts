import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer as createHttpServer, type IncomingMessage } from 'node:http';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevUpRuntimeControl, PlatformCredentials, type RuntimeControl } from '../../src/publish/runtime.ts';

export const REAL_RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime');

export function tempRuntime(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'builder-runtime-')));
  cpSync(path.join(REAL_RUNTIME, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(REAL_RUNTIME, 'shim/src'), path.join(dir, 'shim/src'), { recursive: true });
  symlinkSync(path.join(REAL_RUNTIME, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ type: 'module', private: true })}\n`);
  mkdirSync(path.join(dir, 'apps'), { recursive: true });
  return dir;
}

export interface FakePlatform {
  readonly url: string;
  readonly key: string;
  readonly store: Map<string, { client_id: string; client_secret: string }>;
  readonly calls: string[];
  readonly credentials: PlatformCredentials;
  readonly env: { RUNTIME_PLATFORM_URL: string; RUNTIME_INTERNAL_KEY: string };
  close(): Promise<void>;
}

export async function fakePlatform(): Promise<FakePlatform> {
  const key = randomBytes(20).toString('hex');
  const store = new Map<string, { client_id: string; client_secret: string }>();
  const calls: string[] = [];
  const read = async (req: IncomingMessage): Promise<string> => {
    let b = '';
    for await (const c of req) b += c;
    return b;
  };
  const srv = createHttpServer(async (req, res) => {
    const body = await read(req);
    const json = (status: number, v: unknown) => res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(v));
    if (req.url === '/healthz') return json(200, { ok: true });
    const m = /^\/internal\/apps\/([^/]+)\/credentials$/.exec(req.url ?? '');
    if (!m) return json(404, { error: 'not_found' });
    calls.push(`${req.method} ${m[1]}`);
    if (req.headers['x-internal-key'] !== key) return json(401, { error: 'unauthorized' });
    const slug = m[1]!;
    if (req.method === 'GET') {
      const c = store.get(slug);
      return c ? json(200, c) : json(404, { error: 'not_found', message: 'no credentials' });
    }
    if (req.method === 'PUT') {
      const c = JSON.parse(body) as { client_id?: string; client_secret?: string };
      if (!c.client_id || !c.client_secret) return json(400, { error: 'bad_request' });
      store.set(slug, { client_id: c.client_id, client_secret: c.client_secret });
      return json(200, { ok: true, app: slug });
    }
    return json(405, { error: 'method_not_allowed' });
  });
  await new Promise<void>((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${(srv.address() as { port: number }).port}`;
  return {
    url,
    key,
    store,
    calls,
    credentials: new PlatformCredentials({ platformUrl: url, internalKey: key }),
    env: { RUNTIME_PLATFORM_URL: url, RUNTIME_INTERNAL_KEY: key },
    close: () => new Promise<void>((r) => srv.close(() => r())),
  };
}

export class FakeRuntimeControl implements RuntimeControl {
  readonly calls: string[] = [];
  readonly installedMids = new Set<string>();
  async reload(): Promise<void> {
    this.calls.push('reload');
  }
  async installed(slug: string, mid: string): Promise<boolean> {
    this.calls.push(`installed:${slug}:${mid}`);
    return this.installedMids.has(mid);
  }
  async syncWebhooks(slug: string, mid: string): Promise<unknown> {
    this.calls.push(`sync:${slug}:${mid}`);
    return { ok: true };
  }
}

export function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

export function runtimeBinDir(): string | null {
  const dir = process.env.RUNTIME_BIN_DIR ?? path.join(REAL_RUNTIME, 'target/debug');
  return existsSync(path.join(dir, 'gateway')) && existsSync(path.join(dir, 'platform-api')) ? dir : null;
}

export function dockerUp(): boolean {
  try {
    execFileSync('docker', ['info'], { stdio: 'ignore', timeout: 10_000 });
    return true;
  } catch {
    return false;
  }
}

export interface ProcessRuntime {
  readonly control: ProcessRuntimeControl;
  readonly gatewayUrl: string;
  readonly platformUrl: string;
  stop(): Promise<void>;
}

export type RuntimeEnv = Record<string, string>;

export function devSecretsEnv(bin: string, file: string): RuntimeEnv {
  mkdirSync(path.dirname(file), { recursive: true });
  execFileSync(path.join(bin, 'platform-api'), ['dev-secrets', file], { stdio: 'ignore' });
  const out: RuntimeEnv = {};
  for (const line of readFileSync(file, 'utf8').split('\n')) {
    const m = /^\s*(RUNTIME_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) out[m[1]!] = m[2]!.replace(/^(['"])(.*)\1$/, '$2');
  }
  for (const k of ['RUNTIME_TICKET_SIGNING_SEED', 'RUNTIME_TICKET_PUBLIC_KEY', 'RUNTIME_SESSION_KEY', 'RUNTIME_INTERNAL_KEY', 'RUNTIME_TOKEN_KEY']) {
    if (!out[k]) throw new Error(`platform-api dev-secrets did not write ${k}`);
  }
  return out;
}

const pick = (e: RuntimeEnv, keys: readonly string[]): RuntimeEnv => Object.fromEntries(keys.map((k) => [k, e[k] as string]));

export class ProcessRuntimeControl extends DevUpRuntimeControl {
  private readonly dir: string;
  private readonly bin: string;
  private readonly ports: { gateway: number; platform: number; runner: number; db: number };
  private readonly secretEnv: RuntimeEnv;
  readonly credentials: PlatformCredentials;
  private children: ChildProcess[] = [];
  reloads = 0;

  constructor(dir: string, bin: string, ports: { gateway: number; platform: number; runner: number; db: number }, secretEnv: RuntimeEnv = devSecretsEnv(bin, path.join(dir, '.local/test.env'))) {
    const credentials = new PlatformCredentials({ platformUrl: `http://127.0.0.1:${ports.platform}`, internalKey: secretEnv.RUNTIME_INTERNAL_KEY as string });
    super({ runtimeDir: dir, platformUrl: `http://127.0.0.1:${ports.platform}`, credentials });
    this.dir = dir;
    this.bin = bin;
    this.ports = ports;
    this.secretEnv = secretEnv;
    this.credentials = credentials;
  }

  get internalKey(): string {
    return this.secretEnv.RUNTIME_INTERNAL_KEY as string;
  }

  private platformEnv(): RuntimeEnv {
    return pick(this.secretEnv, ['RUNTIME_TICKET_PUBLIC_KEY', 'RUNTIME_INTERNAL_KEY', 'RUNTIME_TOKEN_KEY']);
  }

  private gatewayEnv(): RuntimeEnv {
    return pick(this.secretEnv, ['RUNTIME_TICKET_SIGNING_SEED', 'RUNTIME_SESSION_KEY', 'RUNTIME_INTERNAL_KEY']);
  }

  private base(): Record<string, string> {
    const inherited = Object.fromEntries(Object.entries(process.env).filter(([k, v]) => v !== undefined && !(k.startsWith('RUNTIME_') && k !== 'RUNTIME_DIR'))) as Record<string, string>;
    return { ...inherited, APPS_DIR: path.join(this.dir, 'apps'), DYNAMODB_ENDPOINT: `http://127.0.0.1:${this.ports.db}`, AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'local', AWS_SECRET_ACCESS_KEY: 'local' };
  }

  private start(name: string, cmd: string, args: string[], env: Record<string, string>): void {
    mkdirSync(path.join(this.dir, '.local/logs'), { recursive: true });
    const out = openSync(path.join(this.dir, `.local/logs/${name}.log`), 'a');
    this.children.push(spawn(cmd, args, { cwd: this.dir, env: { ...this.base(), ...env }, stdio: ['ignore', out, out] }));
  }

  async halt(): Promise<void> {
    for (const c of this.children) if (c.exitCode === null) c.kill('SIGTERM');
    await Promise.all(this.children.map((c) => (c.exitCode === null ? new Promise((r) => c.once('exit', r)) : null)));
    this.children = [];
  }

  override async reload(): Promise<void> {
    this.reloads++;
    const pa = path.join(this.bin, 'platform-api');
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      try {
        execFileSync(pa, ['provision'], { cwd: this.dir, env: { ...this.base(), ...this.platformEnv() }, stdio: 'ignore' });
        ok = true;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!ok) throw new Error('provision failed');
    await this.halt();
    const platformUrl = `http://127.0.0.1:${this.ports.platform}`;
    const gw = `http://127.0.0.1:${this.ports.gateway}`;
    this.start('platform', pa, [], { ...this.platformEnv(), PLATFORM_ADDR: `127.0.0.1:${this.ports.platform}`, STORAGE_DIR: path.join(this.dir, '.local/storage'), GATEWAY_INTERNAL_URL: gw, DEV_INSTALL_ROUTE: '1' });
    this.start('gateway', path.join(this.bin, 'gateway'), [], { ...this.gatewayEnv(), GATEWAY_ADDR: `127.0.0.1:${this.ports.gateway}`, PLATFORM_URL: platformUrl, RUNNER_URL: `http://127.0.0.1:${this.ports.runner}`, PUBLIC_BASE_URL: gw, DLQ_FILE: path.join(this.dir, '.local/dead-letters.jsonl') });
    this.start('runner', process.execPath, [path.join(this.dir, 'shim/src/runner.ts')], { RUNNER_PORT: String(this.ports.runner), PLATFORM_URL: platformUrl });
    for (const url of [`${platformUrl}/healthz`, `${gw}/healthz`]) {
      const end = Date.now() + 20_000;
      let up = false;
      while (!up && Date.now() < end) {
        up = await fetch(url).then((r) => r.ok, () => false);
        if (!up) await new Promise((r) => setTimeout(r, 200));
      }
      if (!up) throw new Error(`${url} did not come up; logs in ${this.dir}/.local/logs`);
    }
  }
}

export async function processRuntime(dir: string, bin: string): Promise<ProcessRuntime> {
  const [gateway, platform, runner, db] = await Promise.all([freePort(), freePort(), freePort(), freePort()]);
  const control = new ProcessRuntimeControl(dir, bin, { gateway, platform, runner, db });
  const container = `builder-e2e-db-${Date.now().toString(36)}`;
  execFileSync('docker', ['run', '-d', '--rm', '--name', container, '-p', `127.0.0.1:${db}:8000`, process.env.DYNAMODB_IMAGE ?? 'amazon/dynamodb-local:latest', '-jar', 'DynamoDBLocal.jar', '-sharedDb', '-inMemory'], { stdio: 'ignore' });
  return {
    control,
    gatewayUrl: `http://127.0.0.1:${gateway}`,
    platformUrl: `http://127.0.0.1:${platform}`,
    stop: async () => {
      await control.halt();
      try {
        execFileSync('docker', ['rm', '-f', container], { stdio: 'ignore' });
      } catch {}
      rmSync(dir, { recursive: true, force: true });
    },
  };
}
