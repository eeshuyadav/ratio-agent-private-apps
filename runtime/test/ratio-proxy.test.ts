import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createHmac, randomUUID } from "node:crypto";
import { mkdirSync, rmdirSync, rmSync } from "node:fs";
import { createServer, type IncomingMessage, type Server } from "node:http";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { type AppCreds, ddb, devSecrets, gatewayEnv, getCreds, platformEnv, putCreds, root, type RuntimeEnv } from "./support.ts";

const APP = "ratio-probe";
const DDB = process.env.DYNAMODB_ENDPOINT ?? `http://127.0.0.1:${process.env.DYNAMODB_PORT ?? 8010}`;
const run = Date.now().toString(36);
const workDir = path.join(root, ".local", `ratio-proxy-${run}`);
const children: ChildProcess[] = [];
const logs: string[] = [];
const seen: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

let GW = "";
let PLATFORM = "";
let rt: RuntimeEnv;
let appCreds: AppCreds;
const installed = new Set<string>();
let fake: Server;

type Rec = { method: string; path: string; query: Record<string, string>; auth?: string; body: any; at: number };
type Reply = { status: number; body: unknown; delayMs?: number };
const recs: Rec[] = [];
const tokenCalls: Rec[] = [];
const refreshPlans = new Map<string, Reply[]>();
const allTokens: string[] = [];

const tok = (kind: "at" | "rt", tag: string) => {
  const t = `${kind}-${tag}-${run}-${randomUUID().slice(0, 8)}`;
  allTokens.push(t);
  return t;
};

const PRODUCTS = { data: [{ id: 42, title: "Kurta", price: 99900, tags: ["cotton", "red"] }], meta: { page: 2, next: null } };

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    let s = "";
    req.on("data", (c) => (s += c));
    req.on("end", () => resolve(s));
  });
}

function startFake(): Promise<string> {
  fake = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://fake");
    const raw = await readBody(req);
    let body: any = null;
    try {
      body = raw ? JSON.parse(raw) : null;
    } catch {
      body = raw;
    }
    const rec: Rec = { method: req.method ?? "", path: url.pathname, query: Object.fromEntries(url.searchParams), auth: req.headers.authorization, body, at: Date.now() };
    const send = (status: number, payload: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { "content-type": "application/json", ...headers });
      res.end(JSON.stringify(payload));
    };
    if (url.pathname === "/api/v1/oauth/token") {
      tokenCalls.push(rec);
      const creds = appCreds;
      if (body?.clientId !== creds.client_id || body?.clientSecret !== creds.client_secret) return send(401, { error: "invalid_client" });
      if (body?.grant_type !== "refresh_token") return send(400, { error: "unsupported_grant_type" });
      const plan = refreshPlans.get(body.refresh_token);
      const reply = plan?.shift();
      if (!reply) return send(400, { error: "invalid_grant", error_description: "unknown refresh token" });
      if (reply.delayMs) await sleep(reply.delayMs);
      return send(reply.status, reply.body);
    }
    recs.push(rec);
    const err = url.pathname.match(/^\/api\/v1\/err\/(\d{3})$/);
    if (err) {
      const code = Number(err[1]);
      const headers: Record<string, string> = code === 429 ? { "retry-after": "30" } : {};
      return send(code, { error: `ratio_${code}`, message: code === 403 ? "missing scope: write_orders" : `fake ${code}`, code }, headers);
    }
    if (url.pathname.startsWith("/api/v1/products")) return send(200, PRODUCTS);
    if (url.pathname === "/api/v1/text") {
      res.writeHead(200, { "content-type": "text/plain" });
      return res.end("plain text reply");
    }
    return send(200, { ok: true, method: rec.method, path: rec.path, query: rec.query, received: rec.body });
  });
  return new Promise((resolve) => fake.listen(0, "127.0.0.1", () => resolve(`http://127.0.0.1:${(fake.address() as net.AddressInfo).port}`)));
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as net.AddressInfo).port;
      s.close(() => resolve(port));
    });
    s.on("error", reject);
  });
}

