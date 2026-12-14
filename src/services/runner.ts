import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { cfg, llmConfigured, paths } from '../config.ts';
import { addEvent, addMessage, db, getProject, type Project, updateProject } from '../db.ts';
import { putBundle, putReleaseZip, readBundle } from './codeStore.ts';
import { getSecret, issueSessionToken, putSecret, revokeSessionTokens } from './credentials.ts';

function rememberTraffic(projectId: string, sbx: SandboxHandle): void {
  if (sbx.trafficToken) putSecret(projectId, 'sandbox_traffic_token', sbx.trafficToken);
}
import { provisionDevDb, resumeDevDb, seedPreviewMerchant } from './devDb.ts';
import type { SandboxAdapter, SandboxHandle } from './sandbox/adapter.ts';
import { e2bAdapter } from './sandbox/e2b.ts';

export const adapter: SandboxAdapter = e2bAdapter;

const HOME = '/home/user';
const APP = `${HOME}/app`;
const PATHX = `export PATH=${HOME}/node/bin:${HOME}/.npm-global/bin:$PATH;`;
const GIT = '-c user.name=ratio-agent -c user.email=agent@ratio.sandbox';

const locks = new Map<string, Promise<unknown>>();
export function withLock<T>(projectId: string, fn: () => Promise<T>): Promise<T> {
  const prev = locks.get(projectId) ?? Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(projectId, next.catch(() => {}));
  return next;
}

async function step<T>(projectId: string, kind: string, fn: () => Promise<T>): Promise<T> {
  const t = Date.now();
  updateProject(projectId, { activity: kind });
  try {
    const out = await fn();
    addEvent(projectId, kind, 'ok', Date.now() - t);
    return out;
  } catch (e) {
    addEvent(projectId, kind, (e as Error).message.slice(0, 500), Date.now() - t);
    throw e;
  }
}

async function must(
  sbx: SandboxHandle,
  cmd: string,
  what: string,
  opts: { timeoutMs?: number; envs?: Record<string, string> } = {},
): Promise<string> {
  const r = await sbx.run(cmd, opts);
  if (r.code) throw new Error(`${what} failed: ${(r.err || r.out).slice(-500)}`);
  return r.out;
}

function dataKey(projectId: string): string {
  let k = getSecret(projectId, 'data_key');
  if (!k) {
    k = randomBytes(32).toString('base64');
    putSecret(projectId, 'data_key', k);
  }
  return k;
}

export function callbackUrl(p: Project): string | null {
  return cfg.publicUrl ? `${cfg.publicUrl}/${p.slug}/api/v1/oauth/callback` : null;
}

function runtimeSecrets(p: Project): Record<string, string> {
  const U = p.slug.toUpperCase();
  const all: Record<string, string | null | undefined> = {
    [`RATIO_${U}_DATABASE_URL`]: getSecret(p.id, 'db_url'),
    [`RATIO_${U}_DATA_ENCRYPTION_KEY`]: dataKey(p.id),
    [`RATIO_${U}_CLIENT_SECRET`]: getSecret(p.id, 'client_secret'),
  };
  return Object.fromEntries(Object.entries(all).filter((e): e is [string, string] => Boolean(e[1])));
}

async function writeEnv(p: Project, sbx: SandboxHandle): Promise<void> {
  const U = p.slug.toUpperCase();
  const env = [
    'NODE_ENV=production',
    'LOG_LEVEL=info',
    'PORT=3000',
    `RATIO_API_BASE_URL=${cfg.ratioApiBase}`,
    `ALLOWED_ORIGINS=${process.env.APP_ALLOWED_ORIGINS ?? 'https://sandbox-mdashboard.dev.gokwik.in,https://devecosystem.dev.gokwik.in'}`,
    'WEBHOOK_SIGNATURE_OPTIONAL=false',
    `RATIO_${U}_CLIENT_ID=${getSecret(p.id, 'client_id') ?? ''}`,
    `RATIO_${U}_CALLBACK_URL=${callbackUrl(p) ?? `http://localhost:3000/${p.slug}/api/v1/oauth/callback`}`,
    `RATIO_${U}_ADMIN_BASE_URL=${process.env.APP_ADMIN_BASE_URL ?? 'https://devecosystem.dev.gokwik.in'}`,
    'SERVE_STATIC=true',
    `SERVE_STATIC_ROOT=${APP}/apps/admin/dist`,
  ].join('\n');
  await sbx.write(`${APP}/.env`, `${env}\n`);
}

