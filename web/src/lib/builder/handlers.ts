/* eslint-disable @typescript-eslint/no-explicit-any */
import { A2aClient, signApproval, type RpcReply } from "./a2a.ts";
import { jwksOf } from "./keys.ts";
import { CardLedger, outputsOf, TaskBook } from "./ledger.ts";
import { getMerchant, isMerchantId, sessionCookie, sessionValue, type Merchant } from "./session.ts";

export interface BuilderDeps {
  readonly client: A2aClient;
  readonly ledger: CardLedger;
  readonly book: TaskBook;
}

const g = globalThis as { __builderDeps?: BuilderDeps };

export function deps(): BuilderDeps {
  g.__builderDeps ??= { client: new A2aClient(), ledger: new CardLedger(), book: new TaskBook() };
  return g.__builderDeps;
}

type Rec = Record<string, unknown>;
const SAFE = /^[A-Za-z0-9._:-]{1,128}$/;
const HASH = /^[0-9a-f]{64}$/;
const CURSOR = /^\d{1,15}$/;
const MAX_TEXT = 4000;

const json = (body: unknown, status = 200): Response => Response.json(body, { status, headers: { "cache-control": "no-store" } });
const bad = (error: string, status = 400): Response => json({ error }, status);
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const onlyKeys = (o: Rec, keys: readonly string[]): boolean => Object.keys(o).every((k) => keys.includes(k));
const safe = (v: unknown): v is string => typeof v === "string" && SAFE.test(v) && !v.includes("..");
const okText = (v: unknown): v is string => typeof v === "string" && v.trim() !== "" && v.length <= MAX_TEXT;

async function body(req: Request): Promise<Rec | null> {
  try {
    const b = (await req.json()) as unknown;
    return isRec(b) ? b : null;
  } catch {
    return null;
  }
}

function rpcFail(r: RpcReply): Response {
  const d = r.body.error?.data ?? {};
  return json({ error: d.code ?? "a2a_error", ...(d.reason ? { reason: d.reason } : {}), ...(d.taskId ? { taskId: d.taskId } : {}) }, r.status >= 400 ? r.status : d.code === "not_found" ? 404 : 409);
}

async function call(d: BuilderDeps, m: Merchant, method: string, params: unknown): Promise<RpcReply | Response> {
  try {
    const r = await d.client.rpc(m, method, params);
    return r.body.error ? rpcFail(r) : r;
  } catch {
    return bad("a2a_unreachable", 502);
  }
}

const merchantOf = (req: Request, d: BuilderDeps): Merchant | null => getMerchant(req, d.client.keys.sessionSecret);
const signedOut = (): Response => bad("signed_out", 401);

function versionOf(task: any): string | null {
  for (const a of [...(task?.artifacts ?? [])].reverse()) {
    const o = a?.parts?.[0]?.data;
    if (o?.kind === "done" && typeof o.version === "string") return o.version;
    if (o?.kind === "install_ready" && typeof o.version === "string") return o.version;
  }
  return null;
}

function summary(task: any, d: BuilderDeps) {
  const b = task?.metadata?.builder ?? {};
  const local = d.book.get(task.id);
  return {
    taskId: task.id as string,
    appId: (b.appId ?? task.contextId) as string,
    state: task.status?.state as string,
    updatedAt: task.status?.timestamp as string | undefined,
    waitingFor: (b.waitingFor ?? null) as string | null,
    paused: Boolean(b.paused),
    intent: b.intent as string | undefined,
    title: local?.title ?? `App ${String(b.appId ?? task.contextId).slice(0, 8)}`,
  };
}

function observeOpen(d: BuilderDeps, task: any): void {
  const open = task?.metadata?.builder?.open;
  if (!open || (open.kind !== "plan_card" && open.kind !== "publish_card")) return;
  const id = `${open.kind === "plan_card" ? "plan-" : "publish-"}${open.id}`;
  const art = (task.artifacts ?? []).find((a: any) => a?.artifactId === id);
  if (art) d.ledger.observe(task.id, art.parts?.[0]?.data);
}

