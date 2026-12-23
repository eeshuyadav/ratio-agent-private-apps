/* eslint-disable @typescript-eslint/no-explicit-any */
import { randomUUID, sign } from "node:crypto";
import { loadKeys, type DashboardKeys, type SigningKey } from "./keys.ts";
import type { Merchant } from "./session.ts";

export interface BuilderEnv {
  readonly a2aUrl: string;
  readonly defaultStoreId: string;
  readonly actorId: string;
  readonly issuer: string;
  readonly audience: string;
  readonly traceUrl: string;
  readonly adminToken: string | undefined;
}

export function builderEnv(env: Record<string, string | undefined> = process.env): BuilderEnv {
  return {
    a2aUrl: (env.A2A_URL ?? "http://127.0.0.1:8787").replace(/\/$/, ""),
    defaultStoreId: env.BUILDER_STORE_ID ?? "19v4an5c5p45",
    actorId: env.BUILDER_ACTOR_ID ?? "owner",
    issuer: env.BUILDER_JWT_ISSUER ?? "arya",
    audience: env.BUILDER_JWT_AUDIENCE ?? "builder",
    traceUrl: (env.BUILDER_TRACE_URL ?? `http://127.0.0.1:${env.BUILDER_CALLBACK_PORT ?? "8790"}`).replace(/\/$/, ""),
    adminToken: env.BUILDER_ADMIN_TOKEN || undefined,
  };
}

const b64 = (v: unknown): string => Buffer.from(JSON.stringify(v)).toString("base64url");

export function serviceJwt(key: SigningKey, cfg: BuilderEnv, storeId: string, nowMs: number = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const head = b64({ alg: "EdDSA", typ: "JWT", kid: key.kid });
  const body = b64({ iss: cfg.issuer, aud: cfg.audience, sub: storeId, store: storeId, mid: storeId, iat, exp: iat + 120, jti: `jti-${randomUUID()}` });
  const sig = sign(null, Buffer.from(`${head}.${body}`), key.privateKey).toString("base64url");
  return `${head}.${body}.${sig}`;
}

export const APPROVAL_DOMAIN = "ratio-builder-approval/v1";

export interface ApprovalFields {
  readonly cardId: string;
  readonly hash: string;
  readonly decision: "approve" | "reject";
  readonly storeId: string;
  readonly signedAt: string;
}

export function approvalMessage(f: ApprovalFields): string {
  for (const v of [f.cardId, f.hash, f.storeId, f.signedAt]) if (/[\r\n]/.test(v)) throw new Error("approval fields are single line");
  return [APPROVAL_DOMAIN, f.cardId, f.hash, f.decision, f.storeId, f.signedAt].join("\n");
}

export function signApproval(key: SigningKey, f: Omit<ApprovalFields, "signedAt">, nowMs: number = Date.now()) {
  const signedAt = new Date(nowMs).toISOString();
  const value = sign(null, Buffer.from(approvalMessage({ ...f, signedAt }), "utf8"), key.privateKey).toString("base64url");
  return { kind: "approval" as const, cardId: f.cardId, hash: f.hash, decision: f.decision, signature: { kid: key.kid, signedAt, value } };
}

export interface RpcReply {
  readonly status: number;
  readonly body: { result?: any; error?: { code: number; message: string; data?: { code?: string; reason?: string; taskId?: string } } };
}

export class A2aClient {
  readonly cfg: BuilderEnv;
  readonly keys: DashboardKeys;
  private seq = 0;

  constructor(cfg: BuilderEnv = builderEnv(), keys: DashboardKeys = loadKeys()) {
    this.cfg = cfg;
    this.keys = keys;
  }

  metadata(m: Merchant): Record<string, unknown> {
    return { builder: { storeId: m.storeId, actor: { userId: m.userId }, channel: "web" } };
  }

  message(m: Merchant, part: Record<string, unknown>, o: { taskId?: string } = {}): Record<string, unknown> {
    return { messageId: randomUUID(), role: "ROLE_USER", parts: [part], ...(o.taskId ? { taskId: o.taskId } : {}), metadata: this.metadata(m) };
  }

  private init(m: Merchant, method: string, params: unknown, headers: Record<string, string> = {}): RequestInit {
    return {
      method: "POST",
      headers: { "content-type": "application/json", "a2a-version": "1.0", authorization: `Bearer ${serviceJwt(this.keys.service, this.cfg, m.storeId)}`, ...headers },
      body: JSON.stringify({ jsonrpc: "2.0", id: `dash-${++this.seq}`, method, params }),
      cache: "no-store",
    };
  }

  async rpc(m: Merchant, method: string, params: unknown): Promise<RpcReply> {
    const res = await fetch(`${this.cfg.a2aUrl}/a2a`, this.init(m, method, params));
    return { status: res.status, body: (await res.json()) as RpcReply["body"] };
  }

  stream(m: Merchant, method: string, params: unknown, o: { lastEventId?: string; signal?: AbortSignal } = {}): Promise<Response> {
    const headers: Record<string, string> = { accept: "text/event-stream" };
    if (o.lastEventId) headers["last-event-id"] = o.lastEventId;
    return fetch(`${this.cfg.a2aUrl}/a2a`, { ...this.init(m, method, params, headers), ...(o.signal ? { signal: o.signal } : {}) });
  }
}
