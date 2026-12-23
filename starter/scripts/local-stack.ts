import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { createHmac, randomBytes, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { createServer as createHttpServer, type Server } from "node:http";
import { createServer as createNetServer } from "node:net";
import os from "node:os";
import path from "node:path";
import { parseConfig } from "../widget/src/config.ts";
import { stageBackend, starterRoot } from "./stage-backend.ts";

const runtime = realpathSync(path.resolve(process.env.RUNTIME_DIR ?? path.join(starterRoot, "../runtime")));
const bin = (name: string) => path.join(runtime, "target/debug", name);
for (const need of [bin("gateway"), bin("platform-api"), path.join(runtime, "shim/src/runner.ts")]) {
  if (!existsSync(need)) {
    console.error(`missing ${need}. Build the runtime first (cd runtime && cargo build) or set RUNTIME_DIR.`);
    process.exit(1);
  }
}

const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "starter-stack-")));
const logs = path.join(work, "logs");
const envFile = path.join(work, "runtime.env");
const storage = path.join(work, "storage");
mkdirSync(logs, { recursive: true });

const children: ChildProcess[] = [];
let container = "";
let fakeRatio: Server | null = null;
const results: { name: string; ok: boolean; detail?: string }[] = [];

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = createNetServer();
    s.once("error", reject);
    s.listen(0, "127.0.0.1", () => {
      const port = (s.address() as { port: number }).port;
      s.close(() => resolve(port));
    });
  });
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function waitFor<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 20_000): Promise<T> {
  const end = Date.now() + ms;
  let last = await fn();
  while (!ok(last) && Date.now() < end) {
    await sleep(300);
    last = await fn();
  }
  return last;
}

function start(name: string, cmd: string, args: string[], env: Record<string, string>) {
  const out = openSync(path.join(logs, `${name}.log`), "a");
  const child = spawn(cmd, args, { cwd: work, env: { PATH: process.env.PATH ?? "/usr/bin:/bin", ...env }, stdio: ["ignore", out, out] });
  children.push(child);
  return child;
}

async function check(name: string, fn: () => Promise<string | undefined | void>) {
  try {
    const detail = (await fn()) ?? undefined;
    results.push({ name, ok: true, detail });
    console.log(`ok    ${name}${detail ? `  (${detail})` : ""}`);
  } catch (e) {
    results.push({ name, ok: false, detail: (e as Error).message });
    console.log(`FAIL  ${name}: ${(e as Error).message}`);
  }
}

function expect(cond: unknown, message: string): asserts cond {
  if (!cond) throw new Error(message);
}

async function teardown() {
  for (const c of children) if (c.exitCode === null) c.kill("SIGTERM");
  fakeRatio?.close();
  if (container) {
    try {
      execFileSync("docker", ["rm", "-f", container], { stdio: "ignore" });
    } catch {}
  }
}

process.on("SIGINT", async () => {
  await teardown();
  process.exit(130);
});

const mid = `starter${Date.now().toString(36)}`;
let failed = false;

