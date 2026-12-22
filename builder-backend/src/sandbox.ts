import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { cp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

export interface SandboxLayout {
  readonly workspace: string;
  readonly specDir: string;
  readonly configRoot: string;
  readonly frozenRoot: string;
  readonly kitRoot: string;
  readonly runnerEntry: string;
  readonly serveEntry: string;
  readonly kitStores: readonly string[];
  readonly node: string;
  readonly extraReadRoots: readonly string[];
}

export interface ExecResult {
  readonly code: number;
  readonly out: string;
  readonly err: string;
}

export interface RunnerProcess {
  readonly done: Promise<{ exitCode: number | null }>;
  kill(): Promise<void>;
}

export interface BuilderSandbox {
  readonly id: string;
  readonly layout: SandboxLayout;
  writeFile(path: string, data: string | Uint8Array): Promise<void>;
  writeFiles(entries: readonly { path: string; data: string | Uint8Array }[]): Promise<void>;
  readFile(path: string): Promise<string | null>;
  exec(argv: readonly string[], opts: { timeoutMs: number; cwd?: string; env?: Record<string, string> }): Promise<ExecResult>;
  startRunner(specPath: string, opts: RunnerStartOptions): Promise<RunnerProcess>;
  keepAlive?(timeoutMs: number): Promise<void>;
}

export interface RunnerStartOptions {
  readonly env: Record<string, string>;
  readonly onLine: (line: string) => void;
  readonly onStderr?: (chunk: string) => void;
  readonly serve?: boolean;
}

export interface SandboxProvider {
  readonly name: string;
  create(appId: string): Promise<BuilderSandbox>;
  connect(sandboxId: string): Promise<BuilderSandbox>;
  pause(sandboxId: string): Promise<void>;
  kill(sandboxId: string): Promise<void>;
}

export class SandboxGone extends Error {}

export function lineSplitter(onLine: (line: string) => void): (chunk: string) => void {
  let buf = '';
  return (chunk) => {
    buf += chunk;
    let i = buf.indexOf('\n');
    while (i >= 0) {
      const line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.trim()) onLine(line);
      i = buf.indexOf('\n');
    }
    if (buf.length > 4_000_000) buf = '';
  };
}

const RUNNER_ENTRY = fileURLToPath(new URL('./runner/runner.ts', import.meta.url));
const SERVE_ENTRY = fileURLToPath(new URL('./runner/serve.ts', import.meta.url));
const SHELL_ENV = (): Record<string, string> => ({ PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: process.env.HOME ?? '/tmp', LANG: 'C.UTF-8' });

export class LocalProcessSandboxProvider implements SandboxProvider {
  readonly name = 'local';
  private readonly root: string;
  private readonly templateDir: string | undefined;
  private readonly bakedKit: string | undefined;
  private readonly states = new Map<string, 'running' | 'paused'>();
  readonly events: string[] = [];

  constructor(root: string, opts: { templateDir?: string; bakedKit?: string } = {}) {
    this.root = root;
    this.templateDir = opts.templateDir;
    this.bakedKit = opts.bakedKit;
  }

  private layoutFor(id: string): SandboxLayout {
    const base = join(this.root, id);
    return {
      workspace: join(base, 'app'),
      specDir: join(base, 'turns'),
      configRoot: join(base, 'claude'),
      frozenRoot: join(base, 'frozen'),
      kitRoot: join(base, 'kit'),
      runnerEntry: RUNNER_ENTRY,
      serveEntry: SERVE_ENTRY,
      kitStores: [...(this.bakedKit ? [this.bakedKit] : []), join(base, 'kitstore')],
      node: process.execPath,
      extraReadRoots: [],
    };
  }

  state(id: string): 'running' | 'paused' | 'gone' {
    return this.states.get(id) ?? 'gone';
  }

  async create(appId: string): Promise<BuilderSandbox> {
    const id = `local-${appId}-${randomUUID().slice(0, 8)}`;
    const l = this.layoutFor(id);
    for (const d of [l.workspace, l.specDir, l.configRoot, l.frozenRoot]) await mkdir(d, { recursive: true });
    if (this.templateDir) await cp(this.templateDir, l.workspace, { recursive: true, filter: (src) => !/(^|\/)(node_modules|\.git)(\/|$)/.test(src.slice(this.templateDir!.length)) });
    this.states.set(id, 'running');
    this.events.push(`create:${id}`);
    return this.handle(id);
  }

