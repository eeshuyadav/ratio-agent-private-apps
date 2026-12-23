import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { dashboardKeysFromJwks } from '../../a2a/src/approval.ts';
import { validateOutput } from '../../a2a/src/contract.ts';
import { createBuilderServer } from '../../a2a/src/server.ts';
import { SqliteRepository } from '../../a2a/src/store.ts';
import { approval, data, keyPair, message, serviceToken } from '../../a2a/test/helpers.ts';
import { type Schema, validate } from '../../contract/src/jsonschema.ts';
import { FsStorage } from '../../builder-memory/src/fsStorage.ts';
import type { FakeTurnContext } from '../src/backend.ts';
import { loadBackendConfig } from '../src/config.ts';
import { sdkBackendFromEnv } from '../src/fromEnv.ts';
import { PlatformCredentials, type RuntimeControl } from '../src/publish/runtime.ts';
import { publisherEnv } from '../src/publish/select.ts';
import type { FakeScript } from '../src/runner/protocol.ts';
import { requireLiveEnv } from '../test/live/setup.ts';

const here = path.dirname(fileURLToPath(import.meta.url));
const STORE = 'store-0001';
const USER = 'user-0001';
const TERMINAL = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

export interface QuestionLike {
  readonly questionId: string;
  readonly options: readonly { readonly id: string; readonly label: string }[];
}

export interface RuntimeCheckTarget {
  readonly gatewayUrl: string;
  readonly platformUrl: string;
  readonly internalKey: string | undefined;
  readonly appsDir: string;
}

export interface E2EOptions {
  readonly live?: boolean;
  readonly request?: string;
  readonly choose?: (q: QuestionLike) => string[];
  readonly mid?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly fakeScript?: (c: FakeTurnContext) => FakeScript;
  readonly control?: RuntimeControl;
  readonly runtimeCheck?: RuntimeCheckTarget | false;
  readonly timeoutMs?: number;
  readonly pollMs?: number;
  readonly log?: (m: string) => void;
}

export interface E2EOutput {
  readonly kind: string;
  readonly data: Record<string, unknown>;
  readonly meta: Record<string, unknown> | null;
}

export interface E2EResult {
  readonly taskId: string;
  readonly appId: string;
  readonly state: string;
  readonly outputs: E2EOutput[];
  readonly steps: string[];
  readonly slug: string | null;
  readonly appDir: string | null;
  readonly bundle: string | null;
  readonly adminZip: string | null;
  readonly pendingSteps: unknown[];
  readonly routes: { route: string; status: number }[];
  readonly unauthenticatedStatus: number | null;
  readonly failures: string[];
}

const firstOption = (q: QuestionLike): string[] => [q.options[0]!.id];

function appSession(creds: { client_id: string; client_secret: string }, mid: string): string {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: 'ratio-app-store', aud: creds.client_id, dest: mid, sub: 'e2e-user', iat: now, nbf: now, exp: now + 60, jti: randomUUID() })).toString('base64url');
  return `${h}.${p}.${createHmac('sha256', creds.client_secret).update(`${h}.${p}`).digest('base64url')}`;
}

export async function checkRuntime(t: RuntimeCheckTarget, slug: string, mid: string): Promise<{ routes: { route: string; status: number }[]; unauthenticated: number; failures: string[] }> {
  const failures: string[] = [];
  if (!t.internalKey) return { routes: [], unauthenticated: 0, failures: ['RUNTIME_INTERNAL_KEY is not set, so the runtime credentials cannot be read'] };
  const stored = await new PlatformCredentials({ platformUrl: t.platformUrl, internalKey: t.internalKey }).creds(slug);
  if (!stored) return { routes: [], unauthenticated: 0, failures: [`no runtime credentials for ${slug}`] };
  const creds = { client_id: stored.clientId, client_secret: stored.clientSecret };
  const inst = await fetch(`${t.platformUrl}/internal/dev/install`, { method: 'POST', headers: { 'content-type': 'application/json', 'x-internal-key': t.internalKey }, body: JSON.stringify({ app: slug, mid }) });
  if (inst.status !== 200) failures.push(`dev install answered ${inst.status}`);
  const manifest = JSON.parse(readFileSync(path.join(t.appsDir, slug, 'manifest.json'), 'utf8')) as { routes?: Record<string, { auth: string }> };
  const reads = Object.entries(manifest.routes ?? {}).filter(([n, r]) => r.auth === 'admin' && /^get/.test(n)).map(([n]) => n);
  if (!reads.length) failures.push('the app has no read-only admin route to call');
  const routes: { route: string; status: number }[] = [];
  for (const route of reads) {
    const res = await fetch(`${t.gatewayUrl}/${slug}/api/${route}`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: `Bearer ${appSession(creds, mid)}` }, body: '{}' });
    routes.push({ route, status: res.status });
    if (res.status !== 200) failures.push(`admin route ${route} answered ${res.status}`);
  }
  const anon = await fetch(`${t.gatewayUrl}/${slug}/api/${reads[0] ?? 'getSettings'}`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  if (anon.status !== 401) failures.push(`an unauthenticated admin call answered ${anon.status}, not 401`);
  return { routes, unauthenticated: anon.status, failures };
}

