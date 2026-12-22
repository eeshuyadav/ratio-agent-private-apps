import { randomUUID } from 'node:crypto';
import type { SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import type { AppendBody, CloseBody, LoadBody } from './protocol.ts';

export interface HttpSessionStoreOptions {
  readonly turnAbort: AbortSignal;
  readonly deadlineAt: number;
  readonly callTimeoutMs?: number;
  readonly loadTimeoutMs?: number;
  readonly retryDelayMs?: number;
  readonly onEvent?: (phase: string, detail?: string) => void;
  readonly fetchImpl?: typeof fetch;
}

export class SessionHttpError extends Error {
  readonly status: number;
  constructor(route: string, status: number) {
    super(`session ${route} failed with HTTP ${status}`);
    this.name = 'SessionHttpError';
    this.status = status;
  }
}

export class AppendConflictError extends Error {
  constructor() {
    super('session append conflict');
    this.name = 'AppendConflictError';
  }
}

interface Batch {
  readonly body: string;
  readonly seq: number;
  done: boolean;
  inflight: Promise<void> | undefined;
}

const retryable = (e: unknown): boolean => !(e instanceof SessionHttpError) || e.status >= 500;
const sleep = (ms: number, signal: AbortSignal) =>
  new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason ?? new Error('aborted'));
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(signal.reason ?? new Error('aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
  });

export class HttpSessionStore implements SessionStore {
  private readonly base: string;
  private readonly token: string;
  private readonly opts: HttpSessionStoreOptions;
  private readonly fetchImpl: typeof fetch;
  private readonly batches = new WeakMap<SessionStoreEntry[], Batch>();
  private tail: Promise<unknown> = Promise.resolve();
  private seq = 0;
  private closed = false;
  private failures = 0;

  constructor(baseUrl: string, token: string, opts: HttpSessionStoreOptions) {
    this.base = baseUrl.replace(/\/+$/, '');
    this.token = token;
    this.opts = opts;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  get appendFailures(): number {
    return this.failures;
  }

  get appendCount(): number {
    return this.seq;
  }

  private signal(capMs?: number): AbortSignal {
    const left = Math.max(1, this.opts.deadlineAt - Date.now());
    const ms = Math.max(1, Math.min(capMs ?? this.opts.callTimeoutMs ?? 10_000, left));
    return AbortSignal.any([this.opts.turnAbort, AbortSignal.timeout(ms)]);
  }

  private async post(route: string, body: string, capMs?: number): Promise<unknown> {
    const res = await this.fetchImpl(`${this.base}/${route}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${this.token}`, 'content-type': 'application/json' },
      body,
      signal: this.signal(capMs),
    });
    if (res.status === 409) {
      await res.body?.cancel().catch(() => undefined);
      throw new AppendConflictError();
    }
    if (!res.ok) {
      await res.body?.cancel().catch(() => undefined);
      throw new SessionHttpError(route, res.status);
    }
    const text = await res.text();
    return text ? JSON.parse(text) : null;
  }

  private async postRetrying(route: string, body: string): Promise<unknown> {
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      if (i > 0) await sleep(this.opts.retryDelayMs ?? 250, this.opts.turnAbort);
      try {
        return await this.post(route, body);
      } catch (e) {
        last = e;
        if (e instanceof AppendConflictError || !retryable(e) || this.opts.turnAbort.aborted || Date.now() >= this.opts.deadlineAt) break;
        this.opts.onEvent?.(`${route}_retry`, e instanceof SessionHttpError ? `http_${e.status}` : 'network');
      }
    }
    throw last;
  }

  async append(key: SessionKey, entries: SessionStoreEntry[]): Promise<void> {
    if (entries.length === 0) return;
    if (this.closed) throw new Error('append refused: session closed');
    let batch = this.batches.get(entries);
    if (!batch) {
      const seq = ++this.seq;
      const body: AppendBody = {
        key: { projectKey: key.projectKey, sessionId: key.sessionId, ...(key.subpath ? { subpath: key.subpath } : {}) },
        entries: entries as Record<string, unknown>[],
        appendId: randomUUID(),
        appendSeq: seq,
      };
      batch = { body: JSON.stringify(body), seq, done: false, inflight: undefined };
      this.batches.set(entries, batch);
    }
    if (batch.done) return;
    if (!batch.inflight) {
      const b = batch;
      const run = this.tail.then(async () => {
        try {
          await this.postRetrying('append', b.body);
          b.done = true;
          this.opts.onEvent?.('append_ok', String(b.seq));
        } catch (e) {
          this.failures++;
          this.opts.onEvent?.('append_failed', e instanceof AppendConflictError ? 'conflict' : e instanceof SessionHttpError ? `http_${e.status}` : 'network');
          throw e;
        }
      });
      b.inflight = run.finally(() => {
        b.inflight = undefined;
      });
      this.tail = b.inflight.catch(() => undefined);
    }
    return batch.inflight;
  }

  async load(key: SessionKey): Promise<SessionStoreEntry[] | null> {
    const budget = this.opts.loadTimeoutMs ?? 15_000;
    const started = Date.now();
    const body: LoadBody = { key: { projectKey: key.projectKey, sessionId: key.sessionId, ...(key.subpath ? { subpath: key.subpath } : {}) } };
    const text = JSON.stringify(body);
    let delay = this.opts.retryDelayMs ?? 250;
    let last: unknown;
    for (let i = 0; i < 3; i++) {
      const callStart = Date.now();
      const left = budget - 500 - (callStart - started);
      if (left <= 0) break;
      try {
        const reply = (await this.post('load', text, left)) as { entries?: SessionStoreEntry[] | null } | null;
        this.opts.onEvent?.('load_ok', String(reply?.entries?.length ?? 0));
        return reply?.entries ?? null;
      } catch (e) {
        last = e;
        const fast = Date.now() - callStart < budget / 2;
        if (!retryable(e) || !fast || this.opts.turnAbort.aborted) break;
        this.opts.onEvent?.('load_retry', e instanceof SessionHttpError ? `http_${e.status}` : 'network');
        await sleep(delay, this.opts.turnAbort);
        delay *= 2;
      }
    }
    this.opts.onEvent?.('load_failed', last instanceof SessionHttpError ? `http_${last.status}` : 'network');
    throw last ?? new Error('session load budget exhausted');
  }

  private async drain(): Promise<void> {
    for (;;) {
      const t = this.tail;
      await t;
      if (t === this.tail) return;
    }
  }

  async close(sessionId: string): Promise<{ complete: boolean; missing: number[] }> {
    await this.drain();
    this.closed = true;
    const body: CloseBody = { sessionId, expectedAppends: this.seq };
    const reply = (await this.postRetrying('close', JSON.stringify(body))) as { complete?: boolean; missing?: number[] } | null;
    const out = { complete: reply?.complete === true, missing: Array.isArray(reply?.missing) ? reply.missing.filter((n) => Number.isInteger(n)) : [] };
    if (!out.complete) this.opts.onEvent?.('close_incomplete', String(out.missing.length));
    return out;
  }
}
