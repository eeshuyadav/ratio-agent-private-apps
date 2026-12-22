import { generateKeyPairSync, randomUUID, sign, type KeyObject } from 'node:crypto';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { calculateJwkThumbprint, SignJWT, type JWK } from 'jose';
import { approvalPayload, dashboardKeysFromJwks } from '../src/approval.ts';
import { ASSERTION_TYPE, type ClientConfig } from '../src/auth.ts';
import type { BuilderBackend, BuilderContext, BuilderInput } from '../src/backend.ts';
import { ScriptedFakeBackend } from '../src/fakeBackend.ts';
import { createBuilderServer, type BuilderServer } from '../src/server.ts';
import { SqliteRepository } from '../src/store.ts';

export interface KeyPair {
  readonly privateKey: KeyObject;
  readonly jwk: JWK;
  readonly kid: string;
}

export async function keyPair(): Promise<KeyPair> {
  const { privateKey, publicKey } = generateKeyPairSync('ed25519');
  const raw = publicKey.export({ format: 'jwk' }) as JWK;
  const kid = await calculateJwkThumbprint({ kty: 'OKP', crv: 'Ed25519', x: raw.x as string });
  return { privateKey, kid, jwk: { kty: 'OKP', crv: 'Ed25519', alg: 'EdDSA', use: 'sig', kid, x: raw.x } };
}

export class CountingBackend implements BuilderBackend {
  readonly name = 'counting';
  readonly calls: BuilderInput[] = [];
  readonly inner: BuilderBackend;
  constructor(inner: BuilderBackend) {
    this.inner = inner;
  }
  handle(input: BuilderInput, ctx: BuilderContext): Promise<void> {
    this.calls.push(input);
    return this.inner.handle(input, ctx);
  }
}

export interface Harness {
  readonly srv: BuilderServer;
  readonly url: string;
  readonly arya: KeyPair;
  readonly dash: KeyPair;
  readonly backend: CountingBackend;
  readonly clock: { now: number };
  token(scopes: string[], o?: { store?: string; user?: string; mid?: string }): Promise<string>;
  close(): Promise<void>;
}

export const CLIENT_ID = 'arya-test';
export const STORE = 'store-0001';
export const USER = 'user-0001';

export async function start(o: { claimPrefix?: string; dbPath?: string; pauseAfterMs?: number; clients?: (arya: KeyPair) => ClientConfig[]; arya?: KeyPair; dash?: KeyPair } = {}): Promise<Harness> {
  const arya = o.arya ?? (await keyPair());
  const dash = o.dash ?? (await keyPair());
  const clock = { now: Date.parse('2026-12-01T09:00:00.000Z') };
  const now = (): number => clock.now;
  const repo = new SqliteRepository(o.dbPath ?? ':memory:');
  const backend = new CountingBackend(new ScriptedFakeBackend({ stepMs: 0, now }));
  const clients = o.clients?.(arya) ?? [{ clientId: CLIENT_ID, jwks: { keys: [arya.jwk] }, scopes: ['app.build', 'app.edit', 'app.read'] }];
  const srv = createBuilderServer({
    repo,
    backend,
    clients,
    dashboardKeys: dashboardKeysFromJwks({ keys: [dash.jwk] }),
    now,
    sweepEveryMs: 0,
    ...(o.claimPrefix ? { claimPrefix: o.claimPrefix } : {}),
    heartbeatMs: 50,
    ...(o.pauseAfterMs ? { pauseAfterMs: o.pauseAfterMs } : {}),
  });
  const url = await srv.listen();
  return {
    srv,
    url,
    arya,
    dash,
    backend,
    clock,
    async token(scopes, t = {}) {
      const res = await tokenRequest(url, await assertion(arya, `${url}/oauth/token`, clock.now, scopes, t));
      if (res.status !== 200) throw new Error(`token ${res.status} ${JSON.stringify(res.body)}`);
      return res.body.access_token as string;
    },
    async close() {
      await srv.close();
      repo.close();
    },
  };
}

export async function assertion(
  kp: KeyPair,
  aud: string,
  nowMs: number,
  scopes: string[],
  o: { store?: string; user?: string; mid?: string; iss?: string; ttl?: number; jti?: string } = {},
): Promise<string> {
  const iat = Math.floor(nowMs / 1000);
  const claims: Record<string, unknown> = { builder_store: o.store ?? STORE, builder_user: o.user ?? USER, scope: scopes.join(' ') };
  if (o.mid) claims.builder_mid = o.mid;
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'EdDSA', typ: 'JWT', kid: kp.kid })
    .setIssuer(o.iss ?? CLIENT_ID)
    .setSubject(o.iss ?? CLIENT_ID)
    .setAudience(aud)
    .setIssuedAt(iat)
    .setExpirationTime(iat + (o.ttl ?? 300))
    .setJti(o.jti ?? randomUUID())
    .sign(kp.privateKey);
}

