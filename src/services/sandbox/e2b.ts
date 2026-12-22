import { Sandbox } from 'e2b';
import { cfg } from '../../config.ts';
import type { RunResult, SandboxAdapter, SandboxHandle, SandboxState } from './adapter.ts';

const timeoutMs = () => cfg.sandboxTimeoutMinutes * 60_000;

function wrap(sbx: Sandbox): SandboxHandle {
  return {
    id: sbx.sandboxId,
    async run(cmd, opts = {}): Promise<RunResult> {
      try {
        const r = await sbx.commands.run(cmd, { timeoutMs: opts.timeoutMs ?? 20 * 60_000, envs: opts.envs });
        return { code: r.exitCode, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim() };
      } catch (e) {
        const x = e as { exitCode?: number; stdout?: string; stderr?: string; message?: string };
        return { code: x.exitCode ?? 1, out: String(x.stdout ?? '').trim(), err: String(x.stderr ?? x.message ?? e).trim() };
      }
    },
    async runBackground(cmd, opts = {}) {
      await sbx.commands.run(cmd, { background: true, envs: opts.envs });
    },
    async write(path, data) {
      await sbx.files.write(path, typeof data === 'string' ? data : Uint8Array.from(data).buffer);
    },
    async read(path) {
      return sbx.files.read(path, { format: 'bytes' });
    },
    host(port) {
      return sbx.getHost(port);
    },
    trafficToken: (sbx as unknown as { trafficAccessToken?: string }).trafficAccessToken,
  };
}

export const e2bAdapter: SandboxAdapter = {
  name: 'e2b',
  async create(meta) {
    if (!cfg.e2bApiKey) throw new Error('E2B_API_KEY is not set');
    return wrap(
      await Sandbox.create({
        timeoutMs: timeoutMs(),
        metadata: meta,
        template: cfg.sandboxTemplate,
        apiKey: cfg.e2bApiKey,
        lifecycle: { onTimeout: 'pause' } as never,
      }),
    );
  },
  async connect(id) {
    return wrap(await Sandbox.connect(id, { timeoutMs: timeoutMs(), apiKey: cfg.e2bApiKey }));
  },
  async pause(id) {
    const s = Sandbox as unknown as {
      pause?: (id: string, o: object) => Promise<boolean>;
      betaPause?: (id: string, o: object) => Promise<boolean>;
    };
    const fn = s.pause ?? s.betaPause;
    if (!fn) throw new Error('this e2b SDK has no pause');
    await fn.call(Sandbox, id, { apiKey: cfg.e2bApiKey });
  },
  async kill(id) {
    await Sandbox.kill(id, { apiKey: cfg.e2bApiKey });
  },
  async state(id): Promise<SandboxState> {
    try {
      const info = (await Sandbox.getInfo(id, { apiKey: cfg.e2bApiKey })) as { state?: string };
      return info.state === 'paused' ? 'paused' : 'running';
    } catch {
      return 'gone';
    }
  },
};
