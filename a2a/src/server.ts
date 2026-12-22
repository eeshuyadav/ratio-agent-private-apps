import { createHash } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import type { DashboardKey } from './approval.ts';
import { TokenIssuer, type ClientConfig } from './auth.ts';
import type { BuilderBackend } from './backend.ts';
import { agentCard } from './card.ts';
import { parseSend } from './contract.ts';
import { Engine, settled } from './engine.ts';
import { A2aError, fail } from './errors.ts';
import type { Repository } from './store.ts';
import { TERMINAL, type Principal, type StreamEvent, type TaskRecord } from './types.ts';

export const MAX_BODY_BYTES = 1024 * 1024;
const HEARTBEAT_MS = 15_000;
const STREAM_LIFETIME_MS = 15 * 60_000;
const BLOCKING_WAIT_MS = 60_000;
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
  readonly sweepEveryMs?: number;
  readonly heartbeatMs?: number;
  readonly blockingWaitMs?: number;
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
  const engine = new Engine({ repo: o.repo, backend: o.backend, dashboardKeys: o.dashboardKeys, metadataKey, now, ...(o.pauseAfterMs ? { pauseAfterMs: o.pauseAfterMs } : {}) });
  const issuer = new TokenIssuer({ clients: o.clients, repo: o.repo, now, claimPrefix: o.claimPrefix ?? metadataKey });
  const streams = new Set<() => void>();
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
    const body = JSON.stringify(agentCard(self.url));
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
    json(res, e.http, { jsonrpc: '2.0', id: id ?? null, error: e.toRpc() }, headers);
  }

  async function rpc(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const body = await readBody(req);
    if (body.tooLarge) return json(res, 413, { jsonrpc: '2.0', id: null, error: new A2aError('invalid_request', { detail: 'Request body is over 1 MiB' }).toRpc() });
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
    try {
      const version = (req.headers['a2a-version'] as string | undefined) ?? url.searchParams.get('A2A-Version') ?? '';
      if (!/^1\.0(\.\d+)?$/.test(version.trim())) fail('version_not_supported');
      const principal = await issuer.principal(req.headers.authorization);
      if (!principal) fail('unauthorized');
      const p = principal as Principal;
      if (PUSH_METHODS.has(method)) fail('push_unsupported');
      if (!METHODS.has(method)) fail('method_not_found');
      const ok = (result: unknown): void => json(res, 200, { jsonrpc: '2.0', id, result }, { 'a2a-version': '1.0' });
      switch (method) {
        case 'SendMessage': {
          const parsed = parseSend(e.params, metadataKey);
          const out = await engine.send(p, parsed);
          if (parsed.returnImmediately || out.duplicate || settled(out.task.state)) return ok({ task: out.snapshot });
          await engine.waitSettled(out.task.id, o.blockingWaitMs ?? BLOCKING_WAIT_MS);
          const t = (await engine.repo.getTask(out.task.id)) as TaskRecord;
          return ok({ task: await engine.snapshot(t, { historyLength: parsed.historyLength }) });
        }
        case 'SendStreamingMessage': {
          const parsed = parseSend(e.params, metadataKey);
          const sse = openSse(res, id);
          const out = await engine.send(p, parsed, sse.push).catch((err: unknown) => {
            sse.abandon();
            throw err;
          });
          if (out.off) sse.setOff(out.off);
          sse.start(out.snapshot, out.task);
          return;
        }
        case 'GetTask':
          return ok(await engine.getTask(p, e.params));
        case 'CancelTask':
          return ok(await engine.cancel(p, e.params));
        case 'ListTasks':
          return ok(await engine.listTasks(p, e.params));
        case 'SubscribeToTask': {
          const found = await engine.getTask(p, { id: (e.params as Rec | undefined)?.id, historyLength: 0 });
          const t = (await engine.repo.getTask(String(found.id))) as TaskRecord;
          if (TERMINAL.has(t.state)) fail('task_ended', { taskId: t.id });
          const sse = openSse(res, id);
          sse.setOff(engine.subscribe(t.id, sse.push));
          sse.start(await engine.snapshot(t, { historyLength: 0, includeArtifacts: false }), t);
          return;
        }
      }
    } catch (err) {
      if (err instanceof A2aError) return rpcError(res, id, err);
      throw err;
    }
  }

  function openSse(res: ServerResponse, id: unknown) {
    const buffered: StreamEvent[] = [];
    let started = false;
    let closed = false;
    let off: () => void = () => undefined;
    let beat: ReturnType<typeof setInterval> | undefined;
    let life: ReturnType<typeof setTimeout> | undefined;
    const write = (result: unknown): void => {
      if (!res.writableEnded && !res.destroyed) res.write(`data: ${JSON.stringify({ jsonrpc: '2.0', id, result })}\n\n`);
    };
    const end = (): void => {
      if (closed) return;
      closed = true;
      clearInterval(beat);
      clearTimeout(life);
      streams.delete(end);
      off();
      if (!res.writableEnded) res.end();
    };
    const isFinal = (ev: StreamEvent): boolean => 'statusUpdate' in ev && settled(ev.statusUpdate.status.state as TaskRecord['state']);
    const push = (ev: StreamEvent): void => {
      if (closed) return;
      if (!started) {
        buffered.push(ev);
        return;
      }
      write(ev);
      if (isFinal(ev)) end();
    };
    return {
      push,
      abandon(): void {
        closed = true;
      },
      setOff(fn: () => void): void {
        off = fn;
        if (closed) fn();
      },
      start(snapshot: Rec, task: TaskRecord): void {
        res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-store', 'a2a-version': '1.0', connection: 'keep-alive' });
        streams.add(end);
        res.on('close', end);
        write({ task: snapshot });
        started = true;
        if (settled(task.state)) {
          end();
          return;
        }
        for (const ev of buffered.splice(0)) {
          if (closed) break;
          write(ev);
          if (isFinal(ev)) end();
        }
        if (closed) return;
        beat = setInterval(() => {
          if (!res.writableEnded) res.write(': heartbeat\n\n');
        }, o.heartbeatMs ?? HEARTBEAT_MS);
        life = setTimeout(end, STREAM_LIFETIME_MS);
      },
    };
  }

  return self;
}