function adminBuildCmd(p: Project): string {
  const base = cfg.publicUrl ?? `http://localhost:${cfg.port}`;
  return `${PATHX} cd ${APP}/apps/admin && pnpm routes:gen >/dev/null 2>&1; VITE_API_BASE_URL=${base} VITE_REQUIRE_IFRAME=false VITE_RATIO_DASHBOARD_ORIGIN= pnpm exec vite build --base=/${p.slug}/admin/ 2>&1 | tail -2`;
}

async function backendUp(sbx: SandboxHandle): Promise<boolean> {
  return (await sbx.run(`curl -s -o /dev/null -w '%{http_code}' -m 5 localhost:3000/ready`)).out === '200';
}

async function migrate(p: Project, sbx: SandboxHandle): Promise<string> {
  return must(sbx, `${PATHX} cd ${APP} && pnpm migrate 2>&1 | tail -5`, 'migrate', { envs: runtimeSecrets(p) });
}

async function startBackend(p: Project, sbx: SandboxHandle): Promise<void> {
  await sbx.runBackground(
    `${PATHX} cd ${APP}/apps/backend && DOTENV_CONFIG_PATH=${APP}/.env node dist/apps/backend/src/main.js > ${HOME}/backend.log 2>&1`,
    { envs: runtimeSecrets(p) },
  );
  for (let i = 0; i < 90; i++) {
    if (await backendUp(sbx)) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`backend not ready: ${(await sbx.run(`tail -15 ${HOME}/backend.log`)).out.slice(-600)}`);
}

export async function saveBundle(p: Project, sbx: SandboxHandle, message: string): Promise<number> {
  const head = await must(
    sbx,
    `cd ${APP} && git add -A && (git diff --cached --quiet || git ${GIT} commit -qm ${JSON.stringify(message)}) && git rev-parse HEAD`,
    'commit',
  );
  const current = getProject(p.id);
  if (current?.bundle_version && current.bundle_head === head) {
    addEvent(p.id, 'save-skipped', 'no new commits');
    return current.bundle_version;
  }
  await must(sbx, `cd ${APP} && git bundle create ${HOME}/repo.bundle --all 2>/dev/null`, 'bundle');
  const version = await putBundle(p.id, await sbx.read(`${HOME}/repo.bundle`));
  updateProject(p.id, { bundle_version: version, bundle_head: head });
  return version;
}