export async function listApps(req: Request, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  const r = await call(d, m, "ListTasks", { pageSize: 100, historyLength: 0, includeArtifacts: true });
  if (r instanceof Response) return r;
  const raw = (r.body.result?.tasks ?? []) as any[];
  const tasks = raw.map((t) => ({ ...summary(t, d), version: versionOf(t), createdAt: d.book.get(t.id)?.createdAt ?? 0 }));
  tasks.sort((a, b) => String(b.updatedAt ?? "").localeCompare(String(a.updatedAt ?? "")));
  const apps = new Map<string, { appId: string; title: string; liveVersion: string | null; latest: (typeof tasks)[number]; tasks: typeof tasks }>();
  for (const t of tasks) {
    const app = apps.get(t.appId) ?? { appId: t.appId, title: t.title, liveVersion: null, latest: t, tasks: [] };
    app.tasks.push(t);
    if (!app.liveVersion && t.state === "TASK_STATE_COMPLETED" && t.version) app.liveVersion = t.version;
    apps.set(t.appId, app);
  }
  for (const a of apps.values()) {
    const first = [...a.tasks].sort((x, y) => x.createdAt - y.createdAt).find((t) => d.book.get(t.taskId));
    if (first) a.title = first.title;
  }
  return json({ storeId: m.storeId, apps: [...apps.values()] });
}

export async function getTask(req: Request, taskId: string, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  if (!safe(taskId)) return bad("invalid_task");
  const r = await call(d, m, "GetTask", { id: taskId, historyLength: 0 });
  if (r instanceof Response) return r;
  const task = r.body.result;
  observeOpen(d, task);
  return json({ task: summary(task, d), turns: d.book.get(taskId)?.turns ?? [] });
}

async function sendMessage(d: BuilderDeps, m: Merchant, part: Rec, taskId?: string): Promise<RpcReply | Response> {
  return call(d, m, "SendMessage", { message: d.client.message(m, part, taskId ? { taskId } : {}), configuration: { historyLength: 0, returnImmediately: true } });
}

export async function send(req: Request, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  const b = await body(req);
  if (!b) return bad("invalid_body");
  switch (b.kind) {
    case "new_request": {
      if (!onlyKeys(b, ["kind", "text", "appId"]) || !okText(b.text)) return bad("invalid_body");
      if (b.appId !== undefined && b.appId !== null && !safe(b.appId)) return bad("invalid_body");
      const r = await sendMessage(d, m, { data: { kind: "new_request", text: b.text, storeFacts: {}, ...(b.appId ? { appId: b.appId } : {}) }, mediaType: "application/json" });
      if (r instanceof Response) return r;
      const task = r.body.result.task;
      d.book.add({ taskId: task.id, appId: task.contextId, title: b.text.slice(0, 80) }, b.text);
      return json({ taskId: task.id, appId: task.contextId });
    }
    case "answer": {
      if (!onlyKeys(b, ["kind", "taskId", "questionId", "optionIds", "text", "label"]) || !safe(b.taskId) || !safe(b.questionId)) return bad("invalid_body");
      const optionIds = b.optionIds ?? [];
      if (!Array.isArray(optionIds) || optionIds.length > 5 || !optionIds.every(safe)) return bad("invalid_body");
      if (b.text !== undefined && b.text !== null && !okText(b.text)) return bad("invalid_body");
      if (optionIds.length === 0 && !b.text) return bad("invalid_body");
      const r = await sendMessage(d, m, { data: { kind: "answer", questionId: b.questionId, optionIds, ...(b.text ? { text: b.text } : {}) }, mediaType: "application/json" }, b.taskId);
      if (r instanceof Response) return r;
      const shown = [typeof b.label === "string" ? b.label.slice(0, 200) : "", typeof b.text === "string" ? b.text : ""].filter(Boolean).join(": ");
      d.book.turn(b.taskId, d.ledger.lastSeq(b.taskId), shown || optionIds.join(", "));
      return json({ ok: true });
    }
    case "continue": {
      if (!onlyKeys(b, ["kind", "taskId", "text"]) || !safe(b.taskId)) return bad("invalid_body");
      if (b.text !== undefined && !okText(b.text)) return bad("invalid_body");
      const text = (b.text as string | undefined) ?? "continue";
      const r = await sendMessage(d, m, { text }, b.taskId);
      if (r instanceof Response) return r;
      d.book.turn(b.taskId, d.ledger.lastSeq(b.taskId), text === "continue" ? "Continue" : text);
      return json({ ok: true });
    }
    default:
      return bad("unsupported_kind");
  }
}

