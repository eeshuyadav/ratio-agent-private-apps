/* eslint-disable @typescript-eslint/no-explicit-any */
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, describe, it } from "node:test";
import { dashboardKeysFromJwks, verifyApproval } from "../../a2a/src/approval.ts";
import { ScriptedFakeBackend } from "../../a2a/src/fakeBackend.ts";
import { createBuilderServer, type BuilderServer } from "../../a2a/src/server.ts";
import { SqliteRepository } from "../../a2a/src/store.ts";
import { A2aClient, builderEnv, serviceJwt, signApproval } from "../src/lib/builder/a2a.ts";
import { approve, getTask, listApps, send, signIn, streamSend, subscribe, type BuilderDeps } from "../src/lib/builder/handlers.ts";
import { getMerchant } from "../src/lib/builder/session.ts";
import { jwksOf, loadKeys, writePublicJwks, type DashboardKeys } from "../src/lib/builder/keys.ts";
import { CardLedger, TaskBook } from "../src/lib/builder/ledger.ts";

const STORE = "19v4an5c5p45";
const dir = mkdtempSync(join(tmpdir(), "builder-web-"));
let keys: DashboardKeys;
let srv: BuilderServer;
let repo: SqliteRepository;
let d: BuilderDeps;
let cookie = "";

const post = (path: string, body: unknown, c: string = cookie) => new Request(`http://web${path}`, { method: "POST", headers: { "content-type": "application/json", cookie: c }, body: JSON.stringify(body) });
const get = (path: string, headers: Record<string, string> = {}, c: string = cookie, signal?: AbortSignal) => new Request(`http://web${path}`, { headers: { cookie: c, ...headers }, ...(signal ? { signal } : {}) });

async function login(storeId: string): Promise<string> {
  const r = await signIn(post("/api/builder/session", { storeId }, ""), d);
  assert.equal(r.status, 200);
  const set = r.headers.get("set-cookie") ?? "";
  assert.match(set, /HttpOnly/);
  return set.split(";")[0];
}

async function* frames(res: Response): AsyncGenerator<{ id: string | null; result: any }> {
  const reader = (res.body as ReadableStream<Uint8Array>).getReader();
  const dec = new TextDecoder();
  let buf = "";
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += dec.decode(value, { stream: true });
      let at: number;
      while ((at = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, at);
        buf = buf.slice(at + 2);
        if (block.startsWith(":")) continue;
        let id: string | null = null;
        let data = "";
        for (const line of block.split("\n")) {
          if (line.startsWith("id: ")) id = line.slice(4);
          else if (line.startsWith("data: ")) data += line.slice(6);
        }
        yield { id, result: (JSON.parse(data) as { result: unknown }).result };
      }
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
}

const outputOf = (r: any): any => r?.artifactUpdate?.artifact?.parts?.[0]?.data;

before(async () => {
  keys = loadKeys(join(dir, "keys.json"));
  repo = new SqliteRepository(":memory:");
  srv = createBuilderServer({
    repo,
    backend: new ScriptedFakeBackend({ stepMs: 0 }),
    clients: [],
    dashboardKeys: dashboardKeysFromJwks(jwksOf(keys.approval)),
    serviceJwt: { issuer: "arya", audience: "builder", jwks: jwksOf(keys.service), scopes: ["app.build", "app.edit", "app.read"] },
    sweepEveryMs: 0,
    heartbeatMs: 50,
  });
  const url = await srv.listen();
  d = { client: new A2aClient({ ...builderEnv({}), a2aUrl: url }, keys), ledger: new CardLedger(), book: new TaskBook(join(dir, "tasks.json")) };
  cookie = await login(STORE);
});

after(async () => {
  await srv.close();
  repo.close();
});

describe("keys", () => {
  it("are generated once, kept with mode 600 and reloaded unchanged", () => {
    const file = join(dir, "keys.json");
    assert.equal(statSync(file).mode & 0o777, 0o600);
    assert.equal(loadKeys(file).service.kid, keys.service.kid);
    assert.notEqual(keys.service.kid, keys.approval.kid);
    const paths = writePublicJwks(join(dir, "pub"), keys);
    for (const p of [paths.service, paths.approval]) assert.ok(!readFileSync(p, "utf8").includes('"d"'));
  });
});

