import { randomUUID } from 'node:crypto';
import type { TurnSpec } from './runner/protocol.ts';
import type { BuilderSandbox, RunnerProcess } from './sandbox.ts';

export class LiveRunnerUnavailable extends Error {}

type Done = { exitCode: number | null };

export class LiveRunner {
  readonly id: string;
  readonly sandboxId: string;
  readonly inbox: string;
  private readonly sbx: BuilderSandbox;
  private proc: RunnerProcess | null = null;
  private handler: ((line: string) => void) | null = null;
  private finish: ((d: Done) => void) | null = null;
  private waiters: (() => void)[] = [];
  private exited = false;
  private ready = false;
  turns = 0;

  private constructor(sbx: BuilderSandbox) {
    this.sbx = sbx;
    this.sandboxId = sbx.id;
    this.id = `r${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    this.inbox = `${sbx.layout.specDir}/live/${this.id}`;
  }

  get alive(): boolean {
    return !this.exited && this.proc !== null;
  }

  get idle(): boolean {
    return this.alive && this.ready && this.handler === null;
  }

  static async start(sbx: BuilderSandbox, env: Record<string, string>, readyTimeoutMs = 30_000): Promise<LiveRunner> {
    const r = new LiveRunner(sbx);
    r.proc = await sbx.startRunner(r.inbox, { env, onLine: (l) => r.onLine(l), serve: true });
    void r.proc.done.then((d) => r.onExit(d));
    await r.waitReady(readyTimeoutMs).catch(async (e: unknown) => {
      await r.kill();
      throw e;
    });
    return r;
  }

  private onLine(line: string): void {
    let t: unknown;
    try {
      t = (JSON.parse(line) as { t?: unknown }).t;
    } catch {
      this.handler?.(line);
      return;
    }
    if (t === 'ready') {
      this.ready = true;
      const ws = this.waiters;
      this.waiters = [];
      for (const w of ws) w();
      return;
    }
    const h = this.handler;
    h?.(line);
    if (h && (t === 'result' || t === 'error')) {
      this.handler = null;
      this.turns++;
      const f = this.finish;
      this.finish = null;
      f?.({ exitCode: t === 'result' ? 0 : 1 });
    }
  }

  private onExit(d: Done): void {
    this.exited = true;
    this.ready = false;
    const ws = this.waiters;
    this.waiters = [];
    for (const w of ws) w();
    this.handler = null;
    const f = this.finish;
    this.finish = null;
    f?.({ exitCode: d.exitCode ?? null });
  }

  private waitReady(ms: number): Promise<void> {
    if (this.ready) return Promise.resolve();
    if (this.exited) return Promise.reject(new LiveRunnerUnavailable('live runner exited'));
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new LiveRunnerUnavailable('live runner is not ready')), ms);
      this.waiters.push(() => {
        clearTimeout(t);
        if (this.ready) resolve();
        else reject(new LiveRunnerUnavailable('live runner exited'));
      });
    });
  }

  async submit(spec: TurnSpec, onLine: (line: string) => void, readyTimeoutMs = 5_000): Promise<RunnerProcess> {
    await this.waitReady(readyTimeoutMs);
    if (!this.idle) throw new LiveRunnerUnavailable('live runner is busy');
    this.ready = false;
    const done = new Promise<Done>((resolve) => {
      this.finish = resolve;
    });
    this.handler = onLine;
    const name = spec.specPath.slice(spec.specPath.lastIndexOf('/') + 1);
    try {
      await this.sbx.writeFile(`${this.inbox}/${name}`, JSON.stringify(spec));
    } catch (e) {
      this.handler = null;
      this.finish = null;
      await this.kill();
      throw e;
    }
    return { done, kill: () => this.kill() };
  }

  async kill(): Promise<void> {
    const p = this.proc;
    if (!p || this.exited) return;
    await p.kill();
  }
}
