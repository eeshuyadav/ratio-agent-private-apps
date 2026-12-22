import assert from "node:assert/strict";
import { test } from "node:test";
import {
  ACTIONS,
  BridgeError,
  type BridgeEnvelope,
  type BridgeMessage,
  type BridgeOptions,
  createBridgeClient,
  parseOrigins,
  readMerchantId,
} from "../admin/src/bridge.ts";

const DASH = "https://dashboard.example.com";
const STORE_TOKEN = ["merchant", "wide", "store", "token"].join("-");

interface Posted {
  message: BridgeEnvelope;
  target: string;
}

function harness(overrides: Partial<BridgeOptions> = {}) {
  let clock = 1_700_000_000_000;
  const timers: { at: number; fn: () => void; id: number }[] = [];
  let nextTimer = 1;
  const posted: Posted[] = [];
  const listeners = new Set<(ev: BridgeMessage) => void>();
  const parent = { postMessage: (message: unknown, target: string) => posted.push({ message: message as BridgeEnvelope, target }) };
  const self = {
    addEventListener: (_: "message", fn: (ev: BridgeMessage) => void) => listeners.add(fn),
    removeEventListener: (_: "message", fn: (ev: BridgeMessage) => void) => listeners.delete(fn),
  };
  let ids = 0;
  const client = createBridgeClient({
    self,
    parent,
    origins: [DASH, "https://other.example.com"],
    now: () => clock,
    setTimer: (fn, ms) => {
      const id = nextTimer++;
      timers.push({ at: clock + ms, fn, id });
      return id;
    },
    clearTimer: (h) => {
      const i = timers.findIndex((t) => t.id === h);
      if (i >= 0) timers.splice(i, 1);
    },
    newId: () => `r${++ids}`,
    ...overrides,
  });
  const deliver = (data: unknown, origin = DASH, source: unknown = parent) => {
    for (const l of [...listeners]) l({ origin, source, data });
  };
  const host = (action: string, payload?: unknown, requestId = "h1") => deliver({ type: "APP_BRIDGE", version: "1.0", source: "host", action, requestId, payload });
  const advance = (ms: number) => {
    clock += ms;
    for (;;) {
      timers.sort((a, b) => a.at - b.at);
      const t = timers[0];
      if (!t || t.at > clock) break;
      timers.shift();
      t.fn();
    }
  };
  const actions = () => posted.map((p) => p.message.action);
  const requests = () => new Set(posted.filter((p) => p.message.action === ACTIONS.tokenRequest).map((p) => p.message.requestId)).size;
  const lastRequest = () => [...posted].reverse().find((p) => p.message.action === ACTIONS.tokenRequest)?.message;
  return { client, posted, listeners, host, deliver, advance, actions, requests, lastRequest, parent, nowSec: () => Math.floor(clock / 1000) };
}

const flush = () => new Promise((r) => setImmediate(r));

test("handshake: READY on start, READY on PING, ACK on INIT, then a session token request", () => {
  const h = harness();
  h.client.start();
  assert.deepEqual(h.posted.map((p) => [p.message.action, p.target]), [
    [ACTIONS.ready, DASH],
    [ACTIONS.ready, "https://other.example.com"],
  ]);
  h.host(ACTIONS.ping);
  assert.equal(h.posted.at(-1)?.target, DASH);
  assert.equal(h.posted.at(-1)?.message.action, ACTIONS.ready);
  h.host(ACTIONS.init, { merchantId: "m1", merchantName: "Shop", storeId: "m1", platform: "ratio", token: STORE_TOKEN }, "init-7");
  const ack = h.posted.find((p) => p.message.action === ACTIONS.initAck);
  assert.equal(ack?.message.requestId, "init-7");
  const req = h.lastRequest();
  assert.ok(req);
  assert.equal(req.type, "APP_BRIDGE");
  assert.equal(req.version, "1.0");
  assert.equal(req.source, "client");
  assert.ok(h.posted.every((p) => p.target === DASH || p.message.action === ACTIONS.ready));
  assert.deepEqual(h.client.context(), { merchantId: "m1", merchantName: "Shop", storeId: "m1", platform: "ratio" });
  assert.ok(!JSON.stringify(h.posted).includes(STORE_TOKEN));
  assert.ok(!JSON.stringify(h.client.context()).includes(STORE_TOKEN));
});

test("SESSION_TOKEN::RESPONSE yields the token; expiresAt in unix seconds", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  const req = h.lastRequest();
  assert.ok(req);
  h.host(ACTIONS.tokenResponse, { token: "tok-1", expiresAt: h.nowSec() + 60, expiresIn: 60 }, req.requestId);
  assert.equal(await p, "tok-1");
  assert.equal(h.client.getToken(), "tok-1");
  assert.equal(await h.client.ensureToken(), "tok-1");
  assert.equal(h.requests(), 1);
});

test("refreshes about 10 s before expiry and serves the new token", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  h.host(ACTIONS.tokenResponse, { token: "tok-1", expiresAt: h.nowSec() + 60, expiresIn: 60 }, h.lastRequest()?.requestId);
  await p;
  h.advance(49_000);
  assert.equal(h.requests(), 1);
  h.advance(1_000);
  const second = h.lastRequest();
  assert.equal(h.requests(), 2);
  h.host(ACTIONS.tokenResponse, { token: "tok-2", expiresAt: h.nowSec() + 60, expiresIn: 60 }, second?.requestId);
  assert.equal(h.client.getToken(), "tok-2");
});

