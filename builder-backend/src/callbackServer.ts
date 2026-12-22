import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import type { BuilderRepository, SessionEntry } from './repo.ts';
import { MCP_SERVER_NAME, type McpToolName } from './runner/protocol.ts';
import { bearer, TokenError, type TurnClaims, type TurnTokens } from './tokens.ts';
import { emitWithMemory, type LiveTurn, mergeUpdates, type TurnRegistry } from './turnRegistry.ts';

export const BODY_LIMIT = 10 * 1024 * 1024;
export const SESSION_PREFIX = '/builder/session';
export const MCP_PATH = '/builder/mcp';
const SAFE = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,199}$/;
const SUBPATH = /^[A-Za-z0-9._/-]{1,200}$/;

export interface CallbackServerOptions {
  readonly repo: BuilderRepository;
  readonly tokens: TurnTokens;
  readonly registry: TurnRegistry;
  readonly adminToken?: string;
}

class HttpFail extends Error {
  readonly status: number;
  constructor(status: number, code: string) {
    super(code);
    this.status = status;
  }
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > BODY_LIMIT) throw new HttpFail(413, 'body_too_large');
    chunks.push(c as Buffer);
  }
  if (size === 0) return undefined;
  try {
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } catch {
    throw new HttpFail(400, 'bad_json');
  }
}

function send(res: ServerResponse, status: number, body: unknown): void {
  if (res.headersSent) return;
  res.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body));
}

function sessionKey(v: unknown, claims: TurnClaims): { sessionId: string; subpath: string | null; projectKey: string } {
  if (!isRec(v)) throw new HttpFail(400, 'bad_key');
  const { projectKey, sessionId, subpath } = v;
  if (typeof sessionId !== 'string' || !SAFE.test(sessionId)) throw new HttpFail(400, 'bad_key');
  if (typeof projectKey !== 'string' || projectKey.length === 0 || projectKey.length > 256) throw new HttpFail(400, 'bad_key');
  if (subpath !== undefined && (typeof subpath !== 'string' || !SUBPATH.test(subpath) || subpath.includes('..'))) throw new HttpFail(400, 'bad_key');
  if (sessionId !== claims.sid) throw new HttpFail(403, 'session_not_in_token');
  return { sessionId, subpath: (subpath as string | undefined) ?? null, projectKey };
}

export class CallbackServer {
  private readonly o: CallbackServerOptions;
  private server: Server | null = null;

  constructor(o: CallbackServerOptions) {
    this.o = o;
  }

  async listen(port: number, host = '127.0.0.1'): Promise<string> {
    this.server = createServer((req, res) => void this.route(req, res));
    await new Promise<void>((resolve) => this.server!.listen(port, host, resolve));
    const a = this.server.address() as AddressInfo;
    return `http://${host}:${a.port}`;
  }

  async close(): Promise<void> {
    const s = this.server;
    this.server = null;
    if (!s) return;
    s.closeAllConnections();
    await new Promise<void>((resolve) => s.close(() => resolve()));
  }

  private claims(req: IncomingMessage, aud: 'session' | 'mcp'): TurnClaims {
    try {
      return this.o.tokens.verify(bearer(req.headers.authorization), aud);
    } catch (e) {
      throw new HttpFail(401, e instanceof TokenError ? `token_${e.reason}` : 'token_invalid');
    }
  }

  private async route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      const url = new URL(req.url ?? '/', 'http://local');
      if (url.pathname.startsWith(`${SESSION_PREFIX}/`) && req.method === 'POST') return await this.session(req, res, url.pathname.slice(SESSION_PREFIX.length + 1));
      if (url.pathname === MCP_PATH) return await this.mcp(req, res);
      if (url.pathname.startsWith('/builder/traces/') && req.method === 'GET') return await this.traces(req, res, url.pathname.slice('/builder/traces/'.length).split('/'));
      if (url.pathname === '/builder/health') return send(res, 200, { ok: true });
      send(res, 404, { error: 'not_found' });
    } catch (e) {
      if (e instanceof HttpFail) return send(res, e.status, { error: e.message });
      send(res, 500, { error: 'internal' });
    }
  }

  private async session(req: IncomingMessage, res: ServerResponse, op: string): Promise<void> {
    const claims = this.claims(req, 'session');
    if (!claims.scopes.includes(op)) throw new HttpFail(403, 'scope');
    const body = await readBody(req);
    if (!isRec(body)) throw new HttpFail(400, 'bad_body');
    const repo = this.o.repo;
    if (op === 'load') {
      const k = sessionKey(body.key, claims);
      return send(res, 200, { entries: await repo.loadSession({ appId: claims.app, sessionId: k.sessionId, subpath: k.subpath }) });
    }
    if (op === 'append') {
      const k = sessionKey(body.key, claims);
      const { appendId, appendSeq, entries } = body;
      if (typeof appendId !== 'string' || !SAFE.test(appendId)) throw new HttpFail(400, 'bad_append_id');
      if (!Number.isInteger(appendSeq) || (appendSeq as number) < 1 || (appendSeq as number) > 100_000) throw new HttpFail(400, 'bad_append_seq');
      if (!Array.isArray(entries) || entries.length > 10_000 || !entries.every((e) => isRec(e) && typeof e.type === 'string')) throw new HttpFail(400, 'bad_entries');
      const outcome = await repo.appendSession(
        { appId: claims.app, sessionId: k.sessionId, subpath: k.subpath, projectKey: k.projectKey, turnId: claims.turn, attempt: claims.attempt, appendId, appendSeq: appendSeq as number },
        entries as SessionEntry[],
      );
      if (outcome === 'conflict') throw new HttpFail(409, 'append_conflict');
      return send(res, 200, { ok: true, duplicate: outcome === 'duplicate' });
    }
    if (op === 'close') {
      const { sessionId, expectedAppends } = body;
      if (sessionId !== claims.sid) throw new HttpFail(403, 'session_not_in_token');
      if (!Number.isInteger(expectedAppends) || (expectedAppends as number) < 0 || (expectedAppends as number) > 10_000) throw new HttpFail(400, 'bad_expected');
      return send(res, 200, await repo.closeSession({ appId: claims.app, sessionId: sessionId as string, turnId: claims.turn, attempt: claims.attempt }, expectedAppends as number));
    }
    throw new HttpFail(404, 'not_found');
  }

  private liveTurn(claims: TurnClaims): LiveTurn {
    const t = this.o.registry.get(claims.turn, claims.attempt);
    if (!t || t.appId !== claims.app || t.taskId !== claims.task) throw new HttpFail(403, 'turn_not_live');
    return t;
  }

  private async mcp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const claims = this.claims(req, 'mcp');
    const turn = this.liveTurn(claims);
    if (req.method !== 'POST') throw new HttpFail(405, 'method_not_allowed');
    const body = await readBody(req);
    const server = buildToolServer(turn, claims.scopes.filter((s): s is McpToolName => (turn.scopes as readonly string[]).includes(s)));
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on('close', () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res, body);
  }

  private async traces(req: IncomingMessage, res: ServerResponse, parts: string[]): Promise<void> {
    if (!this.o.adminToken || bearer(req.headers.authorization) !== this.o.adminToken) throw new HttpFail(401, 'admin_token');
    if (parts.length === 1 && parts[0]) return send(res, 200, { traces: await this.o.repo.traces(decodeURIComponent(parts[0])) });
    if (parts.length === 2 && parts[0] && /^\d+$/.test(parts[1] ?? '')) {
      const t = await this.o.repo.getTrace(decodeURIComponent(parts[0]), Number(parts[1]));
      return t ? send(res, 200, t) : send(res, 404, { error: 'not_found' });
    }
    throw new HttpFail(404, 'not_found');
  }
}

