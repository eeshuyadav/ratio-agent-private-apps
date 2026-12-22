import { type ChildProcess, execFileSync, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, mkdtempSync, openSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DevUpRuntimeControl, type RuntimeControl, RuntimeSecrets } from '../../src/publish/runtime.ts';

export const REAL_RUNTIME = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../runtime');

export function tempRuntime(o: { secrets?: boolean } = {}): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'builder-runtime-')));
  cpSync(path.join(REAL_RUNTIME, 'scripts'), path.join(dir, 'scripts'), { recursive: true });
  cpSync(path.join(REAL_RUNTIME, 'shim/src'), path.join(dir, 'shim/src'), { recursive: true });
  symlinkSync(path.join(REAL_RUNTIME, 'node_modules'), path.join(dir, 'node_modules'), 'dir');
  writeFileSync(path.join(dir, 'package.json'), `${JSON.stringify({ type: 'module', private: true })}\n`);
  mkdirSync(path.join(dir, 'apps'), { recursive: true });
  if (o.secrets !== false) {
    const s = path.join(dir, '.local/secrets');
    mkdirSync(s, { recursive: true });
    const internal = randomBytes(20).toString('hex');
    writeFileSync(path.join(s, 'gateway-secrets.json'), JSON.stringify({ ticket_signing_seed: 'x', session_key: 'y', internal_key: internal, apps: {} }), { mode: 0o600 });
    writeFileSync(path.join(s, 'platform-secrets.json'), JSON.stringify({ ticket_public_key: 'x', internal_key: internal, token_key: 'z', apps: {} }), { mode: 0o600 });
  }
  return dir;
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

export class ProcessRuntimeControl extends DevUpRuntimeControl {
  private readonly dir: string;
  private readonly bin: string;
  private readonly ports: { gateway: number; platform: number; runner: number; db: number };
  private readonly secretsDir: string;
  private children: ChildProcess[] = [];
  reloads = 0;

  constructor(dir: string, bin: string, ports: { gateway: number; platform: number; runner: number; db: number }, secrets: RuntimeSecrets) {
    super({ runtimeDir: dir, platformUrl: `http://127.0.0.1:${ports.platform}`, secrets });
    this.dir = dir;
    this.bin = bin;
    this.ports = ports;
    this.secretsDir = secrets.dir;
  }

  private base(): Record<string, string> {
    return { ...(process.env as Record<string, string>), APPS_DIR: path.join(this.dir, 'apps'), DYNAMODB_ENDPOINT: `http://127.0.0.1:${this.ports.db}`, AWS_REGION: 'us-east-1', AWS_ACCESS_KEY_ID: 'local', AWS_SECRET_ACCESS_KEY: 'local' };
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
    if (!existsSync(path.join(this.secretsDir, 'platform-secrets.json'))) execFileSync(pa, ['dev-secrets', this.secretsDir], { cwd: this.dir, env: this.base(), stdio: 'ignore' });
    let ok = false;
    for (let i = 0; i < 30 && !ok; i++) {
      try {
        execFileSync(pa, ['provision'], { cwd: this.dir, env: { ...this.base(), PLATFORM_SECRETS: path.join(this.secretsDir, 'platform-secrets.json') }, stdio: 'ignore' });
        ok = true;
      } catch {
        await new Promise((r) => setTimeout(r, 1000));
      }
    }
    if (!ok) throw new Error('provision failed');
    await this.halt();
    const platformUrl = `http://127.0.0.1:${this.ports.platform}`;
    const gw = `http://127.0.0.1:${this.ports.gateway}`;
    this.start('platform', pa, [], { PLATFORM_SECRETS: path.join(this.secretsDir, 'platform-secrets.json'), PLATFORM_ADDR: `127.0.0.1:${this.ports.platform}`, STORAGE_DIR: path.join(this.dir, '.local/storage'), GATEWAY_INTERNAL_URL: gw, DEV_INSTALL_ROUTE: '1' });
    this.start('gateway', path.join(this.bin, 'gateway'), [], { GATEWAY_SECRETS: path.join(this.secretsDir, 'gateway-secrets.json'), GATEWAY_ADDR: `127.0.0.1:${this.ports.gateway}`, PLATFORM_URL: platformUrl, RUNNER_URL: `http://127.0.0.1:${this.ports.runner}`, PUBLIC_BASE_URL: gw, DLQ_FILE: path.join(this.dir, '.local/dead-letters.jsonl') });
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
  const container = `builder-e2e-db-${Date.now().toString(36)}`;
  execFileSync('docker', ['run', '-d', '--rm', '--name', container, '-p', `127.0.0.1:${db}:8000`, process.env.DYNAMODB_IMAGE ?? 'amazon/dynamodb-local:latest', '-jar', 'DynamoDBLocal.jar', '-sharedDb', '-inMemory'], { stdio: 'ignore' });
  const control = new ProcessRuntimeControl(dir, bin, { gateway, platform, runner, db }, new RuntimeSecrets(path.join(dir, '.local/secrets')));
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