test("refresh() forces a new token even while the current one is valid (401 path)", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  h.host(ACTIONS.tokenResponse, { token: "tok-1", expiresAt: h.nowSec() + 60 }, h.lastRequest()?.requestId);
  await p;
  const again = h.client.refresh();
  const same = h.client.refresh();
  assert.equal(h.requests(), 2);
  h.host(ACTIONS.tokenResponse, { token: "tok-2", expiresAt: h.nowSec() + 60 }, h.lastRequest()?.requestId);
  assert.equal(await again, "tok-2");
  assert.equal(await same, "tok-2");
});

test("an expired token is not served", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  h.host(ACTIONS.tokenResponse, { token: "tok-1", expiresAt: h.nowSec() + 60 }, h.lastRequest()?.requestId);
  await p;
  h.client.stop();
  h.advance(61_000);
  assert.equal(h.client.getToken(), null);
});

test("SESSION_TOKEN::ERROR rejects with the reason and reports the state", async () => {
  const h = harness();
  const states: string[] = [];
  h.client.onChange((s) => states.push(s.status === "error" ? `error:${s.reason}` : s.status));
  h.client.start();
  const p = h.client.ensureToken();
  h.host(ACTIONS.tokenError, { reason: "not_installed" }, h.lastRequest()?.requestId);
  await assert.rejects(p, (e: unknown) => e instanceof BridgeError && e.reason === "not_installed");
  assert.deepEqual(states, ["error:not_installed"]);
  const q = h.client.refresh();
  h.host(ACTIONS.tokenError, { reason: "something new" }, h.lastRequest()?.requestId);
  await assert.rejects(q, (e: unknown) => e instanceof BridgeError && e.reason === "unavailable");
});

test("a request with no answer times out", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  h.advance(10_000);
  await assert.rejects(p, (e: unknown) => e instanceof BridgeError && e.reason === "timeout");
});

test("a malformed or already expired response is refused", async () => {
  const h = harness();
  h.client.start();
  const p = h.client.ensureToken();
  h.host(ACTIONS.tokenResponse, { token: "", expiresAt: h.nowSec() + 60 }, h.lastRequest()?.requestId);
  await assert.rejects(p, (e: unknown) => e instanceof BridgeError && e.reason === "unavailable");
  const q = h.client.refresh();
  h.host(ACTIONS.tokenResponse, { token: "old", expiresAt: h.nowSec() - 5 }, h.lastRequest()?.requestId);
  await assert.rejects(q, (e: unknown) => e instanceof BridgeError);
});

test("messages from other origins, other windows, the client side or other request ids are ignored", async () => {
  const h = harness();
  h.client.start();
  let settled = false;
  const p = h.client.ensureToken().then((t) => {
    settled = true;
    return t;
  });
  const id = h.lastRequest()?.requestId;
  const good = { type: "APP_BRIDGE", version: "1.0", source: "host", action: ACTIONS.tokenResponse, requestId: id, payload: { token: "evil", expiresAt: h.nowSec() + 60 } };
  h.deliver(good, "https://evil.example.com");
  h.deliver(good, DASH, {});
  h.deliver({ ...good, source: "client" });
  h.deliver({ ...good, type: "ratio:session" });
  h.deliver({ ...good, requestId: "someone-else" });
  await flush();
  assert.equal(settled, false);
  assert.equal(h.client.getToken(), null);
  h.deliver({ ...good, payload: { token: "tok-ok", expiresAt: h.nowSec() + 60 } });
  assert.equal(await p, "tok-ok");
});

test("once the host origin is known, another allowed origin is ignored", () => {
  const h = harness();
  h.client.start();
  h.host(ACTIONS.ping);
  assert.equal(h.client.hostOrigin(), DASH);
  h.deliver({ type: "APP_BRIDGE", version: "1.0", source: "host", action: ACTIONS.init, requestId: "x", payload: { merchantId: "other" } }, "https://other.example.com");
  assert.equal(h.client.context(), null);
});

test("a referrer in the allowed list fixes the host origin before any message", () => {
  const h = harness({ referrer: `${DASH}/merchant-apps/abc` });
  h.client.start();
  assert.deepEqual(h.posted.map((p) => p.target), [DASH]);
});

test("stop removes the listener", () => {
  const h = harness();
  h.client.start();
  assert.equal(h.listeners.size, 1);
  h.client.stop();
  assert.equal(h.listeners.size, 0);
});

test("parseOrigins keeps exact https origins and local http only", () => {
  assert.deepEqual(parseOrigins(` ${DASH}, https://a.example.com/ ,http://evil.example.com,http://localhost:5173,https://x.example.com/path,, nonsense`), [
    DASH,
    "https://a.example.com",
    "http://localhost:5173",
  ]);
  assert.deepEqual(parseOrigins(undefined), []);
});

test("readMerchantId reads merchant-id from the query and rejects junk", () => {
  assert.equal(readMerchantId("?merchant-id=19g6ilfqs8ck"), "19g6ilfqs8ck");
  assert.equal(readMerchantId("?merchant-id=../../x"), null);
  assert.equal(readMerchantId("?mid=abc"), null);
});
