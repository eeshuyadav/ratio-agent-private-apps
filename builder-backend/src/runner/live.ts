import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Readable } from 'node:stream';
import type { HookCallbackMatcher, HookInput, HookJSONOutput, McpHttpServerConfig, Options, SDKMessage, SDKUserMessage, SessionKey, SessionStore, SessionStoreEntry } from '@anthropic-ai/claude-agent-sdk';
import { MCP_SERVER_NAME } from './protocol.ts';
import type { QueryFn } from './runner.ts';

export interface PersistentQuery extends AsyncIterable<SDKMessage> {
  interrupt(): Promise<unknown>;
  setModel(model?: string): Promise<void>;
  return?(value?: unknown): Promise<unknown>;
}

export type StartQuery = (p: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => PersistentQuery;

export interface LiveSessionOptions {
  readonly start: StartQuery;
  readonly interruptGraceMs?: number;
  readonly fetchImpl?: typeof fetch;
}

interface TurnSlot {
  readonly llmBase: string;
  readonly llmToken: string;
  readonly mcpUrl: string;
  readonly mcpAuth: string;
  readonly store: SessionStore | undefined;
  readonly hooks: readonly HookCallbackMatcher[];
  readonly signal: AbortSignal;
  active: boolean;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

class Channel<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiter: ((r: IteratorResult<T>) => void) | null = null;
  private ended = false;

  push(v: T): void {
    if (this.ended) return;
    const w = this.waiter;
    if (w) {
      this.waiter = null;
      w({ value: v, done: false });
    } else this.items.push(v);
  }

  end(): void {
    this.ended = true;
    const w = this.waiter;
    this.waiter = null;
    w?.({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const v = this.items.shift();
        if (v !== undefined) return Promise.resolve({ value: v, done: false });
        if (this.ended) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => {
          this.waiter = resolve;
        });
      },
    };
  }
}

const DROP_REQ = new Set(['host', 'connection', 'content-length', 'authorization', 'x-api-key', 'accept-encoding', 'transfer-encoding', 'keep-alive', 'proxy-authorization']);
const DROP_RES = new Set(['content-encoding', 'content-length', 'transfer-encoding', 'connection', 'keep-alive']);

export class LiveSession {
  private readonly o: LiveSessionOptions;
  private readonly secret = randomBytes(32).toString('base64url');
  private readonly abort = new AbortController();
  private readonly input = new Channel<SDKUserMessage>();
  private server: Server | null = null;
  private base = '';
  private q: PersistentQuery | null = null;
  private slot: TurnSlot | null = null;
  private sink: Channel<SDKMessage> | null = null;
  private pending: { key: SessionKey; entries: SessionStoreEntry[] }[] = [];
  private model: string | undefined;
  private budget = Number.POSITIVE_INFINITY;
  private spent = 0;
  private lastTotal = 0;
  private failure: unknown = null;
  broken = false;
  busy = false;
  turns = 0;

  constructor(o: LiveSessionOptions) {
    this.o = o;
  }

  get started(): boolean {
    return this.q !== null;
  }

  get localSecret(): string {
    return this.secret;
  }

  get proxyUrl(): string {
    return this.base;
  }

  accepts(maxBudgetUsd: number): boolean {
    return !this.broken && !this.busy && (!this.started || maxBudgetUsd <= this.budget - this.spent + 1e-6);
  }

  queryFor(): QueryFn {
    return (p) => this.turn(p.prompt, p.options);
  }

  async close(): Promise<void> {
    this.broken = true;
    this.input.end();
    this.sink?.end();
    if (!this.abort.signal.aborted) this.abort.abort(new Error('live session closed'));
    await this.q?.return?.().catch(() => undefined);
    const s = this.server;
    this.server = null;
    if (s) {
      s.closeAllConnections();
      await new Promise<void>((resolve) => s.close(() => resolve()));
    }
  }

  private slotFrom(options: Options): TurnSlot {
    const env = (options.env ?? {}) as Record<string, string | undefined>;
    const mcp = options.mcpServers?.[MCP_SERVER_NAME] as McpHttpServerConfig | undefined;
    if (!env.ANTHROPIC_BASE_URL || !env.ANTHROPIC_AUTH_TOKEN) throw new Error('live session needs the turn llm url and token');
    if (!mcp || mcp.type !== 'http' || !mcp.headers?.Authorization) throw new Error('live session needs the turn mcp server');
    return {
      llmBase: env.ANTHROPIC_BASE_URL.replace(/\/+$/, ''),
      llmToken: env.ANTHROPIC_AUTH_TOKEN,
      mcpUrl: mcp.url,
      mcpAuth: mcp.headers.Authorization,
      store: options.sessionStore,
      hooks: options.hooks?.PreToolUse ?? [],
      signal: options.abortController?.signal ?? new AbortController().signal,
      active: true,
    };
  }

  private async listen(): Promise<void> {
    if (this.server) return;
    const server = createServer((req, res) => void this.forward(req, res));
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    this.server = server;
    this.base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  }