export async function runE2ELocal(o: E2EOptions = {}): Promise<E2EResult> {
  const log = o.log ?? ((m: string) => console.log(`[e2e] ${m}`));
  const live = o.live === true;
  const run = mkdtempSync(path.join(tmpdir(), 'builder-e2e-'));
  const mid = o.mid ?? `e2e${Date.now().toString(36)}`;
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    BUILDER_BACKEND: 'sdk',
    BUILDER_PUBLISHER: process.env.BUILDER_PUBLISHER ?? 'local',
    ...(live
      ? {}
      : {
          BUILDER_SANDBOX: 'local',
          BUILDER_LOCAL_SANDBOX_DIR: path.join(run, 'sandboxes'),
          BUILDER_TOKEN_SECRET: randomBytes(32).toString('hex'),
          BUILDER_LLM_BASE_URL: 'http://127.0.0.1:9/llm',
          BUILDER_PUBLIC_URL: undefined,
          BUILDER_CALLBACK_PORT: '0',
          BUILDER_DB_PATH: path.join(run, 'builder.db'),
          BUILDER_PUBLISH_DIR: path.join(run, 'publish'),
        }),
    ...o.env,
  };
  const cfg = loadBackendConfig(env);
  if (live) requireLiveEnv(cfg, 'the full local flow with the real SDK in E2B');
  const pub = publisherEnv(env);
  const arya = await keyPair();
  const dash = await keyPair();
  mkdirSync(path.join(run, 'memory'), { recursive: true });
  const running = await sdkBackendFromEnv(cfg, {
    env,
    ...(live && env.BUILDER_MEMORY_STORE === 's3' ? {} : { storage: new FsStorage(path.join(run, 'memory')) }),
    ...(live ? {} : { fakeScript: o.fakeScript ?? (await import('../test/support/promoScript.ts')).promoScript() }),
    ...(o.control ? { control: o.control } : {}),
  });
  const repo = new SqliteRepository(path.join(run, 'a2a.db'));
  const srv = createBuilderServer({
    repo,
    backend: running.backend,
    clients: [],
    dashboardKeys: dashboardKeysFromJwks({ keys: [dash.jwk] }),
    serviceJwt: { issuer: 'arya', audience: 'builder', jwks: { keys: [arya.jwk] }, scopes: ['app.build', 'app.edit', 'app.read'] },
    clientCredentials: false,
    limits: { writesPerMinute: 10_000, readsPerMinute: 100_000 },
  });
  const url = await srv.listen(0, '127.0.0.1');
  log(`a2a on ${url}, backend ${running.backend.name}, publisher ${pub.mode}, callbacks ${running.callbackUrl}, mid ${mid}`);

  let seq = 0;
  const call = async (method: string, params: unknown): Promise<any> => {
    const token = await serviceToken(arya, Date.now(), { mid });
    const res = await fetch(`${url}/a2a`, { method: 'POST', headers: { 'content-type': 'application/json', 'a2a-version': '1.0', authorization: `Bearer ${token}` }, body: JSON.stringify({ jsonrpc: '2.0', id: ++seq, method, params }) });
    const body = (await res.json()) as { result?: unknown; error?: { message: string; data?: unknown } };
    if (body.error) throw new Error(`${method} failed: ${body.error.message} ${JSON.stringify(body.error.data)}`);
    return body.result;
  };
  const send = (part: Record<string, unknown>, taskId?: string) => call('SendMessage', message(part, { mid, ...(taskId ? { taskId } : {}) }));

  const steps: string[] = [];
  const failures: string[] = [];
  let taskId = '';
  let task: any = null;
  const deadline = Date.now() + (o.timeoutMs ?? (live ? 3 * 3_600_000 : 300_000));
  const pollMs = o.pollMs ?? (live ? 2000 : 100);
  try {
    const first = await send(data({ kind: 'new_request', text: o.request ?? 'Show a promo bar on my store with a discount code and a background colour I can change', storeFacts: { currency: 'INR' } }));
    taskId = first.task.id;
    steps.push('new_request');
    for (;;) {
      if (Date.now() > deadline) throw new Error('the flow did not finish in time');
      task = await call('GetTask', { id: taskId });
      if (TERMINAL.has(task.status.state)) break;
      if (task.status.state !== 'TASK_STATE_INPUT_REQUIRED') {
        await new Promise((r) => setTimeout(r, pollMs));
        continue;
      }
      const open = task.metadata.builder.open as { kind: string; id: string } | null;
      if (!open) throw new Error('input-required with nothing open');
      const prefix = open.kind === 'question' ? 'question-' : open.kind === 'plan_card' ? 'plan-' : 'publish-';
      const card = (task.artifacts as any[]).find((a) => a.artifactId === `${prefix}${open.id}`)?.parts[0].data;
      if (open.kind === 'question') {
        const ids = (o.choose ?? firstOption)(card as QuestionLike);
        log(`question ${card.questionId}: answering ${ids.join(',')}`);
        await send(data({ kind: 'answer', questionId: card.questionId, optionIds: ids }), taskId);
        steps.push(`answer:${card.questionId}`);
      } else if (open.kind === 'plan_card') {
        log(`plan ${card.cardId}: approving ${card.planHash.slice(0, 12)}`);
        await send(approval(dash, card.cardId, card.planHash, 'approve', Date.now()), taskId);
        steps.push(`approve_plan:${card.cardId}`);
      } else if (open.kind === 'publish_card') {
        log(`publish ${card.cardId} ${card.version}: approving ${card.versionHash.slice(0, 12)}`);
        await send(approval(dash, card.cardId, card.versionHash, 'approve', Date.now()), taskId);
        steps.push(`approve_publish:${card.cardId}`);
      } else {
        throw new Error(`the task is waiting for ${open.kind}; a budget pause needs a person`);
      }
    }
  } finally {
    if (live) {
      const appId = task?.contextId as string | undefined;
      const rec = appId ? await running.repo.getSandbox(appId) : null;
      if (rec) await running.sandboxes.kill(rec.sandboxId).catch(() => undefined);
    }
    await srv.close();
    await running.close();
    repo.close();
  }

  const schema = JSON.parse(readFileSync(path.join(here, '../../contract/schema/messages.schema.json'), 'utf8')) as Schema;
  const outputs: E2EOutput[] = [];
  for (const a of task.artifacts as any[]) {
    if (a.metadata.kind === 'send-result') continue;
    const d = a.parts[0].data as Record<string, unknown>;
    try {
      validateOutput(d);
    } catch (e) {
      failures.push(`${a.artifactId} does not validate: ${(e as Error).message}`);
    }
    const errs = validate(schema, d, { $ref: '#/$defs/BuilderOutput' } as Schema);
    if (errs.length) failures.push(`${a.artifactId} schema: ${JSON.stringify(errs).slice(0, 300)}`);
    outputs.push({ kind: a.metadata.kind, data: d, meta: (a.metadata.builder as Record<string, unknown>) ?? null });
  }
  if (task.status.state !== 'TASK_STATE_COMPLETED') failures.push(`the task ended ${task.status.state}`);
  const done = outputs.find((x) => x.kind === 'done');
  if (!done) failures.push('no done message');
  const publish = ((done?.meta?.publish ?? null) as { pendingSteps?: unknown[]; details?: Record<string, any> } | null) ?? null;
  const slug = (publish?.details?.slug as string | undefined) ?? null;
  const appDir = slug ? path.join(pub.runtimeDir, 'apps', slug) : null;
  if (!slug) failures.push('the done message carries no publish details');
  if (appDir && !existsSync(path.join(appDir, 'manifest.json'))) failures.push(`${appDir} is missing`);
  const bundle = (publish?.details?.runtime?.bundle as string | undefined) ?? null;
  if (pub.mode !== 'ecosystem' && bundle !== 'passed') failures.push('the bundle check did not pass');
  const adminZip = ((publish?.pendingSteps ?? []).find((s: any) => s.kind === 'upload_admin_zip') as any)?.detail?.path ?? null;

  let routes: { route: string; status: number }[] = [];
  let unauthenticatedStatus: number | null = null;
  if (o.runtimeCheck !== false && slug) {
    const target = o.runtimeCheck ?? { gatewayUrl: `http://127.0.0.1:${pub.gatewayPort}`, platformUrl: pub.platformUrl, internalKey: pub.internalKey, appsDir: path.join(pub.runtimeDir, 'apps') };
    const r = await checkRuntime(target, slug, mid);
    routes = r.routes;
    unauthenticatedStatus = r.unauthenticated;
    failures.push(...r.failures);
  }
  if (!live) rmSync(run, { recursive: true, force: true });
  return { taskId, appId: task.contextId, state: task.status.state, outputs, steps, slug, appDir, bundle, adminZip, pendingSteps: publish?.pendingSteps ?? [], routes, unauthenticatedStatus, failures };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const live = process.env.BUILDER_LIVE === '1';
  const pick = Number(process.env.BUILDER_E2E_PICK ?? 0);
  const r = await runE2ELocal({ live, ...(process.env.BUILDER_E2E_REQUEST ? { request: process.env.BUILDER_E2E_REQUEST } : {}), choose: (q) => [q.options[Math.min(pick, q.options.length - 1)]!.id], ...(process.env.BUILDER_E2E_SKIP_RUNTIME_CHECK === '1' ? { runtimeCheck: false } : {}) });
  console.log(JSON.stringify({ state: r.state, steps: r.steps, kinds: r.outputs.map((x) => x.kind), slug: r.slug, appDir: r.appDir, bundle: r.bundle, adminZip: r.adminZip, pendingSteps: r.pendingSteps, routes: r.routes, unauthenticated: r.unauthenticatedStatus, failures: r.failures }, null, 2));
  process.exit(r.failures.length ? 1 : 0);
}