function start(name: string, cmd: string, args: string[], env: Record<string, string>) {
  const child = spawn(cmd, args, { cwd: root, env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
  const collect = (d: Buffer) => logs.push(`[${name}] ${d.toString()}`);
  child.stdout?.on("data", collect);
  child.stderr?.on("data", collect);
  children.push(child);
}

async function waitUp(url: string) {
  for (let i = 0; i < 60; i++) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {}
    await sleep(250);
  }
  throw new Error(`${url} did not come up`);
}

async function waitTcp(port: number) {
  for (let i = 0; i < 60; i++) {
    const ok = await new Promise<boolean>((resolve) => {
      const s = net.connect({ host: "127.0.0.1", port });
      s.on("connect", () => (s.destroy(), resolve(true)));
      s.on("error", () => resolve(false));
    });
    if (ok) return;
    await sleep(250);
  }
  throw new Error(`port ${port} did not open`);
}

before(async () => {
  const build = spawnSync("cargo", ["build", "--quiet"], { cwd: root, stdio: "inherit" });
  assert.equal(build.status, 0, "cargo build");
  mkdirSync(workDir, { recursive: true });
  const env = { APPS_DIR: "apps", DYNAMODB_ENDPOINT: DDB, AWS_REGION: "us-east-1" };
  rt = devSecrets(path.join(workDir, "runtime.env"));
  const prov = spawnSync("./target/debug/platform-api", ["provision"], { cwd: root, env: { ...process.env, ...env } });
  assert.equal(prov.status, 0, `provision against ${DDB}: ${prov.stderr}`);
  appCreds = { client_id: `dev-${APP}`, client_secret: `csec-${randomUUID()}` };
  const ratioBase = await startFake();
  const [pp, gp, rp] = [await freePort(), await freePort(), await freePort()];
  PLATFORM = `http://127.0.0.1:${pp}`;
  GW = `http://127.0.0.1:${gp}`;
  start("platform", "./target/debug/platform-api", [], {
    ...env,
    DEV_INSTALL_ROUTE: "1",
    PLATFORM_ADDR: `127.0.0.1:${pp}`,
    ...platformEnv(rt),
    GATEWAY_INTERNAL_URL: GW,
    STORAGE_DIR: path.join(workDir, "storage"),
    RATIO_API_BASE_URL: ratioBase,
    RUST_LOG: "info",
  });
  start("gateway", "./target/debug/gateway", [], {
    APPS_DIR: "apps",
    DEV_SESSION_TOKENS: "true",
    GATEWAY_ADDR: `127.0.0.1:${gp}`,
    ...gatewayEnv(rt),
    PLATFORM_URL: PLATFORM,
    RUNNER_URL: `http://127.0.0.1:${rp}`,
    DLQ_FILE: path.join(workDir, "dead-letters.jsonl"),
  });
  start("runner", process.execPath, ["shim/src/runner.ts"], { PLATFORM_URL: PLATFORM, RUNNER_PORT: String(rp) });
  await waitUp(`${PLATFORM}/healthz`);
  await waitUp(`${GW}/healthz`);
  await waitTcp(rp);
  assert.equal(await putCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, APP, appCreds), 200, "store app credentials");
});

after(async () => {
  for (const c of children) c.kill();
  await new Promise((r) => fake?.close(r));
  const keys = [{ PK: { S: `APPCRED#${APP}` }, SK: { S: "CRED" } }, ...[...installed].map((mid) => ({ PK: { S: `APP#${APP}` }, SK: { S: `M#${mid}` } }))];
  for (const Key of keys) await ddb(DDB, "DeleteItem", { TableName: "pa-platform", Key }).catch(() => {});
  rmSync(workDir, { recursive: true, force: true });
  try {
    rmdirSync(path.join(root, ".local"));
  } catch {}
});

async function install(mid: string, access_token: string, refresh_token = "", expires_in?: number) {
  const res = await fetch(`${PLATFORM}/internal/dev/install`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-key": rt.RUNTIME_INTERNAL_KEY },
    body: JSON.stringify({ app: APP, mid, access_token, refresh_token, ...(expires_in === undefined ? {} : { expires_in }) }),
  });
  const text = await res.text();
  seen.push(text);
  installed.add(mid);
  assert.equal(res.status, 200, `dev install ${mid}: ${text}`);
}