async function bootstrap(p: Project, sbx: SandboxHandle): Promise<void> {
  const hasNode = (await sbx.run(`${PATHX} node -v`)).out.startsWith('v24');
  if (!hasNode) await step(p.id, 'install-node', () =>
    must(
      sbx,
      `cd ${HOME} && curl -fsSL https://nodejs.org/dist/${cfg.nodeVersion}/node-${cfg.nodeVersion}-linux-x64.tar.xz -o node.txz && mkdir -p node && tar -xJf node.txz -C node --strip-components=1 && rm node.txz && ${PATHX} corepack enable --install-directory ${HOME}/node/bin && pnpm -v`,
      'node install',
    ),
  );
  await step(p.id, 'dev-db', async () => putSecret(p.id, 'db_url', await provisionDevDb(p, sbx)));
  const bundle = await readBundle(p.id);
  if (bundle) {
    await step(p.id, 'restore-code', async () => {
      await sbx.write(`${HOME}/repo.bundle`, bundle);
      await must(sbx, `cd ${HOME} && rm -rf app && git clone -q repo.bundle app`, 'clone bundle');
    });
  } else {
    if (!existsSync(paths.starter)) throw new Error('starter archive missing: run npm run starter:pack');
    await step(p.id, 'create-from-starter', async () => {
      const preloaded = (await sbx.run(`test -f ${APP}/package.json && test -d ${APP}/node_modules && echo yes`)).out === 'yes';
      if (!preloaded) {
        await sbx.write(`${HOME}/starter.tgz`, readFileSync(paths.starter));
        await must(sbx, `mkdir -p ${APP} && tar -xzf ${HOME}/starter.tgz -C ${APP}`, 'unpack starter');
        await must(sbx, `${PATHX} cd ${APP} && pnpm install --prefer-offline 2>&1 | tail -2`, 'starter install');
      }
      await must(sbx, `cd ${APP} && git init -q -b main && git add -A && git ${GIT} commit -qm "starter"`, 'git init');
      await must(sbx, `${PATHX} cd ${APP} && node tools/init-app.mjs ${p.slug}`, 'app:init');
    });
  }
  await step(p.id, 'install-deps', () => must(sbx, `${PATHX} cd ${APP} && pnpm install --no-frozen-lockfile --prefer-offline 2>&1 | tail -3`, 'pnpm install'));
  if (!bundle) await step(p.id, 'save-bundle', () => saveBundle(p, sbx, `init app ${p.slug}`));
  await writeEnv(p, sbx);
  await step(p.id, 'migrate', () => migrate(p, sbx));
  await step(p.id, 'seed-preview-merchant', () => seedPreviewMerchant(p, sbx));
  await step(p.id, 'build', () =>
    must(sbx, `${PATHX} cd ${APP} && pnpm build:shared >/dev/null && pnpm build:sdk >/dev/null && pnpm build:backend 2>&1 | tail -3`, 'build'),
  );
  await step(p.id, 'build-admin', () => must(sbx, adminBuildCmd(p), 'admin build'));
  await step(p.id, 'start-backend', () => startBackend(p, sbx));
}

export async function ensureRunning(projectId: string): Promise<SandboxHandle> {
  const p = getProject(projectId);
  if (!p) throw new Error('unknown project');
  if (p.sandbox_id) {
    const state = await adapter.state(p.sandbox_id);
    if (state !== 'gone') {
      const sbx = await step(p.id, state === 'paused' ? 'resume' : 'connect', () => adapter.connect(p.sandbox_id as string));
      if (!(await backendUp(sbx))) {
        await step(p.id, 'restart-services', async () => {
          await resumeDevDb(p.id, sbx);
          const hasAdmin = (await sbx.run(`test -f ${APP}/apps/admin/dist/index.html && echo yes`)).out === 'yes';
          if (!hasAdmin) await must(sbx, adminBuildCmd(p), 'admin build');
          await startBackend(p, sbx);
        });
      }
      rememberTraffic(p.id, sbx);
      updateProject(p.id, { sandbox_state: 'running', preview_host: sbx.host(3000), paused_at: null, last_activity_at: Date.now(), activity: 'idle' });
      return sbx;
    }
    addEvent(p.id, 'sandbox-gone', p.sandbox_id);
  }
  const sbx = await step(p.id, 'create-sandbox', () => adapter.create({ project: p.id, slug: p.slug }));
  rememberTraffic(p.id, sbx);
  updateProject(p.id, { sandbox_id: sbx.id, sandbox_state: 'running', last_activity_at: Date.now() });
  await bootstrap(p, sbx);
  updateProject(p.id, { preview_host: sbx.host(3000), activity: 'idle', last_error: null });
  return sbx;
}

export function startSession(projectId: string): Promise<void> {
  return withLock(projectId, async () => {
    try {
      await ensureRunning(projectId);
    } catch (e) {
      updateProject(projectId, { activity: 'error', last_error: (e as Error).message.slice(0, 1000) });
      throw e;
    }
  });
}

const AGENT_TOOLS =
  'Read,Edit,Write,Glob,Grep,TodoWrite,Bash(pnpm:*),Bash(node:*),Bash(git status:*),Bash(git diff:*),Bash(git log:*),Bash(ls:*),Bash(cat:*),Bash(mkdir:*),Bash(curl:*)';