try {
  const [dbPort, platformPort, gatewayPort, runnerPort, ratioPort] = await Promise.all([freePort(), freePort(), freePort(), freePort(), freePort()]);
  const platformUrl = `http://127.0.0.1:${platformPort}`;
  const gw = `http://127.0.0.1:${gatewayPort}`;
  const { slug } = stageBackend(path.join(work, "apps"), path.join(runtime, "shim/src/shim.ts"));
  console.log(`staged ${slug} in ${work}; dynamodb local :${dbPort}, platform :${platformPort}, gateway :${gatewayPort}, runner :${runnerPort}`);

  const stubAccess = "local-access";
  const stubRefresh = "local-refresh";
  fakeRatio = createHttpServer((req, res) => {
    if (req.method === "POST" && req.url === "/api/v1/oauth/token") {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ access_token: stubAccess, refresh_token: stubRefresh, expires_in: 3600, merchant_id: mid }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => fakeRatio?.listen(ratioPort, "127.0.0.1", () => r()));

  container = `starter-stack-${Date.now().toString(36)}`;
  execFileSync(
    "docker",
    ["run", "-d", "--rm", "--name", container, "-p", `127.0.0.1:${dbPort}:8000`, process.env.DYNAMODB_IMAGE ?? "amazon/dynamodb-local:latest", "-jar", "DynamoDBLocal.jar", "-sharedDb", "-inMemory"],
    { stdio: "ignore" },
  );

  const base = { APPS_DIR: path.join(work, "apps"), DYNAMODB_ENDPOINT: `http://127.0.0.1:${dbPort}`, AWS_REGION: "us-east-1" };
  execFileSync(bin("platform-api"), ["dev-secrets", envFile], { cwd: work, env: { ...process.env, ...base }, stdio: "ignore" });
  const secretEnv: Record<string, string> = {};
  for (const line of readFileSync(envFile, "utf8").split("\n")) {
    const m = /^\s*(RUNTIME_[A-Z0-9_]+)\s*=\s*(.*?)\s*$/.exec(line);
    if (m) secretEnv[m[1]] = m[2].replace(/^(['"])(.*)\1$/, "$2");
  }
  const need = (k: string) => {
    expect(secretEnv[k], `platform-api dev-secrets did not write ${k}`);
    return secretEnv[k];
  };
  const internalKey = need("RUNTIME_INTERNAL_KEY");
  const platformEnv = { RUNTIME_TICKET_PUBLIC_KEY: need("RUNTIME_TICKET_PUBLIC_KEY"), RUNTIME_INTERNAL_KEY: internalKey, RUNTIME_TOKEN_KEY: need("RUNTIME_TOKEN_KEY") };
  const gatewayEnv = { RUNTIME_TICKET_SIGNING_SEED: need("RUNTIME_TICKET_SIGNING_SEED"), RUNTIME_SESSION_KEY: need("RUNTIME_SESSION_KEY"), RUNTIME_INTERNAL_KEY: internalKey };

  let provisioned = false;
  for (let i = 0; i < 30 && !provisioned; i++) {
    try {
      execFileSync(bin("platform-api"), ["provision"], {
        cwd: work,
        env: { ...process.env, ...base, ...platformEnv },
        stdio: "ignore",
      });
      provisioned = true;
    } catch {
      await sleep(2000);
    }
  }
  expect(provisioned, "DynamoDB Local did not come up for provisioning within 60 s");
  console.log("dynamodb tables provisioned");

  start("platform", bin("platform-api"), [], {
    ...base,
    ...platformEnv,
    PLATFORM_ADDR: `127.0.0.1:${platformPort}`,
    STORAGE_DIR: storage,
    GATEWAY_INTERNAL_URL: gw,
    RATIO_API_BASE_URL: `http://127.0.0.1:${ratioPort}`,
  });
  start("gateway", bin("gateway"), [], {
    APPS_DIR: base.APPS_DIR,
    ...gatewayEnv,
    GATEWAY_ADDR: `127.0.0.1:${gatewayPort}`,
    PLATFORM_URL: platformUrl,
    RUNNER_URL: `http://127.0.0.1:${runnerPort}`,
    PUBLIC_BASE_URL: gw,
    DLQ_FILE: path.join(work, "dead-letters.jsonl"),
  });
  start("runner", process.execPath, [path.join(runtime, "shim/src/runner.ts")], {
    APPS_DIR: base.APPS_DIR,
    RUNNER_PORT: String(runnerPort),
    PLATFORM_URL: platformUrl,
  });
  for (const url of [`${platformUrl}/healthz`, `${gw}/healthz`]) {
    const up = await waitFor(() => fetch(url).then((r) => r.ok).catch(() => false), Boolean, 15_000);
    expect(up, `${url} did not come up; see ${logs}`);
  }

  const creds = { client_id: `dev-${slug}`, client_secret: randomBytes(30).toString("base64url") };
  const put = await fetch(`${platformUrl}/internal/apps/${slug}/credentials`, {
    method: "PUT",
    headers: { "content-type": "application/json", "x-internal-key": internalKey },
    body: JSON.stringify(creds),
  });
  expect(put.status === 200, `storing the ${slug} credentials returned ${put.status}`);
  console.log(`stored dev credentials for ${slug}`);
  const appStoreSession = () => {
    const now = Math.floor(Date.now() / 1000);
    const h = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" })).toString("base64url");
    const p = Buffer.from(JSON.stringify({ iss: "ratio-app-store", aud: creds.client_id, dest: mid, iat: now, nbf: now, exp: now + 60, jti: randomUUID() })).toString("base64url");
    return `${h}.${p}.${createHmac("sha256", creds.client_secret).update(`${h}.${p}`).digest("base64url")}`;
  };
  const session = appStoreSession();
  const configFile = path.join(storage, slug, mid, "config.json");
  const readConfig = () => {
    try {
      return JSON.parse(readFileSync(configFile, "utf8")) as Record<string, unknown>;
    } catch {
      return null;
    }
  };

  const admin = async (route: string, body: unknown = {}, token: string | null = session) => {
    const res = await fetch(`${gw}/${slug}/api/${route}`, {
      method: "POST",
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: JSON.stringify(body),
    });
    return { status: res.status, body: (await res.json().catch(() => null)) as any };
  };

  const webhook = async (payload: object) => {
    const raw = JSON.stringify(payload);
    const t = Math.floor(Date.now() / 1000);
    const sig = createHmac("sha256", creds.client_secret).update(`${t}.${raw}`).digest("hex");
    const res = await fetch(`${gw}/${slug}/webhook`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-gokwik-signature": `t=${t},v1=${sig}` },
      body: raw,
    });
    return res.status;
  };

  const good = { enabled: true, message: "Local stack sale", backgroundColor: "#ff9900", textColor: "#000000" };

  await check("install through GET /oauth/callback runs onInstall and publishes defaults", async () => {
    const res = await fetch(`${gw}/${slug}/oauth/callback?code=local`);
    expect(res.status === 200, `callback returned ${res.status}`);
    const config = await waitFor(async () => readConfig(), (c) => c !== null);
    expect(config && config.enabled === false, `config.json after install: ${JSON.stringify(config)}`);
    return `config.json written, enabled ${config.enabled}`;
  });

  await check("admin route without a session is 401", async () => {
    const r = await admin("getSettings", {}, null);
    expect(r.status === 401, `got ${r.status}`);
  });

  await check("POST /api/getSettings returns the installed defaults", async () => {
    const r = await admin("getSettings");
    expect(r.status === 200 && r.body.enabled === false && typeof r.body.message === "string", `got ${r.status} ${JSON.stringify(r.body)}`);
  });

  await check("POST /api/saveSettings with bad input is 400 (HttpError)", async () => {
    const r = await admin("saveSettings", { ...good, backgroundColor: "red" });
    expect(r.status === 400, `got ${r.status} ${JSON.stringify(r.body)}`);
    return r.body.message;
  });

  await check("POST /api/saveSettings saves and publishes config.json the widget can read", async () => {
    const r = await admin("saveSettings", good);
    expect(r.status === 200 && r.body.ok === true, `got ${r.status} ${JSON.stringify(r.body)}`);
    const banner = parseConfig(readConfig());
    expect(banner?.message === good.message, `widget parsed ${JSON.stringify(banner)}`);
    const again = await admin("getSettings");
    expect(again.body.message === good.message, "getSettings did not return the saved message");
    return `widget would render "${banner.message}"`;
  });

  await check("signed webhook orders/create is counted once, a repeat delivery is ignored", async () => {
    expect((await webhook({ event_type: "orders/create", merchant_id: mid, id: "1001" })) === 200, "first delivery not accepted");
    const s = await waitFor(() => admin("getStats").then((r) => r.body), (b) => b?.orders === 1);
    expect(s?.orders === 1, `stats after webhook: ${JSON.stringify(s)}`);
    expect((await webhook({ eventType: "orders/create", storeId: mid, data: { id: "1001" } })) === 200, "repeat delivery not accepted");
    await sleep(1500);
    const after = (await admin("getStats")).body;
    expect(after.orders === 1, `repeat was counted: ${JSON.stringify(after)}`);
  });

  await check("POST /api/startExampleJob queues the job and the job runs", async () => {
    const r = await admin("startExampleJob");
    expect(r.status === 200 && r.body.queued === true, `got ${r.status} ${JSON.stringify(r.body)}`);
    const s = await waitFor(() => admin("getStats").then((x) => x.body), (b) => Boolean(b?.lastJobAt));
    expect(s?.lastJobAt, "job did not run");
  });

  await check("cron daily runs for every installed merchant", async () => {
    const res = await fetch(`${gw}/internal/cron`, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-key": internalKey },
      body: JSON.stringify({ app: slug, name: "daily" }),
    });
    const body = (await res.json()) as { queued?: number };
    expect(res.status === 202 && body.queued === 1, `cron returned ${res.status} ${JSON.stringify(body)}`);
    const s = await waitFor(() => admin("getStats").then((x) => x.body), (b) => Boolean(b?.lastCronAt));
    expect(s?.lastCronAt, "cron handler did not run");
  });

  await check("undeclared route is 404", async () => {
    const r = await admin("exampleJob");
    expect(r.status === 404, `got ${r.status}`);
  });

  await check("no dead letters", async () => {
    expect(!existsSync(path.join(work, "dead-letters.jsonl")), "dead-letters.jsonl has entries");
  });
} catch (e) {
  failed = true;
  console.error(`stack error: ${(e as Error).message}`);
} finally {
  await teardown();
}

const bad = results.filter((r) => !r.ok);
failed ||= bad.length > 0;
console.log(`${results.length - bad.length}/${results.length} local stack checks passed`);
if (failed || process.env.KEEP_STACK === "1") console.log(`logs kept in ${logs}`);
else rmSync(work, { recursive: true, force: true });
process.exit(failed ? 1 : 0);
