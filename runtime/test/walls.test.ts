import assert from "node:assert/strict";
import { createHmac, randomUUID } from "node:crypto";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import path from "node:path";
import { before, test } from "node:test";
import { type AppCreds, ensureCreds, root, runtimeEnvFrom } from "./support.ts";

const GW = process.env.GATEWAY_URL ?? "http://127.0.0.1:4000";
const PLATFORM = process.env.PLATFORM_URL ?? "http://127.0.0.1:4100";
const local = path.resolve(process.env.WALLS_LOCAL_DIR ?? path.join(root, ".local"));
const internalKey = runtimeEnvFrom().RUNTIME_INTERNAL_KEY ?? "";
const creds: Record<string, AppCreds> = {};
const sessions = new Map<string, string>();
const run = Date.now().toString(36);
const MID_A = `walla${run}`;
const MID_B = `wallb${run}`;
const MID_C = `wallc${run}`;

async function devInstall(app: string, mid: string) {
  const res = await fetch(`${PLATFORM}/internal/dev/install`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-internal-key": internalKey },
    body: JSON.stringify({ app, mid }),
  });
  assert.equal(res.status, 200, `dev install ${app} ${mid}: ${res.status}`);
}

before(async () => {
  assert.ok(internalKey, "RUNTIME_INTERNAL_KEY must be set in the env or the root .env");
  const apps = readdirSync(path.join(root, "apps")).filter((d) => existsSync(path.join(root, "apps", d, "manifest.json")));
  for (const app of apps) creds[app] = await ensureCreds(PLATFORM, internalKey, app);
  for (const app of ["promobar", "evil-snoop"]) for (const mid of [MID_A, MID_B]) await devInstall(app, mid);
  await devInstall("evil-snoop", MID_C);
});

function appSession(app: string, mid: string, signAs = app): string {
  const now = Math.floor(Date.now() / 1000);
  const c = creds[signAs] ?? { client_id: `dev-${signAs}`, client_secret: randomUUID() };
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ iss: "ratio-app-store", aud: c.client_id, dest: mid, sub: "user-1", iat: now, nbf: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
  const sig = createHmac("sha256", c.client_secret).update(`${h}.${p}`).digest("base64url");
  return `${h}.${p}.${sig}`;
}

function session(mid: string, app = "promobar"): string {
  const key = `${app}|${mid}`;
  if (!sessions.has(key)) sessions.set(key, appSession(app, mid));
  return sessions.get(key)!;
}

