import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cp, mkdir, mkdtemp, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';

export const BACKEND_ENTRIES = ['manifest.json', 'app.ts', 'src', 'platform'] as const;
export const SLUG_RE = /^[a-z][a-z0-9-]{1,30}$/;

export interface RunResult {
  readonly code: number;
  readonly out: string;
}

export function run(cmd: string, args: readonly string[], o: { cwd: string; env?: Record<string, string | undefined>; timeoutMs: number }): Promise<RunResult> {
  return new Promise((resolve) => {
    const child = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...o.env } as NodeJS.ProcessEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    const add = (c: Buffer) => {
      out += c.toString('utf8');
      if (out.length > 200_000) out = out.slice(-100_000);
    };
    child.stdout.on('data', add);
    child.stderr.on('data', add);
    const timer = setTimeout(() => child.kill('SIGKILL'), o.timeoutMs);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code: code ?? 1, out });
    });
    child.on('error', (e) => {
      clearTimeout(timer);
      resolve({ code: 127, out: e.message });
    });
  });
}

export async function stageApp(treeDir: string, appsDir: string, slug: string): Promise<string> {
  const dir = join(appsDir, slug);
  const tmp = join(appsDir, `.${slug}.staging`);
  await rm(tmp, { recursive: true, force: true });
  await mkdir(tmp, { recursive: true });
  for (const e of BACKEND_ENTRIES) {
    if (!existsSync(join(treeDir, e))) throw new Error(`the frozen build has no ${e}`);
    await cp(join(treeDir, e), join(tmp, e), { recursive: true });
  }
  let rel = relative(join(dir, 'platform'), join(appsDir, '..', 'shim/src/shim.ts')).split(sep).join('/');
  if (!rel.startsWith('.')) rel = `./${rel}`;
  await writeFile(join(tmp, 'platform/errors.ts'), `export { HttpError } from ${JSON.stringify(rel)};\n`);
  await writeFile(join(tmp, 'package.json'), `${JSON.stringify({ type: 'module', private: true })}\n`);
  await rm(dir, { recursive: true, force: true });
  await rename(tmp, dir);
  return dir;
}

export interface BundleResult {
  readonly ok: boolean;
  readonly output: string;
}

export async function bundleCheck(runtimeDir: string, treeDir: string, slug: string): Promise<BundleResult> {
  const work = await realpath(await mkdtemp(join(tmpdir(), 'builder-bundle-')));
  try {
    await cp(join(runtimeDir, 'scripts'), join(work, 'scripts'), { recursive: true });
    await cp(join(runtimeDir, 'shim/src'), join(work, 'shim/src'), { recursive: true });
    await symlink(join(runtimeDir, 'node_modules'), join(work, 'node_modules'), 'dir');
    await writeFile(join(work, 'package.json'), `${JSON.stringify({ type: 'module', private: true })}\n`);
    await stageApp(treeDir, join(work, 'apps'), slug);
    const r = await run(process.execPath, [join(work, 'scripts/bundle.ts'), slug], { cwd: work, timeoutMs: 180_000 });
    return { ok: r.code === 0, output: r.out.slice(-4000) };
  } finally {
    await rm(work, { recursive: true, force: true });
  }
}

export interface AppCreds {
  readonly clientId: string;
  readonly clientSecret: string;
}

export interface PlatformCredentialsOptions {
  readonly platformUrl?: string;
  readonly internalKey?: string;
  readonly envFile?: string;
  readonly fetch?: typeof fetch;
}