  private authorized(req: IncomingMessage): boolean {
    const h = req.headers.authorization ?? '';
    const given = h.startsWith('Bearer ') ? h.slice(7) : (req.headers['x-api-key'] as string | undefined) ?? '';
    const a = Buffer.from(given);
    const b = Buffer.from(this.secret);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  private async forward(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const fail = (status: number, error: string) => {
      if (!res.headersSent) res.writeHead(status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error }));
    };
    try {
      if (!this.authorized(req)) return fail(401, 'unauthorized');
      const slot = this.slot;
      if (!slot?.active) return fail(503, 'no_live_turn');
      const url = req.url ?? '/';
      let target: string;
      let auth: string;
      if (url.startsWith('/llm/')) {
        target = `${slot.llmBase}${url.slice(4)}`;
        auth = `Bearer ${slot.llmToken}`;
      } else if (url === '/mcp' || url.startsWith('/mcp?')) {
        target = `${slot.mcpUrl}${url.slice(4)}`;
        auth = slot.mcpAuth;
      } else return fail(404, 'not_found');
      const headers: Record<string, string> = {};
      for (const [k, v] of Object.entries(req.headers)) if (!DROP_REQ.has(k) && typeof v === 'string') headers[k] = v;
      headers.authorization = auth;
      headers['accept-encoding'] = 'identity';
      const hasBody = req.method !== 'GET' && req.method !== 'HEAD';
      const up = await (this.o.fetchImpl ?? fetch)(target, {
        method: req.method ?? 'GET',
        headers,
        ...(hasBody ? { body: Readable.toWeb(req) as unknown as BodyInit, duplex: 'half' } : {}),
        signal: this.abort.signal,
      } as RequestInit);
      const out: Record<string, string> = {};
      up.headers.forEach((v, k) => {
        if (!DROP_RES.has(k)) out[k] = v;
      });
      res.writeHead(up.status, out);
      if (up.body) for await (const chunk of up.body as unknown as AsyncIterable<Uint8Array>) res.write(chunk);
      res.end();
    } catch {
      fail(502, 'upstream_failed');
    }
  }

  private store(): SessionStore {
    return {
      append: async (key, entries) => {
        const s = this.slot;
        if (s?.active && s.store) return s.store.append(key, entries);
        this.pending.push({ key, entries });
      },
      load: async (key) => {
        const s = this.slot;
        if (!s?.store) throw new Error('session load outside a turn');
        return s.store.load(key);
      },
    };
  }

  private hook() {
    return async (input: HookInput, id: string | undefined, ctx: { signal: AbortSignal }): Promise<HookJSONOutput> => {
      const s = this.slot;
      const name = (input as { tool_name?: string }).tool_name ?? '';
      if (!s?.active) return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: 'no live turn' } } as HookJSONOutput;
      let last: HookJSONOutput = {};
      for (const m of s.hooks) {
        if (m.matcher && !new RegExp(`^(?:${m.matcher})$`).test(name)) continue;
        for (const h of m.hooks) {
          last = await h(input, id, ctx);
          if ((last as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput?.permissionDecision === 'deny') return last;
        }
      }
      return last;
    };
  }

  private async begin(options: Options): Promise<void> {
    await this.listen();
    const env = { ...(options.env ?? {}), ANTHROPIC_BASE_URL: `${this.base}/llm`, ANTHROPIC_AUTH_TOKEN: this.secret } as Record<string, string>;
    const fixed: Options = {
      ...options,
      abortController: this.abort,
      env,
      mcpServers: { [MCP_SERVER_NAME]: { type: 'http', url: `${this.base}/mcp`, headers: { Authorization: `Bearer ${this.secret}` } } },
      sessionStore: this.store(),
      hooks: { ...options.hooks, PreToolUse: [{ hooks: [this.hook()] }] },
    };
    this.budget = options.maxBudgetUsd ?? Number.POSITIVE_INFINITY;
    this.model = options.model;
    const q = this.o.start({ prompt: this.input, options: fixed });
    this.q = q;
    void (async () => {
      try {
        for await (const m of q) this.sink?.push(m);
      } catch (e) {
        this.failure = e;
      }
      this.broken = true;
      this.sink?.end();
    })();
  }

  private async *turn(prompt: AsyncIterable<SDKUserMessage>, options: Options): AsyncGenerator<SDKMessage, void> {
    if (this.broken) throw new Error('live session is closed');
    if (this.busy) throw new Error('live session is busy');
    this.busy = true;
    const slot = this.slotFrom(options);
    const sink = new Channel<SDKMessage>();
    this.slot = slot;
    this.sink = sink;
    let interrupted = false;
    let graceTimer: NodeJS.Timeout | null = null;
    const onAbort = () => {
      if (interrupted) return;
      interrupted = true;
      void this.q?.interrupt().catch(() => undefined);
      graceTimer = setTimeout(() => {
        this.broken = true;
        sink.end();
      }, this.o.interruptGraceMs ?? 3000);
      graceTimer.unref();
    };
    try {
      const flush = this.pending;
      this.pending = [];
      for (const p of flush) await slot.store?.append(p.key, p.entries).catch(() => undefined);
      if (!this.q) await this.begin(options);
      else if (options.model && options.model !== this.model) {
        await this.q.setModel(options.model);
        this.model = options.model;
      }
      if (slot.signal.aborted) onAbort();
      else slot.signal.addEventListener('abort', onAbort, { once: true });
      for await (const m of prompt) this.input.push(m);
      let ended = false;
      for await (const raw of sink) {
        const m = raw as unknown as Rec;
        if (m.type === 'result') {
          const total = typeof m.total_cost_usd === 'number' ? m.total_cost_usd : this.lastTotal;
          const delta = Math.max(0, total - this.lastTotal);
          this.lastTotal = total;
          this.spent += delta;
          this.turns++;
          ended = true;
          yield { ...m, total_cost_usd: delta } as unknown as SDKMessage;
          break;
        }
        yield raw;
      }
      if (!ended) {
        this.broken = true;
        if (interrupted) return;
        throw this.failure ?? new Error('live session ended mid-turn');
      }
    } finally {
      slot.active = false;
      slot.signal.removeEventListener('abort', onAbort);
      if (graceTimer) clearTimeout(graceTimer);
      if (this.sink === sink) this.sink = null;
      this.busy = false;
    }
  }
}