describe("signing", () => {
  it("signs approvals the way a2a verifies them", () => {
    const a = signApproval(keys.approval, { cardId: "plan-1", hash: "a".repeat(64), decision: "approve", storeId: STORE }, Date.now());
    const ok = verifyApproval(a, STORE, dashboardKeysFromJwks(jwksOf(keys.approval)), Date.now());
    assert.deepEqual(ok, { ok: true });
    assert.equal(verifyApproval(a, "other-store", dashboardKeysFromJwks(jwksOf(keys.approval)), Date.now()).ok, false);
    assert.equal(verifyApproval(a, STORE, dashboardKeysFromJwks(jwksOf(keys.service)), Date.now()).ok, false);
  });

  it("signs a per-call service JWT the server accepts once", async () => {
    const jwt = serviceJwt(keys.service, d.client.cfg, STORE);
    const p = await srv.issuer.authenticate(`Bearer ${jwt}`);
    assert.equal(p.storeId, STORE);
    await assert.rejects(srv.issuer.authenticate(`Bearer ${jwt}`));
  });
});

describe("session", () => {
  it("keeps the merchant in a signed cookie and refuses a tampered one", async () => {
    assert.deepEqual(getMerchant(get("/"), keys.sessionSecret), { storeId: STORE, userId: "owner" });
    const [name, value] = cookie.split("=");
    const [body, sig] = value.split(".");
    const forged = Buffer.from(JSON.stringify({ s: "other-store", u: "owner", e: 9e9 })).toString("base64url");
    assert.equal(getMerchant(get("/", {}, `${name}=${forged}.${sig}`), keys.sessionSecret), null);
    assert.equal(getMerchant(get("/", {}, `${name}=${body}.x${sig.slice(1)}`), keys.sessionSecret), null);
    assert.equal((await listApps(get("/api/builder/tasks", {}, ""), d)).status, 401);
    assert.equal((await send(post("/api/builder/tasks", { kind: "new_request", text: "x" }, ""), d)).status, 401);
    assert.equal((await signIn(post("/api/builder/session", { storeId: "../etc" }, ""), d)).status, 400);
  });
});