function keyFromEnvFile(file: string | undefined): string | undefined {
  if (!file || !existsSync(file)) return undefined;
  const line = readFileSync(file, 'utf8').split('\n').map((l) => l.trim().replace(/^export\s+/, '')).filter((l) => l.startsWith('RUNTIME_INTERNAL_KEY=')).pop();
  const v = line?.slice('RUNTIME_INTERNAL_KEY='.length).trim().replace(/^(["'])(.*)\1$/, '$2');
  return v || undefined;
}

export class PlatformCredentials {
  readonly platformUrl: string;
  readonly #key: string | undefined;
  readonly #envFile: string | undefined;
  readonly #fetch: typeof fetch;
  constructor(o: PlatformCredentialsOptions = {}) {
    this.platformUrl = (o.platformUrl ?? process.env.RUNTIME_PLATFORM_URL ?? 'http://127.0.0.1:4100').replace(/\/+$/, '');
    this.#key = o.internalKey || process.env.RUNTIME_INTERNAL_KEY || undefined;
    this.#envFile = o.envFile ?? process.env.RUNTIME_ENV_FILE;
    this.#fetch = o.fetch ?? globalThis.fetch;
  }

  async internalKey(): Promise<string> {
    const key = this.#key ?? keyFromEnvFile(this.#envFile);
    if (!key) throw new Error('RUNTIME_INTERNAL_KEY is not set: the builder needs the Platform API internal key to manage app credentials');
    return key;
  }

  async ready(): Promise<boolean> {
    return this.#fetch(`${this.platformUrl}/healthz`, { signal: AbortSignal.timeout(3_000) }).then(
      (r) => r.ok,
      () => false,
    );
  }

  private async call(method: 'GET' | 'PUT', slug: string, body?: unknown): Promise<Response> {
    if (!SLUG_RE.test(slug)) throw new Error('app slug is malformed');
    return this.#fetch(`${this.platformUrl}/internal/apps/${slug}/credentials`, {
      method,
      headers: { 'x-internal-key': await this.internalKey(), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      signal: AbortSignal.timeout(15_000),
    });
  }

  async creds(slug: string): Promise<AppCreds | null> {
    const r = await this.call('GET', slug);
    if (r.status === 404) {
      await r.body?.cancel();
      return null;
    }
    if (!r.ok) {
      await r.body?.cancel();
      throw new Error(`credentials lookup for ${slug} answered ${r.status}`);
    }
    const a = (await r.json()) as { client_id?: string; client_secret?: string };
    if (!a.client_id || !a.client_secret) throw new Error(`credentials lookup for ${slug} returned an incomplete record`);
    return { clientId: a.client_id, clientSecret: a.client_secret };
  }

  async put(slug: string, c: AppCreds): Promise<void> {
    const r = await this.call('PUT', slug, { client_id: c.clientId, client_secret: c.clientSecret });
    await r.body?.cancel();
    if (!r.ok) throw new Error(`storing credentials for ${slug} answered ${r.status}`);
  }

  async putAppCredentials(ref: { appSlug: string }, c: AppCreds): Promise<void> {
    await this.put(ref.appSlug, c);
  }

  async ensure(slug: string): Promise<boolean> {
    if (await this.creds(slug)) return false;
    await this.put(slug, { clientId: `dev-${slug}`, clientSecret: randomBytes(30).toString('base64url') });
    return true;
  }

  toJSON(): { platformUrl: string } {
    return { platformUrl: this.platformUrl };
  }
}

export interface RuntimeControl {
  reload(): Promise<void>;
  installed(slug: string, mid: string): Promise<boolean>;
  syncWebhooks(slug: string, mid: string): Promise<unknown>;
}

export interface DevUpOptions {
  readonly runtimeDir: string;
  readonly platformUrl: string;
  readonly credentials: PlatformCredentials;
  readonly env?: Record<string, string | undefined>;
  readonly timeoutMs?: number;
}

export class DevUpRuntimeControl implements RuntimeControl {
  private readonly o: DevUpOptions;
  constructor(o: DevUpOptions) {
    this.o = o;
  }

  async reload(): Promise<void> {
    const r = await run('bash', [join(this.o.runtimeDir, 'scripts/dev-up.sh')], { cwd: this.o.runtimeDir, env: this.o.env, timeoutMs: this.o.timeoutMs ?? 900_000 });
    if (r.code !== 0) throw new Error(`runtime restart failed (dev-up.sh exit ${r.code}): ${r.out.slice(-800)}`);
    const end = Date.now() + 20_000;
    while (Date.now() < end) {
      if (await fetch(`${this.o.platformUrl}/healthz`).then((x) => x.ok, () => false)) return;
      await new Promise((res) => setTimeout(res, 300));
    }
    throw new Error('the platform api did not come back after the restart');
  }

  private async internal(method: string, path: string): Promise<Response> {
    return fetch(`${this.o.platformUrl}${path}`, { method, headers: { 'x-internal-key': await this.o.credentials.internalKey() }, signal: AbortSignal.timeout(15_000) });
  }

  async installed(slug: string, mid: string): Promise<boolean> {
    const r = await this.internal('GET', `/internal/installs/${encodeURIComponent(slug)}/${encodeURIComponent(mid)}`);
    if (!r.ok) throw new Error(`install lookup answered ${r.status}`);
    return ((await r.json()) as { installed?: boolean }).installed === true;
  }

  async syncWebhooks(slug: string, mid: string): Promise<unknown> {
    const r = await this.internal('POST', `/internal/webhooks/sync/${encodeURIComponent(slug)}/${encodeURIComponent(mid)}`);
    if (!r.ok) throw new Error(`webhook sync answered ${r.status}`);
    return r.json();
  }
}