function turnPrompt(p: Project, text: string): string {
  return [
    `You are building the Ratio app "${p.name}" (slug ${p.slug}) for a merchant, in this repository.`,
    'Read AGENTS.md and ARCHITECTURE.md first. Keep to their rules.',
    'Keep your plan and progress in docs/agent/STATE.json: steps done, open questions, next step. Read it first and update it before you finish.',
    'Do not commit; the platform saves your work after the turn. Do not print secrets from .env.',
    'If you need a decision from the merchant, ask one clear question and stop.',
    'Finish with a short plain-language reply for the merchant: what changed, and what you need next.',
    '',
    'Merchant message:',
    text,
  ].join('\n');
}

export function agentTurn(projectId: string, text: string): Promise<void> {
  return withLock(projectId, async () => {
    const p = getProject(projectId);
    if (!p) throw new Error('unknown project');
    addMessage(p.id, 'merchant', text);
    try {
      const sbx = await ensureRunning(p.id);
      let reply: string;
      if (!llmConfigured() || !cfg.publicUrl) {
        reply = 'The sandbox is ready, but the agent is not switched on: the control plane needs CLAUDE_CODE_OAUTH_TOKEN or ANTHROPIC_API_KEY, and CP_PUBLIC_URL.';
      } else {
        await step(p.id, 'install-agent', async () => {
          const has = await sbx.run(`${PATHX} command -v claude`);
          if (has.code) await must(sbx, `${PATHX} npm config set prefix ${HOME}/.npm-global && npm i -g @anthropic-ai/claude-code >/dev/null 2>&1 && claude --version`, 'agent install');
        });
        const token = issueSessionToken(p.id);
        await sbx.write(`${HOME}/turn-prompt.txt`, turnPrompt(p, text));
        const r = await step(p.id, 'agent-turn', () =>
          sbx.run(
            `${PATHX} cd ${APP} && claude -p "$(cat ${HOME}/turn-prompt.txt)" --output-format json --permission-mode acceptEdits --allowedTools "${AGENT_TOOLS}"`,
            {
              timeoutMs: 45 * 60_000,
              envs: {
                ANTHROPIC_BASE_URL: `${cfg.publicUrl}/llm`,
                ANTHROPIC_API_KEY: token,
                ...(cfg.llmModel && !cfg.claudeOauthToken ? { ANTHROPIC_MODEL: cfg.llmModel } : {}),
                ...(cfg.llmSmallModel && !cfg.claudeOauthToken ? { ANTHROPIC_SMALL_FAST_MODEL: cfg.llmSmallModel } : {}),
              },
            },
          ),
        );
        revokeSessionTokens(p.id);
        try {
          reply = (JSON.parse(r.out) as { result?: string }).result ?? r.out.slice(-2000);
        } catch {
          reply = `The agent run ended without a reply (exit ${r.code}). ${(r.err || r.out).slice(-500)}`;
        }
      }
      addMessage(p.id, 'agent', reply);
      const changed = await sbx.run(`cd ${APP} && git status --porcelain -- apps packages | head -1`);
      if (llmConfigured() && cfg.publicUrl && changed.out) {
        await step(p.id, 'rebuild-and-restart', async () => {
          await must(sbx, `${PATHX} cd ${APP} && pnpm install --prefer-offline >/dev/null 2>&1; pnpm build:shared >/dev/null && pnpm build:sdk >/dev/null && pnpm build:backend 2>&1 | tail -3`, 'rebuild');
          await must(sbx, adminBuildCmd(p), 'admin build');
          await migrate(p, sbx).catch((e) => addEvent(p.id, 'migrate-failed', (e as Error).message.slice(0, 300)));
          await sbx.run(`pkill -f "dist/apps/backend/src/main.js" || true`);
          await new Promise((res) => setTimeout(res, 1000));
          await startBackend(p, sbx);
        }).catch((e) => addMessage(p.id, 'system', `The app did not rebuild after this change: ${(e as Error).message.slice(0, 600)}`));
      } else if (changed.out === '') {
        addEvent(p.id, 'rebuild-skipped', 'no app code changed');
      }
      const version = await step(p.id, 'save-bundle', () => saveBundle(p, sbx, `turn: ${text.slice(0, 60)}`));
      updateProject(p.id, { activity: 'idle', last_activity_at: Date.now(), bundle_version: version, last_error: null });
    } catch (e) {
      const msg = (e as Error).message.slice(0, 1000);
      addMessage(p.id, 'system', `Something went wrong: ${msg}`);
      updateProject(p.id, { activity: 'error', last_error: msg });
    }
  });
}