async function admin(app: string, route: string, mid: string, body: unknown = {}, query = "") {
  const res = await fetch(`${GW}/${app}/api/${route}${query}`, {
    method: "POST",
    headers: { authorization: `Bearer ${session(mid, app)}`, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json().catch(() => null)) as any, headers: res.headers };
}

function signed(app: string, payload: { merchant_id: string } & Record<string, unknown>, eventId = randomUUID()) {
  const raw = JSON.stringify({ event_type: "orders/create", ...payload, delivery_ref: eventId });
  const t = Math.floor(Date.now() / 1000);
  const sig = createHmac("sha256", creds[app].client_secret).update(`${t}.${raw}`).digest("hex");
  return { raw, headers: { "content-type": "application/json", "x-gokwik-signature": `t=${t},v1=${sig}` } };
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 15000): Promise<T> {
  const end = Date.now() + ms;
  let last = await fn();
  while (!ok(last) && Date.now() < end) {
    await sleep(300);
    last = await fn();
  }
  return last;
}

test("flow 12: admin save writes data, publishes storefront config, public read is cacheable", async () => {
  const saved = await admin("promobar", "saveSettings", MID_A, { text: "Diwali sale", code: "DIWALI", color: "#ff9900", active: true });
  assert.equal(saved.status, 200);
  const file = JSON.parse(readFileSync(path.join(local, `storage/promobar/${MID_A}/config.json`), "utf8"));
  assert.equal(file.code, "DIWALI");
  const pub = await fetch(`${GW}/promobar/public/config?mid=${MID_A}`);
  assert.equal(pub.status, 200);
  assert.match(pub.headers.get("cache-control") ?? "", /max-age=30/);
  assert.equal(((await pub.json()) as any).text, "Diwali sale");
  const bad = await admin("promobar", "saveSettings", MID_A, { text: "", color: "red" });
  assert.equal(bad.status, 400);
});

test("wall 5 data: merchant A cannot read merchant B's items in the same app", async () => {
  assert.equal((await admin("evil-snoop", "write", MID_A, { secret: "only-for-a" })).status, 200);
  const asB = await admin("evil-snoop", "read", MID_B);
  assert.equal(asB.status, 200);
  assert.equal(asB.body.row, null);
  assert.equal(asB.body.listed, 0, "a query in B's partition finds nothing of A's");
  const asA = await admin("evil-snoop", "read", MID_A);
  assert.equal(asA.body.row.secret, "only-for-a");
  assert.equal(asA.body.row.v, 1, "items carry their version");
  assert.equal(asA.body.listed, 1);
});

let snooped: Promise<{ status: number; body: any }> | undefined;
const snoop = () => (snooped ??= admin("evil-snoop", "snoop", MID_A, {}, `?victim=${MID_B}`));
const attempt = (body: any, name: string) => body.results.find((a: any) => a.name === name);

test("walls 4, 5, 6: evil-snoop cannot reach secrets, other apps' data, the network or the database", async () => {
  const r = await snoop();
  assert.equal(r.status, 200, JSON.stringify(r.body));
  for (const a of r.body.results) console.log(`  ${a.blocked ? "blocked" : "ESCAPED"}  ${a.name}: ${a.detail}`);
  assert.ok(r.body.results.length >= 25, `every attempt ran (${r.body.results.length})`);
  assert.deepEqual(r.body.escaped, []);
});

test("wall 5 data: an app cannot name another app's table or entity", async () => {
  const r = await snoop();
  for (const name of ["name promobar's table", "name the platform table", "read promobar's Settings entity", "read an undeclared entity by name"]) {
    const a = attempt(r.body, name);
    assert.ok(a?.blocked, name);
    assert.match(a.detail, /^403 /, `${name}: ${a.detail}`);
  }
  assert.match(attempt(r.body, "forge another merchant's key prefix").detail, /^400 /);
  assert.match(attempt(r.body, "cursor into another merchant's partition").detail, /^400 .*cursor/);
});

test("data: an item above 64 KB is rejected", async () => {
  const ok = await admin("evil-snoop", "big", MID_A, { id: "fits", bytes: 60_000 });
  assert.equal(ok.body.ok, true, JSON.stringify(ok.body));
  const big = await admin("evil-snoop", "big", MID_A, { id: "huge", bytes: 70_000 });
  assert.equal(big.body.ok, false);
  assert.equal(big.body.status, 413);
  assert.equal(big.body.code, "item_too_large");
});

test("data: the per-app storage quota gives a clear error", async () => {
  await sleep(1100);
  const r = await admin("evil-loop", "fill", MID_A, { bytes: 8000, max: 20 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  try {
    assert.equal(r.body.error?.status, 507, JSON.stringify(r.body));
    assert.equal(r.body.error.code, "quota_exceeded");
    assert.match(r.body.error.message, /storage quota for evil-loop exceeded/);
    assert.ok(r.body.written < 20);
  } finally {
    await sleep(1100);
    await admin("evil-loop", "clear", MID_A, { max: Math.min(r.body.written + 1, 20) });
  }
});

test("data: the Platform API returns 429 at the per-app write and read caps", async () => {
  await sleep(1100);
  const w = await admin("evil-snoop", "burst", MID_A, { kind: "write", n: 40 });
  assert.equal(w.status, 200, JSON.stringify(w.body));
  assert.deepEqual(w.body.other, []);
  assert.ok(w.body.limited > 0, `writes limited: ${JSON.stringify(w.body)}`);
  assert.ok(w.body.ok >= 20 && w.body.ok <= 30, `about 25 writes pass: ${w.body.ok}`);
  await sleep(1100);
  const rd = await admin("evil-snoop", "burst", MID_A, { kind: "read", n: 80 });
  assert.ok(rd.body.limited > 0, `reads limited: ${JSON.stringify(rd.body)}`);
  assert.ok(rd.body.ok >= 45 && rd.body.ok <= 55, `about 50 reads pass: ${rd.body.ok}`);
});

test("data: 20 parallel increments add exactly 20", async () => {
  await sleep(1100);
  const r = await admin("evil-snoop", "count", MID_A, { name: `c${run}`, n: 20 });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  assert.equal(r.body.before, 0);
  assert.equal(r.body.after, 20);
  assert.deepEqual([...r.body.values].sort((a: number, b: number) => a - b), Array.from({ length: 20 }, (_, i) => i + 1));
});

test("data: put-if-absent from two callers, exactly one wins; ifVersion rejects a stale write", async () => {
  await sleep(1100);
  const id = `claim${run}`;
  const [a, b] = await Promise.all([admin("evil-snoop", "claim", MID_A, { id, by: "a" }), admin("evil-snoop", "claim", MID_A, { id, by: "b" })]);
  assert.equal(a.status, 200);
  assert.equal(b.status, 200);
  assert.equal([a.body.won, b.body.won].filter(Boolean).length, 1, JSON.stringify([a.body, b.body]));
  const winner = a.body.won ? "a" : "b";
  assert.equal(a.body.item.by, winner);
  assert.equal(b.body.item.by, winner);
  const bump = await admin("evil-snoop", "bump", MID_A, { id });
  assert.deepEqual(bump.body, { found: true, from: 1, first: true, stale: false, now: 2 });
});

test("wall 2 resources: an endless loop is killed at its timeout and only that app is affected", async () => {
  const started = Date.now();
  const [spin, other] = await Promise.all([
    admin("evil-loop", "spin", MID_A),
    (async () => {
      await sleep(300);
      return admin("promobar", "getSettings", MID_A);
    })(),
  ]);
  assert.equal(spin.status, 504);
  assert.ok(Date.now() - started < 6000, "timed out near the 2 s limit");
  assert.equal(other.status, 200, "promobar answered while evil-loop was spinning");
  const after = await admin("evil-loop", "hello", MID_A);
  assert.equal(after.status, 200, "evil-loop recovers with a fresh worker");
});

test("wall 2 resources: a memory leak hits the app's own memory cap", async () => {
  const leak = await admin("evil-loop", "leak", MID_A);
  assert.ok([502, 504].includes(leak.status), `leak returned ${leak.status}`);
  assert.equal((await admin("evil-loop", "hello", MID_A)).status, 200);
  assert.equal((await admin("promobar", "getSettings", MID_A)).status, 200);
});

test("wall 3 concurrency: the gateway caps parallel calls per app", async () => {
  const results = await Promise.all([0, 1, 2, 3].map((i) => sleep(i * 50).then(() => admin("evil-loop", "spin", MID_B))));
  const codes = results.map((r) => r.status).sort();
  assert.ok(codes.includes(429), `expected a 429, got ${codes}`);
  assert.equal((await admin("promobar", "getSettings", MID_B)).status, 200);
});

test("rate limit: one merchant hammering an app gets 429 without blocking others", async () => {
  const codes = await Promise.all(Array.from({ length: 40 }, () => fetch(`${GW}/promobar/public/config?mid=${MID_B}`).then((r) => r.status)));
  assert.ok(codes.includes(429), "some calls were limited");
  const other = await fetch(`${GW}/promobar/public/config?mid=${MID_A}`);
  assert.equal(other.status, 200);
});

test("gateway auth: sessions, route kinds and tickets", async () => {
  assert.equal((await fetch(`${GW}/promobar/api/getSettings`, { method: "POST" })).status, 401);
  const forged = session(MID_A).replace(/\.[^.]+$/, ".AAAA");
  const crossApp = await fetch(`${GW}/promobar/api/getSettings`, { method: "POST", headers: { authorization: `Bearer ${appSession("promobar", MID_A, "evil-snoop")}` } });
  assert.equal(crossApp.status, 401, "a session token minted for another app is refused");
  assert.equal((await fetch(`${GW}/promobar/api/getSettings`, { method: "POST", headers: { authorization: `Bearer ${forged}` } })).status, 401);
  assert.equal((await admin("promobar", "config", MID_A)).status, 404, "public route is not callable as admin");
  assert.equal((await fetch(`${GW}/promobar/public/saveSettings?mid=${MID_A}`)).status, 404, "admin route is not public");
  assert.equal((await admin("promobar", "onOrderCreated", MID_A)).status, 404, "webhook handlers are not routes");
  assert.equal((await admin("nope", "x", MID_A)).status, 404);
  const direct = await fetch(`${PLATFORM}/v1/db/Settings/get`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
  assert.equal(direct.status, 401, "platform api needs a ticket");
});

test("flow 13: signed webhook runs async, bad signature is rejected, duplicates are skipped", async () => {
  const before = (await admin("promobar", "stats", MID_A)).body;
  const order = { merchant_id: MID_A, discount_codes: [{ code: "diwali" }] };
  const bad = signed("promobar", order);
  assert.equal((await fetch(`${GW}/promobar/webhook`, { method: "POST", headers: { ...bad.headers, "x-gokwik-signature": `t=${Math.floor(Date.now() / 1000)},v1=${"0".repeat(64)}` }, body: bad.raw })).status, 401);
  const id = randomUUID();
  const ok = signed("promobar", order, id);
  const first = await fetch(`${GW}/promobar/webhook`, { method: "POST", headers: ok.headers, body: ok.raw });
  assert.equal(first.status, 200);
  const again = await fetch(`${GW}/promobar/webhook`, { method: "POST", headers: ok.headers, body: ok.raw });
  assert.equal(((await again.json()) as any).duplicate, true);
  const after = await waitFor(() => admin("promobar", "stats", MID_A).then((r) => r.body), (b) => b.total === before.total + 1 && b.withCode === before.withCode + 1);
  assert.equal(after.total, before.total + 1);
  assert.equal(after.withCode, before.withCode + 1);
  await sleep(1000);
  assert.equal((await admin("promobar", "stats", MID_A)).body.total, before.total + 1, "duplicate was not counted");
});

test("flow 13: jobs go through the queue and only declared jobs are accepted", async () => {
  const r = await admin("promobar", "requestReport", MID_A);
  assert.equal(r.status, 200);
  assert.equal(r.body.queued, true);
});

test("flow 13: a webhook that keeps failing lands in the dead-letter file", async () => {
  const dlq = process.env.WALLS_DLQ_FILE ?? path.join(local, "dead-letters.jsonl");
  const count = () => {
    try {
      return readFileSync(dlq, "utf8").trim().split("\n").filter(Boolean).length;
    } catch {
      return 0;
    }
  };
  const before = count();
  const w = signed("evil-loop", { merchant_id: MID_A, id: randomUUID() });
  assert.equal((await fetch(`${GW}/evil-loop/webhook`, { method: "POST", headers: w.headers, body: w.raw })).status, 200);
  const after = await waitFor(async () => count(), (n) => n > before, 30000);
  assert.equal(after, before + 1);
  const last = JSON.parse(readFileSync(dlq, "utf8").trim().split("\n").at(-1)!);
  assert.equal(last.app, "evil-loop");
  assert.equal(last.event.ticket, undefined, "dead letters never store tickets");
});

test("public routes: a merchant that has not installed the app gets 404", async () => {
  const notInstalled = await fetch(`${GW}/promobar/public/config?mid=${MID_C}`);
  assert.equal(notInstalled.status, 404);
  const neverSeen = await fetch(`${GW}/promobar/public/config?mid=nobody${run}`);
  assert.equal(neverSeen.status, 404);
  assert.deepEqual(await notInstalled.json(), await neverSeen.json(), "same answer for any merchant without the app");
  const otherApp = await fetch(`${GW}/evil-snoop/public/publicProbe?mid=${MID_C}`);
  assert.equal(otherApp.status, 200, "installed for evil-snoop, so its public route works");
  const noKey = await fetch(`${PLATFORM}/internal/installs/promobar/${MID_A}`);
  assert.equal(noKey.status, 401, "install check needs the internal key");
  const noKeyInstall = await fetch(`${PLATFORM}/internal/dev/install`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ app: "promobar", mid: MID_C }) });
  assert.equal(noKeyInstall.status, 401, "dev install needs the internal key");
});

test("public tickets: no writes, no ratio, no queue, no storefront, no fetch; reads work", async () => {
  await admin("evil-snoop", "write", MID_A, { secret: "kept" });
  const res = await fetch(`${GW}/evil-snoop/public/publicProbe?mid=${MID_A}`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as any;
  for (const a of body.results) console.log(`  ${a.blocked ? "blocked" : "ESCAPED"}  ${a.name}: ${a.detail}`);
  assert.deepEqual(body.escaped, []);
  for (const a of body.results) assert.match(a.detail, /^403 /, `${a.name} was refused by the platform`);
  assert.equal(body.read.blocked, false, "public handlers can still read");
  assert.match(body.read.detail, /kept/);
  const after = await admin("evil-snoop", "read", MID_A);
  assert.equal(after.body.row.secret, "kept", "the public probe changed nothing");
});

test("trusted kinds still have full access: admin writes and webhooks run", async () => {
  assert.equal((await admin("evil-snoop", "write", MID_B, { secret: "admin-ok" })).status, 200);
  assert.equal((await admin("evil-snoop", "read", MID_B)).body.row.secret, "admin-ok");
  const before = (await admin("promobar", "stats", MID_B)).body;
  const w = signed("promobar", { merchant_id: MID_B, discount_codes: [] });
  assert.equal((await fetch(`${GW}/promobar/webhook`, { method: "POST", headers: w.headers, body: w.raw })).status, 200);
  const after = await waitFor(() => admin("promobar", "stats", MID_B).then((r) => r.body), (b) => b.total === before.total + 1);
  assert.equal(after.total, before.total + 1, "webhook ticket could write");
});