export async function tokenRequest(url: string, jwt: string, scope?: string): Promise<{ status: number; body: Record<string, unknown> }> {
  const form = new URLSearchParams({ grant_type: 'client_credentials', client_assertion_type: ASSERTION_TYPE, client_assertion: jwt });
  if (scope) form.set('scope', scope);
  const res = await fetch(`${url}/oauth/token`, { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: form.toString() });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

let rpcSeq = 0;

export async function rpc(url: string, token: string | null, method: string, params: unknown, headers: Record<string, string> = {}): Promise<{ status: number; body: any }> {
  const res = await fetch(`${url}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'a2a-version': '1.0', ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: '2.0', id: ++rpcSeq, method, params }),
  });
  return { status: res.status, body: await res.json() };
}

export function meta(o: { store?: string; user?: string; mid?: string } = {}): Record<string, unknown> {
  return { builder: { storeId: o.store ?? STORE, actor: { userId: o.user ?? USER }, channel: 'web', chatRef: 'chat-0001', language: 'en', ...(o.mid ? { mid: o.mid } : {}) } };
}

export function message(part: Record<string, unknown>, o: { taskId?: string; contextId?: string; messageId?: string; store?: string; user?: string; mid?: string } = {}): Record<string, unknown> {
  return {
    message: {
      messageId: o.messageId ?? randomUUID(),
      role: 'ROLE_USER',
      parts: [part],
      ...(o.taskId ? { taskId: o.taskId } : {}),
      ...(o.contextId ? { contextId: o.contextId } : {}),
      metadata: meta(o),
    },
    configuration: { historyLength: 0, returnImmediately: true },
  };
}

export const data = (d: Record<string, unknown>): Record<string, unknown> => ({ data: d, mediaType: 'application/json' });

export function approval(dash: KeyPair, cardId: string, hash: string, decision: 'approve' | 'reject', nowMs: number, storeId = STORE): Record<string, unknown> {
  const signedAt = new Date(nowMs).toISOString();
  const value = sign(null, approvalPayload({ cardId, hash, decision, storeId, signedAt }), dash.privateKey).toString('base64url');
  return data({ kind: 'approval', cardId, hash, decision, signature: { kid: dash.kid, signedAt, value } });
}

export async function waitFor(h: Harness, token: string, taskId: string, pred: (task: any) => boolean): Promise<any> {
  for (let i = 0; i < 200; i++) {
    await h.srv.engine.idle();
    const r = await rpc(h.url, token, 'GetTask', { id: taskId, historyLength: 0 });
    if (r.body.result && pred(r.body.result)) return r.body.result;
    await new Promise((res) => setTimeout(res, 5));
  }
  throw new Error('waitFor timed out');
}

export const openCard = (task: any): any => {
  const open = task.metadata.builder.open;
  if (!open) return null;
  const prefix = open.kind === 'question' ? 'question-' : open.kind === 'plan_card' ? 'plan-' : 'publish-';
  return task.artifacts.find((a: any) => a.artifactId === `${prefix}${open.id}`).parts[0].data;
};

export async function sse(url: string, token: string, method: string, params: unknown): Promise<{ status: number; events: any[]; heartbeats: number; raw: string }> {
  const res = await fetch(`${url}/a2a`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', accept: 'text/event-stream', 'a2a-version': '1.0', authorization: `Bearer ${token}` },
    body: JSON.stringify({ jsonrpc: '2.0', id: 'stream-1', method, params }),
  });
  const raw = await res.text();
  if (!(res.headers.get('content-type') ?? '').includes('text/event-stream')) return { status: res.status, events: [JSON.parse(raw)], heartbeats: 0, raw };
  const events = raw
    .split('\n\n')
    .filter((b) => b.startsWith('data: '))
    .map((b) => JSON.parse(b.slice(6)));
  return { status: res.status, events, heartbeats: raw.split(': heartbeat').length - 1, raw };
}

export async function jwksServer(keys: JWK[]): Promise<{ url: string; hits: () => number; close: () => Promise<void> }> {
  let hits = 0;
  const server: Server = createServer((_req, res) => {
    hits++;
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ keys }));
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/.well-known/jwks.json`,
    hits: () => hits,
    close: () => new Promise<void>((r) => server.close(() => r())),
  };
}