export function pauseProject(projectId: string): Promise<void> {
  return withLock(projectId, async () => {
    const p = getProject(projectId);
    if (!p?.sandbox_id || p.sandbox_state !== 'running') return;
    const sbx = await adapter.connect(p.sandbox_id);
    await step(p.id, 'save-bundle', () => saveBundle(p, sbx, 'save before pause'));
    await step(p.id, 'pause', () => adapter.pause(p.sandbox_id as string));
    updateProject(p.id, { sandbox_state: 'paused', paused_at: Date.now(), activity: 'idle' });
  });
}

export function deleteSandbox(projectId: string): Promise<void> {
  return withLock(projectId, async () => {
    const p = getProject(projectId);
    if (!p?.sandbox_id) return;
    if (p.sandbox_state === 'running') {
      const sbx = await adapter.connect(p.sandbox_id);
      await step(p.id, 'save-bundle', () => saveBundle(p, sbx, 'save before delete')).catch(() => {});
    }
    await step(p.id, 'delete-sandbox', () => adapter.kill(p.sandbox_id as string)).catch(() => {});
    updateProject(p.id, { sandbox_id: null, sandbox_state: 'none', preview_host: null, paused_at: null, activity: 'idle' });
  });
}

export function buildSandboxRelease(projectId: string): Promise<number> {
  return withLock(projectId, async () => {
    const p = getProject(projectId);
    if (!p) throw new Error('unknown project');
    if (!cfg.publicUrl) throw new Error('CP_PUBLIC_URL is required: the admin calls the backend through it');
    try {
      const sbx = await ensureRunning(p.id);
      const version = await step(p.id, 'save-bundle', () => saveBundle(p, sbx, 'release for the sandbox store'));
      const out = `${HOME}/admin-portal.zip`;
      await step(p.id, 'build-admin-zip', () =>
        must(
          sbx,
          `${PATHX} cd ${APP}/apps/admin && rm -rf ${HOME}/admin-portal ${out} && VITE_API_BASE_URL=${cfg.publicUrl} VITE_REQUIRE_IFRAME=true VITE_RATIO_DASHBOARD_ORIGIN= pnpm exec vite build --outDir ${HOME}/admin-portal --emptyOutDir 2>&1 | tail -2 && cd ${HOME}/admin-portal && test -f index.html && python3 -m zipfile -c ${out} .`,
          'admin zip build',
        ),
      );
      const zip = await sbx.read(out);
      const n = ((db.prepare('SELECT MAX(n) AS n FROM releases WHERE project_id = ?').get(p.id) as { n: number | null }).n ?? 0) + 1;
      await putReleaseZip(p.id, n, zip);
      db.prepare(
        'INSERT INTO releases (project_id, n, target, bundle_version, zip_bytes, status, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(p.id, n, 'sandbox', version, zip.byteLength, 'awaiting-upload', Date.now());
      addEvent(p.id, 'release-built', { n, target: 'sandbox', bytes: zip.byteLength });
      addMessage(
        p.id,
        'system',
        `Release ${n} is built for your sandbox store (${p.merchant_id}). Next: upload the admin zip as a new version on the sandbox developer portal, approve it, then update the app on the store.`,
      );
      updateProject(p.id, { activity: 'idle', last_error: null });
      return n;
    } catch (e) {
      updateProject(projectId, { activity: 'error', last_error: (e as Error).message.slice(0, 1000) });
      throw e;
    }
  });
}