export async function approve(req: Request, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  const b = await body(req);
  if (!b || !onlyKeys(b, ["taskId", "cardId", "hash", "decision"])) return bad("invalid_body");
  const { taskId, cardId, hash, decision } = b;
  if (!safe(taskId) || !safe(cardId) || typeof hash !== "string" || !HASH.test(hash) || (decision !== "approve" && decision !== "reject")) return bad("invalid_body");
  const r = await call(d, m, "GetTask", { id: taskId, historyLength: 0 });
  if (r instanceof Response) return r;
  const task = r.body.result;
  observeOpen(d, task);
  const open = task?.metadata?.builder?.open;
  const seen = d.ledger.latest(taskId);
  if (!seen || !open || open.kind !== seen.kind || open.id !== seen.cardId) return bad("card_closed", 409);
  if (seen.cardId !== cardId || seen.hash !== hash) return bad("hash_mismatch", 409);
  const approval = signApproval(d.client.keys.approval, { cardId, hash, decision, storeId: m.storeId });
  const s = await sendMessage(d, m, { data: approval, mediaType: "application/json" }, taskId);
  if (s instanceof Response) return s;
  const label = seen.kind === "plan_card" ? (decision === "approve" ? "Approved the plan" : "Asked for changes to the plan") : decision === "approve" ? "Publish" : "Not yet";
  d.book.turn(taskId, d.ledger.lastSeq(taskId), label);
  return json({ ok: true });
}

export async function cancel(req: Request, taskId: string, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  if (!safe(taskId)) return bad("invalid_task");
  const r = await call(d, m, "CancelTask", { id: taskId });
  if (r instanceof Response) return r;
  return json({ ok: true, state: r.body.result?.status?.state });
}

function tap(d: BuilderDeps, upstream: ReadableStream<Uint8Array>, onTask?: (task: any) => void): ReadableStream<Uint8Array> {
  const decoder = new TextDecoder();
  let buf = "";
  const scan = (block: string): void => {
    let id: string | null = null;
    let data = "";
    for (const line of block.split("\n")) {
      if (line.startsWith("id: ")) id = line.slice(4);
      else if (line.startsWith("data: ")) data += line.slice(6);
    }
    if (!data) return;
    try {
      const result = (JSON.parse(data) as Rec).result as any;
      const taskId: string | undefined = result?.task?.id ?? result?.statusUpdate?.taskId ?? result?.artifactUpdate?.taskId;
      if (!taskId) return;
      if (result.task) onTask?.(result.task);
      if (id && CURSOR.test(id)) d.ledger.seen(taskId, Number(id));
      if (result.artifactUpdate) for (const o of outputsOf(result)) d.ledger.observe(taskId, o);
    } catch {}
  };
  return upstream.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, ctl) {
        ctl.enqueue(chunk);
        buf += decoder.decode(chunk, { stream: true });
        let at: number;
        while ((at = buf.indexOf("\n\n")) >= 0) {
          scan(buf.slice(0, at));
          buf = buf.slice(at + 2);
        }
      },
    }),
  );
}

async function relay(d: BuilderDeps, res: Response, onTask?: (task: any) => void): Promise<Response> {
  if (!(res.headers.get("content-type") ?? "").includes("text/event-stream") || !res.body) {
    const b = (await res.json().catch(() => ({}))) as RpcReply["body"];
    return rpcFail({ status: res.status, body: b.error ? b : { error: { code: -1, message: "", data: { code: "a2a_error" } } } });
  }
  return new Response(tap(d, res.body, onTask), { headers: { "content-type": "text/event-stream", "cache-control": "no-store, no-transform", connection: "keep-alive", "x-accel-buffering": "no" } });
}

export async function subscribe(req: Request, taskId: string, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  if (!safe(taskId)) return bad("invalid_task");
  const url = new URL(req.url);
  const last = req.headers.get("last-event-id") ?? url.searchParams.get("after") ?? undefined;
  if (last !== undefined && last !== "" && !CURSOR.test(last)) return bad("invalid_cursor");
  try {
    const res = await d.client.stream(m, "SubscribeToTask", { id: taskId }, { ...(last ? { lastEventId: last } : {}), signal: req.signal });
    return await relay(d, res);
  } catch {
    return bad("a2a_unreachable", 502);
  }
}

