import assert from "node:assert/strict";
import { type ChildProcess, spawn, spawnSync } from "node:child_process";
import { createCipheriv, createHmac, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, rmdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createServer, type Server } from "node:http";
import net from "node:net";
import path from "node:path";
import { after, before, test } from "node:test";
import { ddb, devSecrets, gatewayEnv, getCreds, parseEnvFile, platformEnv, root, RUNTIME_KEYS, type RuntimeEnv } from "./support.ts";

const APP = "ratio-probe";
const DDB = process.env.DYNAMODB_ENDPOINT ?? `http://127.0.0.1:${process.env.DYNAMODB_PORT ?? 8010}`;
const run = Date.now().toString(36);
const workDir = path.join(root, ".local", `migrate-secrets-${run}`);
const oldDir = path.join(workDir, "old-secrets");
const envFile = path.join(workDir, "migrated.env");
const MID = `mig${run}`;
const ACCESS = `at-migrated-${randomUUID()}`;
const children: ChildProcess[] = [];
const logs: string[] = [];
const bearers: string[] = [];
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let old: RuntimeEnv;
let fake: Server;
const apps = {
  [APP]: { client_id: `dev-${APP}`, client_secret: `old-secret-${randomUUID()}` },
  promobar: { client_id: "dev-promobar", client_secret: `old-secret-${randomUUID()}` },
};

function seal(keyB64: string, plain: string, aad: string): string {
  const nonce = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", Buffer.from(keyB64, "base64"), nonce);
  c.setAAD(Buffer.from(aad));
  const ct = Buffer.concat([c.update(plain, "utf8"), c.final()]);
  return Buffer.concat([nonce, ct, c.getAuthTag()]).toString("base64");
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
  for (let i = 0; i < 80; i++) {
    if (await fetch(url).then((r) => r.ok, () => false)) return;
    await sleep(250);
  }
  throw new Error(`${url} did not come up: ${logs.join("").slice(-2000)}`);
}

function migrate(env: Record<string, string> = {}) {
  return spawnSync("./target/debug/platform-api", ["migrate-secrets", oldDir, envFile], {
    cwd: root,
    env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "", DYNAMODB_ENDPOINT: DDB, AWS_REGION: "us-east-1", ...env },
    encoding: "utf8",
  });
}

const tokenKey = () => ({ PK: { S: `APP#${APP}` }, SK: { S: `M#${MID}` } });

before(async () => {
  assert.equal(spawnSync("cargo", ["build", "--quiet"], { cwd: root, stdio: "inherit" }).status, 0, "cargo build");
  mkdirSync(oldDir, { recursive: true });
  old = devSecrets(path.join(workDir, "values.env"));
  rmSync(path.join(workDir, "values.env"));
  writeFileSync(path.join(oldDir, "gateway-secrets.json"), JSON.stringify({ ticket_signing_seed: old.RUNTIME_TICKET_SIGNING_SEED, session_key: old.RUNTIME_SESSION_KEY, internal_key: old.RUNTIME_INTERNAL_KEY, apps }), { mode: 0o600 });
  writeFileSync(path.join(oldDir, "platform-secrets.json"), JSON.stringify({ ticket_public_key: old.RUNTIME_TICKET_PUBLIC_KEY, internal_key: old.RUNTIME_INTERNAL_KEY, token_key: old.RUNTIME_TOKEN_KEY, apps }), { mode: 0o600 });
  const prov = spawnSync("./target/debug/platform-api", ["provision"], { cwd: root, env: { ...process.env, APPS_DIR: "apps", DYNAMODB_ENDPOINT: DDB, AWS_REGION: "us-east-1" } });
  assert.equal(prov.status, 0, `provision against ${DDB}: ${prov.stderr}`);
  const aad = `${APP}|${MID}`;
  await ddb(DDB, "PutItem", {
    TableName: "pa-platform",
    Item: {
      ...tokenKey(),
      type: { S: "OAUTH" },
      access_token: { S: seal(old.RUNTIME_TOKEN_KEY, ACCESS, aad) },
      refresh_token: { S: seal(old.RUNTIME_TOKEN_KEY, "", aad) },
      expires_at: { N: String(Math.floor(Date.now() / 1000) + 3600) },
      updated_at: { N: String(Math.floor(Date.now() / 1000)) },
    },
  });
  fake = createServer((req, res) => {
    bearers.push(String(req.headers.authorization ?? ""));
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  });
  await new Promise<void>((r) => fake.listen(0, "127.0.0.1", () => r()));
});

after(async () => {
  for (const c of children) c.kill();
  await new Promise((r) => fake?.close(r));
  for (const Key of [tokenKey(), ...Object.keys(apps).map((s) => ({ PK: { S: `APPCRED#${s}` }, SK: { S: "CRED" } }))]) {
    await ddb(DDB, "DeleteItem", { TableName: "pa-platform", Key }).catch(() => {});
  }
  rmSync(workDir, { recursive: true, force: true });
  try {
    rmdirSync(path.join(root, ".local"));
  } catch {}
});

test("a conflicting value in the env file stops the migration before anything is written, without printing values", () => {
  writeFileSync(envFile, `OTHER=1\nRUNTIME_TOKEN_KEY=${randomBytes(32).toString("base64")}\n`, { mode: 0o644 });
  const r = migrate();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /RUNTIME_TOKEN_KEY/);
  for (const v of [...Object.values(old), ...Object.values(apps).map((a) => a.client_secret)]) assert.ok(!(r.stdout + r.stderr).includes(v));
  rmSync(envFile);
});