function session(mid: string, creds: AppCreds = appCreds): string {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ iss: "ratio-app-store", aud: creds.client_id, dest: mid, sub: "user-1", iat: now, nbf: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
  const sig = createHmac("sha256", creds.client_secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

async function admin(route: string, mid: string, body: unknown): Promise<any> {
  const res = await fetch(`${GW}/${APP}/api/${route}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session(mid)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const text = await res.text();
  seen.push(text);
  assert.equal(res.status, 200, `${route} ${mid}: ${res.status} ${text}`);
  return JSON.parse(text);
}

const call = (mid: string, req: Record<string, unknown>) => admin("call", mid, req);
const refreshesWith = (rt: string) => tokenCalls.filter((c) => c.body?.refresh_token === rt);

const MID_A = `rpa${run}`;
const MID_B = `rpb${run}`;
const AT_A = tok("at", "A");
const AT_B = tok("at", "B");

test("1: a GET reaches Ratio with the merchant's bearer token, exact path and query; the reply comes back unchanged", async () => {
  await install(MID_A, AT_A);
  const before = recs.length;
  const r = await call(MID_A, { method: "GET", path: "/api/v1/products/42", query: { page: 2, q: "red shirt", flag: true } });
  assert.deepEqual(r, { ok: true, status: 200, body: PRODUCTS });
  const got = recs.slice(before);
  assert.equal(got.length, 1);
  assert.equal(got[0].method, "GET");
  assert.equal(got[0].path, "/api/v1/products/42");
  assert.deepEqual(got[0].query, { page: "2", q: "red shirt", flag: "true" });
  assert.equal(got[0].auth, `Bearer ${AT_A}`);
  const text = await call(MID_A, { path: "/api/v1/text" });
  assert.deepEqual(text, { ok: true, status: 200, body: "plain text reply" });
});

test("2: two merchants with different tokens each use only their own token", async () => {
  await install(MID_B, AT_B);
  const before = recs.length;
  await Promise.all(Array.from({ length: 6 }, (_, i) => (i % 2 ? MID_B : MID_A)).map((mid) => call(mid, { path: "/api/v1/orders", query: { who: mid } })));
  const got = recs.slice(before);
  assert.equal(got.length, 6);
  for (const r of got) assert.equal(r.auth, `Bearer ${r.query.who === MID_A ? AT_A : AT_B}`, `call for ${r.query.who}`);
  assert.equal(got.filter((r) => r.auth === `Bearer ${AT_A}`).length, 3);
  assert.equal(got.filter((r) => r.auth === `Bearer ${AT_B}`).length, 3);
});

test("3: POST, PUT, PATCH and DELETE carry the JSON body through", async () => {
  const payload = { title: "Kurta", price: 99900, variants: [{ sku: "K-RED-M", qty: 3 }], meta: { gift: true, note: null } };
  for (const method of ["POST", "PUT", "PATCH", "DELETE"]) {
    const before = recs.length;
    const r = await call(MID_A, { method, path: "/api/v1/products/42", body: payload });
    const got = recs.slice(before);
    assert.equal(got.length, 1, method);
    assert.equal(got[0].method, method);
    assert.deepEqual(got[0].body, payload, `${method} body at Ratio`);
    assert.equal(got[0].auth, `Bearer ${AT_A}`);
    assert.equal(r.ok, true);
    assert.equal(r.status, 200);
  }
});

test("4: Ratio errors come back to the app as they are, once each, with no retries", async () => {
  const before = recs.length;
  const tokensBefore = tokenCalls.length;
  for (const code of [401, 403, 404, 429, 500]) {
    const r = await call(MID_A, { path: `/api/v1/err/${code}` });
    assert.equal(r.ok, true, `${code}: ${JSON.stringify(r)}`);
    assert.equal(r.status, code);
    assert.equal(r.body.error, `ratio_${code}`);
    assert.equal(r.body.code, code);
  }
  await sleep(1000);
  const got = recs.slice(before);
  assert.deepEqual(got.map((r) => r.path), [401, 403, 404, 429, 500].map((c) => `/api/v1/err/${c}`), "each error was requested exactly once");
  assert.equal(tokenCalls.length, tokensBefore, "errors never trigger a token refresh");
  assert.equal((await call(MID_A, { path: "/api/v1/products" })).status, 200, "the proxy still works afterwards");
});

test("5: an expired token is refreshed once, stored, and used; the next call does not refresh again", async () => {
  const mid = `rpc${run}`;
  const [at0, rt0, at1, rt1] = [tok("at", "C0"), tok("rt", "C0"), tok("at", "C1"), tok("rt", "C1")];
  await install(mid, at0, rt0, 0);
  refreshPlans.set(rt0, [{ status: 200, body: { access_token: at1, refresh_token: rt1, expires_in: 3600 } }]);
  const before = recs.length;
  assert.equal((await call(mid, { path: "/api/v1/orders" })).status, 200);
  assert.equal((await call(mid, { path: "/api/v1/orders" })).status, 200);
  const used = refreshesWith(rt0);
  assert.equal(used.length, 1, "refreshed exactly once");
  assert.equal(used[0].body.grant_type, "refresh_token");
  assert.equal(used[0].body.clientId, `dev-${APP}`);
  assert.equal(used[0].auth, undefined, "the token call carries no bearer token");
  assert.deepEqual(recs.slice(before).map((r) => r.auth), [`Bearer ${at1}`, `Bearer ${at1}`]);
  assert.equal(recs.filter((r) => r.auth === `Bearer ${at0}`).length, 0, "the expired token never reached Ratio");
});

test("5b: a rotated refresh token is stored, and a refresh reply without one keeps the stored one", async () => {
  const mid = `rpd${run}`;
  const [at0, rt0, at1, rt1, at2, at3, rt3] = [tok("at", "D0"), tok("rt", "D0"), tok("at", "D1"), tok("rt", "D1"), tok("at", "D2"), tok("at", "D3"), tok("rt", "D3")];
  await install(mid, at0, rt0, 0);
  refreshPlans.set(rt0, [{ status: 200, body: { access_token: at1, refresh_token: rt1, expires_in: 0 } }]);
  refreshPlans.set(rt1, [
    { status: 200, body: { access_token: at2, expires_in: 0 } },
    { status: 200, body: { access_token: at3, refresh_token: rt3, expires_in: 3600 } },
  ]);
  const before = recs.length;
  for (let i = 0; i < 4; i++) {
    const r = await call(mid, { path: "/api/v1/orders" });
    assert.equal(r.status, 200, `call ${i}: ${JSON.stringify(r)}`);
  }
  assert.equal(refreshesWith(rt0).length, 1);
  assert.equal(refreshesWith(rt1).length, 2, "the rotated refresh token was stored and kept");
  assert.equal(refreshesWith("").length, 0, "the refresh token was never wiped");
  assert.equal(refreshesWith(rt3).length, 0);
  assert.deepEqual(recs.slice(before).map((r) => r.auth), [at1, at2, at3, at3].map((t) => `Bearer ${t}`));
});

test("6: five concurrent calls with an expired token refresh exactly once and all succeed", async () => {
  const mid = `rpe${run}`;
  const [at0, rt0, at1, rt1] = [tok("at", "E0"), tok("rt", "E0"), tok("at", "E1"), tok("rt", "E1")];
  await install(mid, at0, rt0, 0);
  refreshPlans.set(rt0, [{ status: 200, body: { access_token: at1, refresh_token: rt1, expires_in: 3600 }, delayMs: 300 }]);
  const before = recs.length;
  const r = await admin("many", mid, { n: 5, req: { path: "/api/v1/orders", query: { mid } } });
  assert.equal(r.results.length, 5);
  for (const x of r.results) assert.deepEqual({ ok: x.ok, status: x.status }, { ok: true, status: 200 }, JSON.stringify(x));
  assert.equal(refreshesWith(rt0).length, 1, "the lease allowed a single refresh");
  const got = recs.slice(before);
  assert.equal(got.length, 5);
  for (const g of got) assert.equal(g.auth, `Bearer ${at1}`);
});

test("7: a refused refresh gives a clear error, keeps the stored token, and logs no secret", async () => {
  const mid = `rpf${run}`;
  const [at0, rt0, at1, rt1] = [tok("at", "F0"), tok("rt", "F0"), tok("at", "F1"), tok("rt", "F1")];
  await install(mid, at0, rt0, 0);
  refreshPlans.set(rt0, [
    { status: 400, body: { error: "invalid_grant", error_description: "refresh token revoked" } },
    { status: 200, body: { access_token: at1, refresh_token: rt1, expires_in: 3600 } },
  ]);
  const before = recs.length;
  const refused = await call(mid, { path: "/api/v1/orders" });
  assert.equal(refused.ok, false);
  assert.equal(refused.error.status, 502);
  assert.equal(refused.error.code, "upstream_error");
  assert.match(refused.error.message, /token refresh failed/);
  assert.match(refused.error.message, /invalid_grant/);
  assert.equal(recs.length, before, "nothing was sent to Ratio with a stale token");
  const started = Date.now();
  const retry = await call(mid, { path: "/api/v1/orders" });
  assert.equal(retry.status, 200, `retry: ${JSON.stringify(retry)}`);
  assert.ok(Date.now() - started < 3000, `the failed refresh released its lease (${Date.now() - started} ms)`);
  assert.equal(refreshesWith(rt0).length, 2, "the stored refresh token survived the refusal");
  assert.equal(recs.at(-1)?.auth, `Bearer ${at1}`);
});

test("8: the path guard refuses bad paths before anything reaches Ratio; public tickets cannot use ctx.ratio", async () => {
  const before = recs.length;
  const tokensBefore = tokenCalls.length;
  const bad = [
    "/api/v1/../admin/merchants",
    "/api/v1/orders/..",
    "/api/v1/oauth/token",
    "/api/v1/OAuth/token",
    "/api/v1/oauth",
    "/api/v1/orders/oauth/",
    "/api/v2/orders",
    "/admin/api/v1/orders",
    "/API/v1/orders",
    "api/v1/orders",
    "http://evil.example/api/v1/orders",
    "//evil.example/api/v1/orders",
    "/api/v1/orders?limit=1",
    "/api/v1/orders#x",
    "/api/v1/orders%2F..%2Foauth",
    "/api/v1/ord ers",
    "/api/v1/orders\nHost: evil",
    "/api/v1/orders\\..\\x",
    "/api/v1/orders@evil",
    "/api/v1/órders",
  ];
  const r = await admin("guard", MID_A, { paths: bad });
  for (const x of r.results) {
    assert.equal(x.ok, false, `${JSON.stringify(x.path)} was let through`);
    assert.equal(x.error.status, 403, `${JSON.stringify(x.path)}: ${JSON.stringify(x.error)}`);
    assert.equal(x.error.code, "forbidden");
  }
  const post = await admin("guard", MID_A, { method: "POST", paths: ["/api/v1/oauth/token", "/api/v1/OAUTH/token"] });
  for (const x of post.results) assert.equal(x.error?.status, 403, JSON.stringify(x));
  const method = await call(MID_A, { method: "TRACE", path: "/api/v1/orders" });
  assert.equal(method.error?.status, 400);
  const pub = await fetch(`${GW}/${APP}/public/publicCall?mid=${MID_A}`);
  assert.equal(pub.status, 200);
  const pubBody = (await pub.json()) as any;
  seen.push(JSON.stringify(pubBody));
  assert.equal(pubBody.ok, false);
  assert.equal(pubBody.error.status, 403);
  assert.match(pubBody.error.message, /ctx\.ratio is not allowed from a public handler/);
  assert.equal(recs.length, before, "no request reached the fake Ratio");
  assert.equal(tokenCalls.length, tokensBefore);
});

test("9: a merchant without a token row gets a clear forbidden error", async () => {
  const before = recs.length;
  const r = await call(`rpz${run}`, { path: "/api/v1/orders" });
  assert.equal(r.ok, false);
  assert.equal(r.error.status, 403);
  assert.equal(r.error.code, "forbidden");
  assert.match(r.error.message, /ratio-probe is not installed for this merchant/);
  assert.equal(recs.length, before);
});

const rotated: string[] = [];

test("11: the credential endpoints refuse a missing or wrong internal key and name unknown apps", async () => {
  const url = `${PLATFORM}/internal/apps/${APP}/credentials`;
  const body = JSON.stringify({ client_id: "x", client_secret: "y" });
  for (const headers of [{} as Record<string, string>, { "x-internal-key": "wrong" }, { "x-internal-key": `${rt.RUNTIME_INTERNAL_KEY}x` }]) {
    const get = await fetch(url, { headers });
    assert.equal(get.status, 401);
    const text = await get.text();
    seen.push(text);
    assert.ok(!text.includes(appCreds.client_secret));
    const put = await fetch(url, { method: "PUT", headers: { ...headers, "content-type": "application/json" }, body });
    assert.equal(put.status, 401);
  }
  assert.deepEqual(await getCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, APP), { status: 200, creds: appCreds });
  assert.equal((await getCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, `nope${run}`)).status, 404);
  assert.equal((await getCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, "Bad_Slug")).status, 400);
  assert.equal(await putCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, APP, { client_id: "", client_secret: "y" }), 400);
});

test("12: app credentials are encrypted at rest", async () => {
  const raw = await ddb(DDB, "GetItem", { TableName: "pa-platform", Key: { PK: { S: `APPCRED#${APP}` }, SK: { S: "CRED" } }, ConsistentRead: true });
  assert.ok(raw.Item, "the credential row exists");
  const text = JSON.stringify(raw.Item);
  assert.ok(!text.includes(appCreds.client_secret), "the raw item holds the plain client secret");
  assert.equal(raw.Item.client_id.S, appCreds.client_id);
  assert.ok(raw.Item.client_secret.S.length > appCreds.client_secret.length);
});

test("13: the gateway verifies sessions with credentials from the platform, picks up a rotation, and refuses apps without credentials", async () => {
  await install(MID_A, AT_A);
  const forged = session(MID_A, { client_id: appCreds.client_id, client_secret: "forged" });
  const bad = await fetch(`${GW}/${APP}/api/call`, { method: "POST", headers: { authorization: `Bearer ${forged}`, "content-type": "application/json" }, body: "{}" });
  assert.equal(bad.status, 401);
  await sleep(5200);
  const next = { client_id: appCreds.client_id, client_secret: `csec2-${randomUUID()}` };
  rotated.push(next.client_secret);
  assert.equal(await putCreds(PLATFORM, rt.RUNTIME_INTERNAL_KEY, APP, next), 200);
  const res = await fetch(`${GW}/${APP}/api/call`, { method: "POST", headers: { authorization: `Bearer ${session(MID_A, next)}`, "content-type": "application/json" }, body: JSON.stringify({ path: "/api/v1/orders" }) });
  assert.equal(res.status, 200, await res.text());
  const old = await fetch(`${GW}/${APP}/api/call`, { method: "POST", headers: { authorization: `Bearer ${session(MID_A)}`, "content-type": "application/json" }, body: "{}" });
  assert.equal(old.status, 401, "the old secret stops working after the rotation");
  appCreds.client_secret = next.client_secret;
  const none = await fetch(`${GW}/promobar/api/getSettings`, { method: "POST", headers: { authorization: `Bearer ${session(MID_A)}` } });
  assert.equal(none.status, 401);
  assert.equal(((await none.json()) as any).error, "unknown_app_credentials");
  const hook = await fetch(`${GW}/promobar/webhook`, { method: "POST", headers: { "content-type": "application/json", "x-gokwik-signature": "t=1,v1=" + "0".repeat(64) }, body: "{}" });
  assert.equal(hook.status, 401);
});

test("10: logs and responses never contain access tokens, refresh tokens or the client secret", async () => {
  await sleep(500);
  const text = logs.join("") + seen.join("\n");
  assert.ok(logs.some((l) => l.includes('"ratio"')), "the platform logged proxied calls");
  assert.ok(logs.some((l) => l.includes("token refreshed")), "the platform logged refreshes");
  const secrets = [...allTokens, ...rotated, appCreds.client_secret, rt.RUNTIME_INTERNAL_KEY, rt.RUNTIME_TOKEN_KEY, rt.RUNTIME_TICKET_SIGNING_SEED, rt.RUNTIME_SESSION_KEY];
  for (const s of secrets) assert.ok(!text.includes(s), `a secret leaked (${s.slice(0, 6)}...)`);
  assert.doesNotMatch(text, /Bearer (at|rt)-/);
});