export async function streamSend(req: Request, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  const b = await body(req);
  if (!b || b.kind !== "new_request" || !onlyKeys(b, ["kind", "text", "appId"]) || !okText(b.text)) return bad("invalid_body");
  if (b.appId !== undefined && b.appId !== null && !safe(b.appId)) return bad("invalid_body");
  const text = b.text;
  const message = d.client.message(m, { data: { kind: "new_request", text, storeFacts: {}, ...(b.appId ? { appId: b.appId } : {}) }, mediaType: "application/json" });
  try {
    const res = await d.client.stream(m, "SendStreamingMessage", { message, configuration: { historyLength: 0 } }, { signal: req.signal });
    let added = false;
    return await relay(d, res, (task) => {
      if (added) return;
      added = true;
      d.book.add({ taskId: task.id, appId: task.contextId, title: text.slice(0, 80) }, text);
    });
  } catch {
    return bad("a2a_unreachable", 502);
  }
}

export function jwks(which: string, d: BuilderDeps = deps()): Response {
  if (which === "service") return json(jwksOf(d.client.keys.service));
  if (which === "approval") return json(jwksOf(d.client.keys.approval));
  return bad("not_found", 404);
}

export async function trace(req: Request, appId: string, d: BuilderDeps = deps()): Promise<Response> {
  const m = merchantOf(req, d);
  if (!m) return signedOut();
  if (!safe(appId)) return bad("invalid_app");
  const owns = await call(d, m, "ListTasks", { contextId: appId, pageSize: 1, historyLength: 0 });
  if (owns instanceof Response) return owns;
  if (((owns.body.result?.tasks ?? []) as unknown[]).length === 0) return bad("not_found", 404);
  const { traceUrl, adminToken } = d.client.cfg;
  if (!adminToken) return json({ available: false });
  let traces: any[];
  try {
    const res = await fetch(`${traceUrl}/builder/traces/${encodeURIComponent(appId)}`, { headers: { authorization: `Bearer ${adminToken}` }, cache: "no-store" });
    if (!res.ok) return json({ available: false });
    traces = ((await res.json()) as { traces?: any[] }).traces ?? [];
  } catch {
    return json({ available: false });
  }
  const turns = traces
    .map((t) => ({
      turnId: t.turnId,
      attempt: t.attempt,
      event: t.event,
      phase: t.phase,
      startedAt: t.startedAt,
      durationMs: t.durationMs,
      outcome: t.outcome,
      failure: t.failure,
      emitted: t.emitted,
      sandbox: ((t.events ?? []) as any[]).filter((e) => e.kind === "sandbox").pop()?.detail ?? null,
      tools: Object.values((t.tools ?? {}) as Record<string, number>).reduce((a, n) => a + n, 0),
      denials: (t.denials ?? []).length,
      costUsd: t.usage?.costUsd ?? null,
      events: ((t.events ?? []) as any[]).slice(-12).map((e) => ({ ms: e.ms, kind: e.kind, detail: typeof e.detail === "string" ? e.detail.slice(0, 160) : undefined })),
    }))
    .sort((a, b) => a.startedAt - b.startedAt);
  return json({ available: true, turns });
}

export function session(req: Request, d: BuilderDeps = deps()): Response {
  const m = merchantOf(req, d);
  return json({ merchant: m, defaultStoreId: d.client.cfg.defaultStoreId });
}

export async function signIn(req: Request, d: BuilderDeps = deps()): Promise<Response> {
  const b = await body(req);
  if (!b || !onlyKeys(b, ["storeId"]) || !isMerchantId(b.storeId)) return bad("invalid_store");
  const m: Merchant = { storeId: b.storeId, userId: d.client.cfg.actorId };
  const res = json({ merchant: m });
  res.headers.append("set-cookie", sessionCookie(req, sessionValue(m, d.client.keys.sessionSecret)));
  return res;
}

export function signOut(req: Request): Response {
  const res = json({ merchant: null });
  res.headers.append("set-cookie", sessionCookie(req, null));
  return res;
}
