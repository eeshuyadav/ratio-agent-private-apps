import { mkdirSync, readdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { query as sdkQuery } from '@anthropic-ai/claude-agent-sdk';
import { fakeStreamingQuery } from './fakeQuery.ts';
import { LiveSession, type StartQuery } from './live.ts';
import { type Frame, RUNNER_PROTOCOL, type TurnSpec } from './protocol.ts';
import { runTurn, validateSpec } from './runner.ts';
import { prepareWorkspace } from './workspace.ts';

export interface ServeOptions {
  readonly inbox: string;
  readonly idleMs?: number;
  readonly pollMs?: number;
  readonly start?: StartQuery;
  readonly stdout?: (line: string) => void;
  readonly signal?: AbortSignal;
}

export const OWNER_FILE = 'owner';

const short = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/\s+/g, ' ').slice(0, 120);

function nextSpec(inbox: string): { file: string; spec: TurnSpec } | { file: string; error: string } | null {
  let names: string[];
  try {
    names = readdirSync(inbox).filter((n) => n.endsWith('.json')).sort();
  } catch {
    return null;
  }
  for (const name of names) {
    const file = path.join(inbox, name);
    let text: string;
    try {
      text = readFileSync(file, 'utf8');
    } catch {
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(text);
    } catch {
      let age = 0;
      try {
        age = Date.now() - statSync(file).mtimeMs;
      } catch {}
      if (age < 10_000) continue;
      try {
        unlinkSync(file);
      } catch {}
      return { file, error: 'spec is not valid JSON' };
    }
    try {
      unlinkSync(file);
    } catch {}
    try {
      return { file, spec: validateSpec(raw) };
    } catch (e) {
      return { file, error: short(e) };
    }
  }
  return null;
}

export async function serve(o: ServeOptions): Promise<number> {
  const write = o.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
  const emit = (f: Frame) => write(JSON.stringify(f));
  const runnerId = path.basename(o.inbox);
  const ownerFile = path.join(path.dirname(o.inbox), OWNER_FILE);
  mkdirSync(o.inbox, { recursive: true, mode: 0o700 });
  writeFileSync(ownerFile, runnerId);
  let scriptPath: string | undefined;
  const start: StartQuery =
    o.start ??
    ((p) => (scriptPath ? fakeStreamingQuery({ ...p, scriptPath: () => scriptPath }) : sdkQuery(p)));
  let session: LiveSession | null = null;
  let turns = 0;
  let lastWork = Date.now();
  const idleMs = o.idleMs ?? 30 * 60_000;
  let current: AbortController | null = null;
  o.signal?.addEventListener('abort', () => current?.abort(new Error('signal')), { once: true });
  emit({ t: 'ready', at: Date.now(), runnerId, turns });
  try {
    for (;;) {
      if (o.signal?.aborted) return 0;
      let owner = runnerId;
      try {
        owner = readFileSync(ownerFile, 'utf8').trim();
      } catch {}
      if (owner !== runnerId) return 0;
      if (Date.now() - lastWork > idleMs) return 0;
      const next = nextSpec(o.inbox);
      if (!next) {
        await new Promise((r) => setTimeout(r, o.pollMs ?? 25));
        continue;
      }
      if ('error' in next) {
        emit({ t: 'error', at: Date.now(), code: 'spec_invalid', message: next.error });
        return 2;
      }
      const spec = next.spec;
      if (spec.protocol !== RUNNER_PROTOCOL) return 2;
      try {
        prepareWorkspace(spec);
      } catch (e) {
        emit({ t: 'error', at: Date.now(), code: 'spec_invalid', message: short(e) });
        return 2;
      }
      scriptPath = spec.fake?.scriptPath;
      if (session && !session.accepts(spec.maxBudgetUsd)) {
        await session.close();
        session = null;
      }
      session ??= new LiveSession({ start });
      current = new AbortController();
      const out = await runTurn(spec, { query: session.queryFor(), abort: current });
      current = null;
      turns++;
      lastWork = Date.now();
      if (out.exitCode !== 0 || session.broken || session.busy) return out.exitCode || 1;
      emit({ t: 'ready', at: Date.now(), runnerId, turns });
    }
  } finally {
    await session?.close().catch(() => undefined);
  }
}

if (import.meta.main) {
  const inbox = process.argv[2];
  if (!inbox) {
    process.stdout.write(`${JSON.stringify({ t: 'error', at: Date.now(), code: 'spec_invalid', message: 'usage: node serve.ts <inbox>' })}\n`);
    process.exit(2);
  }
  const ac = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => ac.abort());
  const idle = Number(process.env.BUILDER_RUNNER_IDLE_MS);
  const code = await serve({ inbox, signal: ac.signal, ...(Number.isFinite(idle) && idle > 0 ? { idleMs: idle } : {}) });
  process.stdout.write('', () => process.exit(code));
}