test("migrate-secrets keeps the token key, so stored merchant tokens still decrypt, and app credentials are readable through the internal GET", async () => {
  writeFileSync(envFile, "OTHER=1\n", { mode: 0o644 });
  const r = migrate();
  assert.equal(r.status, 0, r.stderr);
  const printed = r.stdout + r.stderr;
  for (const v of [...Object.values(old), ...Object.values(apps).map((a) => a.client_secret)]) assert.ok(!printed.includes(v), "the migration printed a secret value");
  for (const k of RUNTIME_KEYS) assert.ok(printed.includes(k), `named ${k}`);
  assert.equal(statSync(envFile).mode & 0o777, 0o600);
  const migrated = parseEnvFile(envFile);
  assert.equal(migrated.OTHER, "1");
  for (const k of RUNTIME_KEYS) assert.equal(migrated[k], old[k], `${k} kept`);
  assert.equal(migrate().status, 0, "a second run is a no-op");
  assert.equal(readFileSync(envFile, "utf8").split("\n").filter((l) => l.startsWith("RUNTIME_")).length, RUNTIME_KEYS.length);

  const env = migrated as unknown as RuntimeEnv;
  const [pp, gp, rp] = [await freePort(), await freePort(), await freePort()];
  const PLATFORM = `http://127.0.0.1:${pp}`;
  const GW = `http://127.0.0.1:${gp}`;
  start("platform", "./target/debug/platform-api", [], {
    APPS_DIR: "apps",
    DYNAMODB_ENDPOINT: DDB,
    AWS_REGION: "us-east-1",
    PLATFORM_ADDR: `127.0.0.1:${pp}`,
    GATEWAY_INTERNAL_URL: GW,
    STORAGE_DIR: path.join(workDir, "storage"),
    RATIO_API_BASE_URL: `http://127.0.0.1:${(fake.address() as net.AddressInfo).port}`,
    ...platformEnv(env),
  });
  start("gateway", "./target/debug/gateway", [], { APPS_DIR: "apps", GATEWAY_ADDR: `127.0.0.1:${gp}`, PLATFORM_URL: PLATFORM, RUNNER_URL: `http://127.0.0.1:${rp}`, DLQ_FILE: path.join(workDir, "dlq.jsonl"), ...gatewayEnv(env) });
  start("runner", process.execPath, ["shim/src/runner.ts"], { PLATFORM_URL: PLATFORM, RUNNER_PORT: String(rp) });
  await waitUp(`${PLATFORM}/healthz`);
  await waitUp(`${GW}/healthz`);
  await sleep(300);

  for (const [slug, creds] of Object.entries(apps)) assert.deepEqual(await getCreds(PLATFORM, env.RUNTIME_INTERNAL_KEY, slug), { status: 200, creds });
  const raw = await ddb(DDB, "GetItem", { TableName: "pa-platform", Key: { PK: { S: `APPCRED#${APP}` }, SK: { S: "CRED" } } });
  assert.ok(!JSON.stringify(raw).includes(apps[APP].client_secret), "credentials are encrypted at rest");

  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
  const p = Buffer.from(JSON.stringify({ iss: "ratio-app-store", aud: apps[APP].client_id, dest: MID, sub: "u1", iat: now, nbf: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
  const token = `${h}.${p}.${createHmac("sha256", apps[APP].client_secret).update(`${h}.${p}`).digest("base64url")}`;
  const res = await fetch(`${GW}/${APP}/api/call`, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json" }, body: JSON.stringify({ path: "/api/v1/orders" }) });
  const body = await res.text();
  assert.equal(res.status, 200, body);
  assert.deepEqual(bearers, [`Bearer ${ACCESS}`], "the token sealed with the old token_key decrypted after the migration");
  for (const v of [...Object.values(old), ACCESS, ...Object.values(apps).map((a) => a.client_secret)]) assert.ok(!(logs.join("") + body).includes(v), "a secret reached the logs or the response");
});

test("each binary refuses to start without its variables and names the missing one", () => {
  const base = { PATH: process.env.PATH ?? "", APPS_DIR: "apps", DYNAMODB_ENDPOINT: DDB, PLATFORM_ADDR: "127.0.0.1:1", GATEWAY_ADDR: "127.0.0.1:1" };
  const p = spawnSync("./target/debug/platform-api", [], { cwd: root, env: { ...base, RUNTIME_TICKET_PUBLIC_KEY: old.RUNTIME_TICKET_PUBLIC_KEY, RUNTIME_INTERNAL_KEY: old.RUNTIME_INTERNAL_KEY }, encoding: "utf8", timeout: 20_000 });
  assert.notEqual(p.status, 0);
  assert.match(p.stderr, /RUNTIME_TOKEN_KEY/);
  assert.ok(!p.stderr.includes(old.RUNTIME_INTERNAL_KEY));
  const g = spawnSync("./target/debug/gateway", [], { cwd: root, env: { ...base, RUNTIME_INTERNAL_KEY: old.RUNTIME_INTERNAL_KEY }, encoding: "utf8", timeout: 20_000 });
  assert.notEqual(g.status, 0);
  assert.match(g.stderr, /RUNTIME_TICKET_SIGNING_SEED/);
  assert.ok(!g.stderr.includes(old.RUNTIME_INTERNAL_KEY));
});