const ok = (v: unknown) => ({ content: [{ type: 'text' as const, text: JSON.stringify(v) }] });
const refuse = (msg: string) => ({ content: [{ type: 'text' as const, text: msg.slice(0, 1000) }], isError: true });

function guard(turn: LiveTurn, name: string, fn: () => Promise<ReturnType<typeof ok>>) {
  turn.onTool(name);
  return fn().catch((e: unknown) => refuse(e instanceof Error ? e.message : 'refused'));
}

export function buildToolServer(turn: LiveTurn, scopes: readonly McpToolName[]): McpServer {
  const server = new McpServer({ name: MCP_SERVER_NAME, version: '0.1.0' });
  const has = (t: McpToolName) => scopes.includes(t);
  if (has('emit_message')) {
    server.registerTool(
      'emit_message',
      {
        description: 'Emit the one message of this turn to the merchant (a builder message from protocol/messages.schema.json), with this turn\'s memory updates in memory (same shape as record_memory updates). The message and the memory are applied together or not at all. Call it exactly once, last, then stop. planHash and versionHash are computed for you.',
        inputSchema: { message: z.record(z.string(), z.unknown()), memory: z.record(z.string(), z.unknown()).optional() },
      },
      (args) =>
        guard(turn, 'emit_message', async () => {
          const m = emitWithMemory(turn, args.message, args.memory);
          return ok({ accepted: m.kind, ...(args.memory ? { recorded: Object.keys(args.memory) } : {}), ...(m.kind === 'plan_card' ? { planHash: m.planHash, cardId: m.cardId } : {}) });
        }),
    );
  }
  if (has('record_memory')) {
    server.registerTool(
      'record_memory',
      {
        description: 'Save memory updates in the middle of a turn (TurnUpdates: state patch, decisions, plan, prd, conversationSummary). Calls merge; the backend applies them after the turn. At the end of a turn, pass the updates in emit_message memory instead.',
        inputSchema: { updates: z.record(z.string(), z.unknown()) },
      },
      (args) =>
        guard(turn, 'record_memory', async () => {
          turn.updates = mergeUpdates(turn.updates, args.updates);
          return ok({ recorded: Object.keys(args.updates) });
        }),
    );
  }
  if (has('request_provisioning')) {
    server.registerTool(
      'request_provisioning',
      {
        description: 'Ask the platform to provision something the app needs (database, secret, oauth_client, webhook, fetch_host). Only records a pending action; nothing is created during the turn.',
        inputSchema: {
          kind: z.enum(['database', 'secret', 'oauth_client', 'webhook', 'fetch_host']),
          reason: z.string().min(1).max(500),
          detail: z.record(z.string(), z.unknown()).optional(),
        },
      },
      (args) =>
        guard(turn, 'request_provisioning', async () => {
          if (JSON.stringify(args.detail ?? {}).length > 4000) throw new Error('detail is too large');
          if (turn.provisioning.length >= 10) throw new Error('at most 10 provisioning requests per turn');
          const p = { kind: args.kind, reason: args.reason, detail: args.detail ?? {} };
          turn.provisioning.push(p);
          return ok({ pending: await turn.onProvision(p) });
        }),
    );
  }
  if (has('run_checks')) {
    server.registerTool(
      'run_checks',
      {
        description: 'Run the builder kit checks on the app workspace and return the findings.',
        inputSchema: { mode: z.enum(['now', 'target']).optional() },
      },
      (args) => guard(turn, 'run_checks', async () => ok(await turn.runChecks(args.mode ?? 'now'))),
    );
  }
  return server;
}