  async connect(id: string): Promise<BuilderSandbox> {
    const s = this.states.get(id);
    if (!s || !existsSync(join(this.root, id))) throw new SandboxGone(id);
    if (s === 'paused') this.events.push(`resume:${id}`);
    this.states.set(id, 'running');
    return this.handle(id);
  }

  async pause(id: string): Promise<void> {
    if (this.states.get(id) !== 'running') return;
    this.states.set(id, 'paused');
    this.events.push(`pause:${id}`);
  }

  async kill(id: string): Promise<void> {
    this.states.delete(id);
    this.events.push(`kill:${id}`);
    await rm(join(this.root, id), { recursive: true, force: true });
  }

  private live(id: string): void {
    if (this.states.get(id) !== 'running') throw new SandboxGone(`${id} is not running`);
  }

  private handle(id: string): BuilderSandbox {
    const layout = this.layoutFor(id);
    return {
      id,
      layout,
      writeFile: async (p, data) => {
        this.live(id);
        await mkdir(dirname(p), { recursive: true });
        await writeFile(p, data);
      },
      writeFiles: async (entries) => {
        this.live(id);
        for (const e of entries) {
          await mkdir(dirname(e.path), { recursive: true });
          await writeFile(e.path, e.data);
        }
      },
      readFile: async (p) => {
        this.live(id);
        return readFile(p, 'utf8').catch(() => null);
      },
      exec: (argv, opts) =>
        new Promise((resolve) => {
          this.live(id);
          const [cmd, ...args] = argv as string[];
          const child = spawn(cmd as string, args, { cwd: opts.cwd ?? layout.workspace, env: { ...SHELL_ENV(), ...opts.env }, stdio: ['ignore', 'pipe', 'pipe'] });
          let out = '';
          let err = '';
          const timer = setTimeout(() => child.kill('SIGKILL'), opts.timeoutMs);
          child.stdout.on('data', (c: Buffer) => (out += c.toString('utf8')));
          child.stderr.on('data', (c: Buffer) => (err += c.toString('utf8')));
          child.on('close', (code) => {
            clearTimeout(timer);
            resolve({ code: code ?? 1, out, err });
          });
          child.on('error', (e) => {
            clearTimeout(timer);
            resolve({ code: 127, out, err: e.message });
          });
        }),
      startRunner: async (specPath, opts) => {
        this.live(id);
        const child = spawn(layout.node, [opts.serve ? layout.serveEntry : layout.runnerEntry, specPath], { cwd: layout.workspace, env: opts.env, stdio: ['ignore', 'pipe', 'pipe'] });
        this.events.push(`${opts.serve ? 'serve' : 'runner'}:${id}`);
        const split = lineSplitter(opts.onLine);
        child.stdout.on('data', (c: Buffer) => split(c.toString('utf8')));
        child.stderr.on('data', (c: Buffer) => opts.onStderr?.(c.toString('utf8')));
        const done = new Promise<{ exitCode: number | null }>((resolve) => {
          child.on('close', (code) => resolve({ exitCode: code }));
          child.on('error', () => resolve({ exitCode: null }));
        });
        return {
          done,
          kill: async () => {
            if (child.exitCode === null && child.signalCode === null) {
              child.kill('SIGTERM');
              const t = setTimeout(() => child.kill('SIGKILL'), 2000);
              await done;
              clearTimeout(t);
            }
          },
        };
      },
    };
  }
}

export interface E2BProviderOptions {
  readonly apiKey: string;
  readonly template: string;
  readonly timeoutMs: number;
}

export const E2B_LAYOUT: SandboxLayout = {
  workspace: '/home/user/app',
  specDir: '/home/user/.turns',
  configRoot: '/home/user/.claude-turns',
  frozenRoot: '/home/user/.frozen',
  kitRoot: '/home/user/.kit',
  runnerEntry: '/opt/builder-runner/src/runner/runner.ts',
  serveEntry: '/opt/builder-runner/src/runner/serve.ts',
  kitStores: ['/opt/builder-kit', '/home/user/.builder-kit'],
  node: 'node',
  extraReadRoots: ['/opt/builder-runner'],
};