describe("routes", () => {
  it("refuse an approval sent as typed input", async () => {
    const r = await send(post("/api/builder/tasks", { kind: "approval", taskId: "t1", cardId: "plan-1", hash: "a".repeat(64), decision: "approve" }), d);
    assert.equal(r.status, 400);
    assert.equal(((await r.json()) as { error: string }).error, "unsupported_kind");
  });

  it("refuse approval bodies with extra fields such as a signature", async () => {
    const r = await approve(post("/api/builder/approve", { taskId: "t1", cardId: "plan-1", hash: "a".repeat(64), decision: "approve", signature: { value: "x" } }), d);
    assert.equal(r.status, 400);
  });

  it("run the fake flow end to end: question, answer, plan, progress, publish, done", async () => {
    const created = await send(post("/api/builder/tasks", { kind: "new_request", text: "Show a banner for new shoppers" }), d);
    assert.equal(created.status, 200);
    const { taskId, appId } = (await created.json()) as { taskId: string; appId: string };
    assert.ok(taskId && appId);

    const ctl = new AbortController();
    const stream = await subscribe(get(`/api/builder/tasks/${taskId}/stream`, { "last-event-id": "0" }, cookie, ctl.signal), taskId, d);
    assert.match(stream.headers.get("content-type") ?? "", /text\/event-stream/);
    const kinds: string[] = [];
    const ids: number[] = [];
    let finalState = "";
    for await (const f of frames(stream)) {
      if (f.id) ids.push(Number(f.id));
      const out = outputOf(f.result);
      if (out) kinds.push(out.kind);
      if (out?.kind === "question" && !kinds.includes("plan_card")) {
        const r = await send(post("/api/builder/tasks", { kind: "answer", taskId, questionId: out.questionId, optionIds: [out.options[1].id], label: out.options[1].label }), d);
        assert.equal(r.status, 200);
      }
      if (out?.kind === "plan_card") {
        const typed = await send(post("/api/builder/tasks", { kind: "continue", taskId, text: "approve" }), d);
        assert.equal(typed.status, 409);
        assert.equal(((await typed.json()) as { error: string }).error, "approval_signature_required");
        const wrong = await approve(post("/api/builder/approve", { taskId, cardId: out.cardId, hash: "0".repeat(64), decision: "approve" }), d);
        assert.equal(wrong.status, 409);
        assert.equal(((await wrong.json()) as { error: string }).error, "hash_mismatch");
        const ok = await approve(post("/api/builder/approve", { taskId, cardId: out.cardId, hash: out.planHash, decision: "approve" }), d);
        assert.equal(ok.status, 200);
      }
      if (out?.kind === "publish_card") {
        const stale = await approve(post("/api/builder/approve", { taskId, cardId: "plan-1", hash: "1".repeat(64), decision: "approve" }), d);
        assert.equal(stale.status, 409);
        const ok = await approve(post("/api/builder/approve", { taskId, cardId: out.cardId, hash: out.versionHash, decision: "approve" }), d);
        assert.equal(ok.status, 200);
      }
      const st = f.result?.statusUpdate?.status?.state;
      if (st === "TASK_STATE_COMPLETED" || st === "TASK_STATE_FAILED") {
        finalState = st;
        break;
      }
    }
    ctl.abort();
    assert.equal(finalState, "TASK_STATE_COMPLETED");
    for (const k of ["progress", "question", "plan_card", "preview", "test_report", "publish_card", "install_ready", "done"]) assert.ok(kinds.includes(k), `saw ${k}`);
    assert.ok(kinds.indexOf("question") < kinds.indexOf("plan_card") && kinds.indexOf("plan_card") < kinds.indexOf("publish_card") && kinds.indexOf("publish_card") < kinds.indexOf("done"));

    const mid = ids[Math.floor(ids.length / 2)];
    const resumed = await subscribe(get(`/api/builder/tasks/${taskId}/stream`, { "last-event-id": String(mid) }), taskId, d);
    const replay: number[] = [];
    for await (const f of frames(resumed)) if (f.id && !f.result.task) replay.push(Number(f.id));
    assert.ok(replay.length > 0 && replay.every((s) => s > mid));

    const ended = await subscribe(get(`/x`, { "last-event-id": String(Math.max(...ids)) }), taskId, d);
    assert.equal(((await ended.json()) as { error: string }).error, "task_ended");

    const t = (await (await getTask(get("/"), taskId, d)).json()) as { task: { state: string; title: string }; turns: { text: string }[] };
    assert.equal(t.task.state, "TASK_STATE_COMPLETED");
    assert.equal(t.task.title, "Show a banner for new shoppers");
    assert.deepEqual(t.turns.map((x) => x.text), ["Show a banner for new shoppers", "First-time shoppers", "Approved the plan", "Publish"]);

    const list = (await (await listApps(get("/api/builder/tasks"), d)).json()) as { apps: { appId: string; liveVersion: string | null; title: string }[] };
    const app = list.apps.find((a) => a.appId === appId);
    assert.equal(app?.liveVersion, "1.0.0");
    assert.equal(app?.title, "Show a banner for new shoppers");

    const other = await login("store-other");
    assert.equal((await getTask(get("/", {}, other), taskId, d)).status, 404);
    assert.equal((await approve(post("/api/builder/approve", { taskId, cardId: "plan-1", hash: "a".repeat(64), decision: "approve" }, other), d)).status, 404);
    const otherList = (await (await listApps(get("/api/builder/tasks", {}, other), d)).json()) as { apps: unknown[] };
    assert.equal(otherList.apps.length, 0);
  });

  it("relay SendStreamingMessage for a new request", async () => {
    const res = await streamSend(post("/api/builder/stream", { kind: "new_request", text: "A countdown timer" }), d);
    let question: any;
    let taskId = "";
    for await (const f of frames(res)) {
      taskId ||= f.result?.task?.id ?? "";
      const out = outputOf(f.result);
      if (out?.kind === "question") {
        question = out;
        break;
      }
    }
    assert.equal(question.questionId, "q-audience");
    assert.equal(d.book.get(taskId)?.title, "A countdown timer");
  });
});
