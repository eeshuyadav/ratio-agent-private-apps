import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DashboardKey } from './approval.ts';
import { TokenIssuer, type ClientConfig, type ServiceJwtConfig } from './auth.ts';
import type { BuilderBackend } from './backend.ts';
import { agentCard } from './card.ts';
import { parseSend, type ParsedSend } from './contract.ts';
import { Engine } from './engine.ts';
import { A2aError, fail } from './errors.ts';
import { DEFAULT_LIMITS, RateLimiter, StreamSlots, type Limits } from './limits.ts';
import type { Repository, StoredEvent } from './store.ts';
import { TERMINAL, type Principal, type StreamEvent, type TaskRecord, type TaskState } from './types.ts';

export const MAX_BODY_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const STREAM_LIFETIME_MS = 15 * 60_000;
const BLOCKING_WAIT_MS = 5_000;
const STORE_CHECK_MS = 30_000;
const STALL_MS = 30_000;
const CURSOR = /^\d{1,15}$/;
const WRITE_METHODS = new Set(['SendMessage', 'SendStreamingMessage', 'CancelTask']);
const METHODS = new Set(['SendMessage', 'SendStreamingMessage', 'GetTask', 'CancelTask', 'ListTasks', 'SubscribeToTask']);
const PUSH_METHODS = new Set(['CreateTaskPushNotificationConfig', 'GetTaskPushNotificationConfig', 'ListTaskPushNotificationConfigs', 'DeleteTaskPushNotificationConfig']);

export interface ServerOptions {
  readonly repo: Repository;
  readonly backend: BuilderBackend;
  readonly clients: readonly ClientConfig[];
  readonly dashboardKeys: readonly DashboardKey[];
  readonly metadataKey?: string;
  readonly claimPrefix?: string;
  readonly publicUrl?: string;
  readonly now?: () => number;
  readonly pauseAfterMs?: number;
  readonly stepIntervalMs?: number;
  readonly sweepEveryMs?: number;
  readonly heartbeatMs?: number;
  readonly blockingWaitMs?: number;
  readonly serviceJwt?: ServiceJwtConfig | null;
  readonly clientCredentials?: boolean;
  readonly allowedStores?: readonly string[] | null;
  readonly storeAllowed?: (storeId: string) => boolean | Promise<boolean>;
  readonly limits?: Partial<Limits>;
  readonly overloaded?: () => boolean;
  readonly streamLifetimeMs?: number;
  readonly storeCheckMs?: number;
  readonly stallMs?: number;
}

export interface BuilderServer {
  readonly server: Server;
  readonly engine: Engine;
  readonly issuer: TokenIssuer;
  url: string;
  listen(port?: number, host?: string): Promise<string>;
  close(): Promise<void>;
}

type Rec = Record<string, unknown>;

async function readBody(req: IncomingMessage): Promise<{ text: string; tooLarge: boolean }> {
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const c of req) {
    bytes += (c as Buffer).length;
    if (bytes <= MAX_BODY_BYTES) chunks.push(c as Buffer);
  }
  return { text: Buffer.concat(chunks).toString('utf8'), tooLarge: bytes > MAX_BODY_BYTES };
}

function json(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}): void {
  const text = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'cache-control': 'no-store', ...headers });
  res.end(text);
}