export class E2BSandboxProvider implements SandboxProvider {
  readonly name = 'e2b';
  private readonly o: E2BProviderOptions;

  constructor(o: E2BProviderOptions) {
    this.o = o;
  }

  private async sdk() {
    return (await import('e2b')).Sandbox;
  }

  async create(appId: string): Promise<BuilderSandbox> {
    const Sandbox = await this.sdk();
    const sbx = await Sandbox.create(this.o.template, { apiKey: this.o.apiKey, timeoutMs: this.o.timeoutMs, metadata: { appId, role: 'builder' }, lifecycle: { onTimeout: 'pause' } } as never);
    return this.wrap(sbx);
  }

  async connect(id: string): Promise<BuilderSandbox> {
    const Sandbox = await this.sdk();
    try {
      return this.wrap(await Sandbox.connect(id, { apiKey: this.o.apiKey, timeoutMs: this.o.timeoutMs }));
    } catch (e) {
      throw new SandboxGone(e instanceof Error ? e.message : String(e));
    }
  }

  async pause(id: string): Promise<void> {
    const Sandbox = (await this.sdk()) as unknown as { pause?: (id: string, o: object) => Promise<unknown>; betaPause?: (id: string, o: object) => Promise<unknown> };
    const fn = Sandbox.pause ?? Sandbox.betaPause;
    if (!fn) throw new Error('this e2b SDK has no pause');
    await fn.call(Sandbox, id, { apiKey: this.o.apiKey });
  }

  async kill(id: string): Promise<void> {
    const Sandbox = await this.sdk();
    await Sandbox.kill(id, { apiKey: this.o.apiKey });
  }

  private wrap(sbx: import('e2b').Sandbox): BuilderSandbox {
    const layout = E2B_LAYOUT;
    const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;
    return {
      id: sbx.sandboxId,
      layout,
      writeFile: async (p, data) => {
        await sbx.files.write(p, typeof data === 'string' ? data : (Uint8Array.from(data).buffer as ArrayBuffer));
      },
      writeFiles: async (entries) => {
        if (entries.length === 0) return;
        await sbx.files.writeFiles(entries.map((e) => ({ path: e.path, data: typeof e.data === 'string' ? e.data : (Uint8Array.from(e.data).buffer as ArrayBuffer) })));
      },
      keepAlive: async (timeoutMs) => {
        await sbx.setTimeout(timeoutMs);
      },
      readFile: async (p) => {
        try {
          return await sbx.files.read(p);
        } catch {
          return null;
        }
      },
      exec: async (argv, opts) => {
        try {
          const r = await sbx.commands.run(argv.map(q).join(' '), { cwd: opts.cwd ?? layout.workspace, envs: opts.env, timeoutMs: opts.timeoutMs });
          return { code: r.exitCode, out: r.stdout, err: r.stderr };
        } catch (e) {
          const x = e as { exitCode?: number; stdout?: string; stderr?: string; message?: string };
          return { code: x.exitCode ?? 1, out: x.stdout ?? '', err: x.stderr ?? x.message ?? '' };
        }
      },
      startRunner: async (specPath, opts) => {
        const split = lineSplitter(opts.onLine);
        const h = await sbx.commands.run(`${layout.node} ${q(opts.serve ? layout.serveEntry : layout.runnerEntry)} ${q(specPath)}`, {
          background: true,
          cwd: layout.workspace,
          envs: opts.env,
          timeoutMs: 0,
          onStdout: (d: string) => split(d),
          onStderr: (d: string) => opts.onStderr?.(d),
        });
        const done = h.wait().then(
          (r) => ({ exitCode: r.exitCode }),
          (e: { exitCode?: number }) => ({ exitCode: typeof e?.exitCode === 'number' ? e.exitCode : null }),
        );
        return {
          done,
          kill: async () => {
            await h.kill().catch(() => false);
            await done;
          },
        };
      },
    };
  }
}