export function createBuilderServer(o: ServerOptions): BuilderServer {
  const metadataKey = o.metadataKey ?? 'builder';
  const now = o.now ?? Date.now;
  const engine = new Engine({ repo: o.repo, backend: o.backend, dashboardKeys: o.dashboardKeys, metadataKey, now, ...(o.pauseAfterMs ? { pauseAfterMs: o.pauseAfterMs } : {}), ...(o.stepIntervalMs !== undefined ? { stepIntervalMs: o.stepIntervalMs } : {}) });
  const issuer = new TokenIssuer({
    clients: o.clients,
    repo: o.repo,
    now,
    claimPrefix: o.claimPrefix ?? metadataKey,
    serviceJwt: o.serviceJwt ?? null,
    ...(o.clientCredentials !== undefined ? { clientCredentials: o.clientCredentials } : {}),
  });
  const limits: Limits = { ...DEFAULT_LIMITS, ...(o.limits ?? {}) };
  const limiter = new RateLimiter(now);
  const slots = new StreamSlots();
  const allowList = o.allowedStores ? new Set(o.allowedStores) : null;
  const storeAllowed = async (storeId: string): Promise<boolean> => (o.storeAllowed ? await o.storeAllowed(storeId) : allowList ? allowList.has(storeId) : true);
  const streams = new Set<() => void>();
  let inFlight = 0;
  let sweeper: ReturnType<typeof setInterval> | undefined;

  const self: BuilderServer = {
    server: createServer((req, res) => {
      route(req, res).catch(() => {
        if (!res.headersSent) json(res, 500, { jsonrpc: '2.0', id: null, error: new A2aError('internal').toRpc() });
        else res.end();
      });
    }),
    engine,
    issuer,
    url: o.publicUrl?.replace(/\/$/, '') ?? '',
    async listen(port = 0, host = '127.0.0.1') {
      await new Promise<void>((r) => self.server.listen(port, host, r));
      if (!o.publicUrl) self.url = `http://${host}:${(self.server.address() as AddressInfo).port}`;
      if (o.sweepEveryMs !== 0) {
        sweeper = setInterval(() => void engine.sweep().catch(() => undefined), o.sweepEveryMs ?? 60_000);
        sweeper.unref();
      }
      return self.url;
    },
    async close() {
      if (sweeper) clearInterval(sweeper);
      for (const end of [...streams]) end();
      await engine.idle().catch(() => undefined);
      await new Promise<void>((r) => {
        self.server.close(() => r());
        self.server.closeAllConnections();
      });
    },
  };

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://x');
    if (req.method === 'GET' && url.pathname === '/.well-known/agent-card.json') return card(req, res);
    if (req.method === 'GET' && url.pathname === '/healthz') return json(res, 200, { ok: true });
    if (req.method === 'POST' && url.pathname === '/oauth/token') {
      const body = await readBody(req);
      const reply = body.tooLarge ? { status: 400, body: { error: 'invalid_request' } } : await issuer.exchange(body.text, `${self.url}/oauth/token`);
      return json(res, reply.status, reply.body);
    }
    if (req.method === 'POST' && url.pathname === '/a2a') return rpc(req, res, url);
    json(res, 404, { error: 'not_found' });
  }

  function card(req: IncomingMessage, res: ServerResponse): void {
    const body = JSON.stringify(agentCard(self.url, { serviceJwt: issuer.serviceJwt, clientCredentials: issuer.clientCredentials }));
    const etag = `"${createHash('sha256').update(body).digest('base64url').slice(0, 22)}"`;
    if (req.headers['if-none-match'] === etag) {
      res.writeHead(304, { etag, 'cache-control': 'public, max-age=300' });
      res.end();
      return;
    }
    res.writeHead(200, { 'content-type': 'application/json', etag, 'cache-control': 'public, max-age=300' });
    res.end(body);
  }

  function rpcError(res: ServerResponse, id: unknown, e: A2aError): void {
    const headers: Record<string, string> = { 'a2a-version': '1.0' };
    if (e.code === 'unauthorized') headers['www-authenticate'] = 'Bearer';
    if (e.retryAfterSeconds !== undefined) headers['retry-after'] = String(e.retryAfterSeconds);
    json(res, e.http, { jsonrpc: '2.0', id: id ?? null, error: e.toRpc() }, headers);
  }

  function raw(res: ServerResponse, text: string): void {
    res.writeHead(200, { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(text)), 'cache-control': 'no-store', 'a2a-version': '1.0' });
    res.end(text);
  }

  function withAnswer(snapshot: Rec, answer: string): string {
    const { artifacts: _artifacts, ...rest } = snapshot;
    const text = JSON.stringify(rest);
    return `${text.slice(0, -1)},"artifacts":[${answer}]}`;
  }

  async function appFor(p: Principal, parsed: ParsedSend): Promise<string | null> {
    if (parsed.contextId !== null) return parsed.contextId;
    if (parsed.taskId !== null) {
      const t = await o.repo.getTask(parsed.taskId);
      return t && t.storeId === p.storeId ? t.appId : null;
    }
    if (parsed.input.kind === 'new_request' && parsed.input.appId !== null) return parsed.input.appId;
    return null;
  }

  function slotKey(storeId: string, appId: string): string {
    return `${storeId}\u0000${appId}`;
  }

  function takeSlot(storeId: string, appId: string): () => void {
    const release = slots.take(slotKey(storeId, appId), limits.streamsPerApp);
    if (!release) return fail('too_many_streams');
    return release;
  }

  function cursorOf(header: string | string[] | undefined, params: Rec): number | null {
    const h = Array.isArray(header) ? header[0] : header;
    if (h !== undefined && h !== '') {
      if (!CURSOR.test(h.trim())) fail('invalid_request');
      return Number(h.trim());
    }
    const m = params.metadata;
    if (m === undefined) return null;
    if (typeof m !== 'object' || m === null || Array.isArray(m)) return fail('invalid_request');
    const block = (m as Rec)[metadataKey];
    if (block === undefined) return null;
    if (typeof block !== 'object' || block === null || Array.isArray(block)) return fail('invalid_request');
    const after = (block as Rec).afterSeq;
    if (after === undefined) return null;
    if (typeof after === 'number' && Number.isSafeInteger(after) && after >= 0) return after;
    if (typeof after === 'string' && CURSOR.test(after)) return Number(after);
    return fail('invalid_request');
  }

  async function rpc(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    if (body.tooLarge) return rpcError(res, null, new A2aError('payload_too_large'));
    let env: unknown;
    try {
      env = JSON.parse(body.text);
    } catch {
      return rpcError(res, null, new A2aError('parse_error'));
    }
    const e = env as Rec;
    const idOk = typeof e?.id === 'string' || typeof e?.id === 'number';
    if (typeof env !== 'object' || env === null || e.jsonrpc !== '2.0' || typeof e.method !== 'string' || !idOk) return rpcError(res, null, new A2aError('invalid_envelope'));
    const id = e.id;
    const method = e.method as string;
    inFlight++;
    try {
      if (inFlight > limits.maxInFlight || o.overloaded?.()) fail('unavailable', { reason: 'overloaded' });
      const version = (req.headers['a2a-version'] as string | undefined) ?? url.searchParams.get('A2A-Version') ?? '';
      if (!/^1\.0(\.\d+)?$/.test(version.trim())) fail('version_not_supported');
      const p = await issuer.authenticate(req.headers.authorization);
      const write = WRITE_METHODS.has(method);
      const rate = limiter.take(`${write ? 'w' : 'r'}\u0000${p.storeId}`, write ? limits.writesPerMinute : limits.readsPerMinute);
      if (!rate.ok) fail('rate_limited', { retryAfterSeconds: rate.retryAfterSeconds });
      if (!(await storeAllowed(p.storeId))) fail('forbidden', { reason: 'store_unavailable' });
      if (PUSH_METHODS.has(method)) fail('push_unsupported');
      if (!METHODS.has(method)) fail('method_not_found');
      const ok = (result: unknown): void => json(res, 200, { jsonrpc: '2.0', id, result }, { 'a2a-version': '1.0' });
      switch (method) {
        case 'SendMessage': {
          const parsed = parseSend(e.params, metadataKey);
          const out = await engine.send(p, parsed);
          let snapshot = out.snapshot;
          if (!parsed.returnImmediately && !out.duplicate && out.task.state === 'TASK_STATE_SUBMITTED') {
            await engine.waitStarted(out.task.id, o.blockingWaitMs ?? BLOCKING_WAIT_MS);
            snapshot = await engine.snapshot((await o.repo.getTask(out.task.id)) as TaskRecord, { historyLength: parsed.historyLength, includeArtifacts: false });
          }
          return raw(res, `{"jsonrpc":"2.0","id":${JSON.stringify(id)},"result":{"task":${withAnswer(snapshot, out.answer)}}}`);
        }
        case 'SendStreamingMessage': {
          const parsed = parseSend(e.params, metadataKey);
          const appId = await appFor(p, parsed);
          let release: (() => void) | null = appId !== null ? takeSlot(p.storeId, appId) : null;
          const sse = openSse(res, id, p.storeId);
          const out = await engine.send(p, parsed, sse.push).catch((err: unknown) => {
            sse.abandon();
            release?.();
            throw err;
          });
          release ??= slots.take(slotKey(p.storeId, out.task.appId), Number.MAX_SAFE_INTEGER);
          sse.setRelease(release ?? (() => undefined));
          if (out.off) sse.setOff(out.off);
          sse.start(out.snapshot, out.cursor, []);
          return;
        }
        case 'GetTask':
          return ok(await engine.getTask(p, e.params));
        case 'CancelTask':
          return ok(await engine.cancel(p, e.params));
        case 'ListTasks':
          return ok(await engine.listTasks(p, e.params));
        case 'SubscribeToTask': {
          const prm = e.params;
          if (typeof prm !== 'object' || prm === null || Array.isArray(prm)) return fail('invalid_request');
          for (const k of Object.keys(prm)) if (!['id', 'metadata', 'tenant'].includes(k)) fail('invalid_request');
          const t = await engine.taskFor(p, (prm as Rec).id);
          const requested = cursorOf(req.headers['last-event-id'], prm as Rec);
          const release = takeSlot(p.storeId, t.appId);
          const sse = openSse(res, id, p.storeId);
          sse.setRelease(release);
          sse.setOff(engine.subscribe(t.id, sse.push));
          try {
            const last = await o.repo.lastSeq(t.id);
            const cursor = requested === null ? last : Math.min(requested, last);
            const backlog = cursor < last ? await o.repo.events(t.id, cursor, 100_000) : [];
            const current = (await o.repo.getTask(t.id)) as TaskRecord;
            const terminal = TERMINAL.has(current.state);
            if (terminal && backlog.length === 0) fail('task_ended', { taskId: t.id });
            sse.start(await engine.snapshot(current, { historyLength: 0, includeArtifacts: false, asOfCursor: terminal }), cursor, backlog);
          } catch (err) {
            sse.abandon();
            throw err;
          }
          return;
        }
      }
    } catch (err) {
      if (err instanceof A2aError) return rpcError(res, id, err);
      throw err;
    } finally {
      inFlight--;
    }
  }

  function openSse(res: ServerResponse, id: unknown, storeId: string) {
    const buffered: { ev: StreamEvent; seq: number }[] = [];
    const lifetimeMs = o.streamLifetimeMs ?? STREAM_LIFETIME_MS;
    let started = false;
    let closed = false;
    let lastSent = -1;
    let deadline = Infinity;
    let off: () => void = () => undefined;
    let release: () => void = () => undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    let check: ReturnType<typeof setInterval> | undefined;
    let life: ReturnType<typeof setTimeout> | undefined;
    let stall: ReturnType<typeof setTimeout> | undefined;
    const end = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      clearInterval(check);
      clearTimeout(life);
      clearTimeout(stall);
      streams.delete(end);
      off();
      release();
      if (!res.writableEnded) res.end();
    };
    const write = (text: string): void => {
      if (closed || res.writableEnded || res.destroyed) return;
      if (Date.now() >= deadline) {
        end();
        return;
      }
      if (!res.write(text) && !stall) {
        stall = setTimeout(() => {
          res.destroy();
          end();
        }, o.stallMs ?? STALL_MS);
        res.once('drain', () => {
          clearTimeout(stall);
          stall = undefined;
        });
      }
    };
    const frame = (result: unknown, seq: number): string => `id: ${seq}\ndata: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`;
    const isFinal = (ev: StreamEvent): boolean => 'statusUpdate' in ev && TERMINAL.has(ev.statusUpdate.status.state as TaskState);
    const deliver = (ev: StreamEvent, seq: number): void => {
      if (closed || seq <= lastSent) return;
      lastSent = seq;
      write(frame(ev, seq));
      if (isFinal(ev)) end();
    };
    const push = (ev: StreamEvent, _task: TaskRecord, seq: number | null): void => {
      if (closed) return;
      if (seq === null) {
        if (started) write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result: ev })}\n\n`);
        return;
      }
      if (!started) {
        buffered.push({ ev, seq });
        return;
      }
      deliver(ev, seq);
    };
    return {
      push,
      abandon(): void {
        if (closed) return;
        closed = true;
        off();
        release();
      },
      setOff(fn: () => void): void {
        off = fn;
        if (closed) fn();
      },
      setRelease(fn: () => void): void {
        release = fn;
        if (closed) fn();
      },
      start(snapshot: Rec, cursor: number, backlog: readonly StoredEvent[]): void {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'a2a-version': '1.0', connection: 'keep-alive' });
        streams.add(end);
        res.on('close', end);
        deadline = Date.now() + lifetimeMs;
        lastSent = cursor;
        write(frame({ task: snapshot }, cursor));
        started = true;
        if (TERMINAL.has((snapshot.status as Rec).state as TaskState)) {
          end();
          return;
        }
        for (const b of backlog) deliver(b.event, b.seq);
        for (const b of buffered.splice(0).sort((x, y) => x.seq - y.seq)) deliver(b.ev, b.seq);
        if (closed) return;
        beat = setInterval(() => write(': heartbeat\n\n'), o.heartbeatMs ?? HEARTBEAT_MS);
        check = setInterval(() => {
          void storeAllowed(storeId).then(
            (allowed) => {
              if (!allowed) end();
            },
            () => end(),
          );
        }, o.storeCheckMs ?? STORE_CHECK_MS);
        life = setTimeout(end, Math.max(0, deadline - Date.now()));
      },
    };
  }

  return self;
}
