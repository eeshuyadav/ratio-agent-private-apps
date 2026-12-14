import { randomBytes, timingSafeEqual } from 'node:crypto';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { attachDbTunnel } from './services/dbTunnel.ts';
import { cfg } from './config.ts';
import { db, getProject, getProjectBySlug, listProjects, listReleases, type Project } from './db.ts';
import { listBundles, readReleaseZip } from './services/codeStore.ts';
import { previewMerchantId } from './services/devDb.ts';
import { secretNames } from './services/credentials.ts';
import { startLifecycle } from './services/lifecycle.ts';
import { handleLlm, spentUsd } from './services/llmProxy.ts';
import { registerApp } from './services/portal.ts';
import { handlePreview } from './services/previewRouter.ts';
import { agentTurn, buildSandboxRelease, callbackUrl, deleteSandbox, pauseProject, startSession } from './services/runner.ts';

const role = (process.env.APP_ROLE ?? 'all') as 'api' | 'worker' | 'all';
const SLUG_RE = /^[a-z][a-z0-9]{1,30}$/;
const MID_RE = /^[A-Za-z0-9]{6,40}$/;
const RESERVED = new Set(['api', 'admin', 'preview', 'llm', 'dbtunnel', 'health', 'cp', 'static', 'assets', 'www', 'app', 'apps']);

function adminOk(req: IncomingMessage): boolean {
  const given = req.headers['x-cp-admin-token'];
  if (!cfg.adminToken || typeof given !== 'string') return false;
  const a = Buffer.from(given);
  const b = Buffer.from(cfg.adminToken);
  return a.length === b.length && timingSafeEqual(a, b);
}

function send(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));
}

async function json(req: IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  if (!chunks.length) return {};
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

async function view(p: Project) {
  return {
    ...p,
    preview_url: cfg.publicUrl ? `${cfg.publicUrl}/preview/${p.id}/` : `http://localhost:${cfg.port}/preview/${p.id}/`,
    admin_url: `${cfg.publicUrl ?? `http://localhost:${cfg.port}`}/${p.slug}/admin/?merchant-id=${previewMerchantId(p)}`,
    callback_url: callbackUrl(p),
    webhook_url: cfg.publicUrl ? `${cfg.publicUrl}/${p.slug}/api/v1/oauth/webhook` : null,
    api_url: `${cfg.publicUrl ?? `http://localhost:${cfg.port}`}/${p.slug}/api`,
    storefront_script_url: `${cfg.publicUrl ?? `http://localhost:${cfg.port}`}/${p.slug}/sdk/<merchantId>.js`,
    spent_usd: Number(spentUsd(p.id).toFixed(4)),
    secrets: secretNames(p.id),
    bundles: await listBundles(p.id).catch(() => []),
    releases: listReleases(p.id),
  };
}

function background(p: Promise<unknown>): void {
  p.catch(() => {});
}

async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
  const url = new URL(req.url ?? '/', 'http://x');
  const parts = url.pathname.split('/').filter(Boolean);

  if (parts[0] === 'llm') return handleLlm(req, res, `/${parts.slice(1).join('/')}${url.search}`);
  if (parts[0] === 'preview' && parts[1]) {
    const rest = `${url.pathname.slice(`/preview/${parts[1]}`.length) || '/'}${url.search}`;
    return handlePreview(req, res, parts[1], rest);
  }
  if (url.pathname === '/health') return send(res, 200, { ok: true, role });

  if (parts[0] && parts[0] !== 'api') {
    const bySlug = getProjectBySlug(parts[0]);
    if (bySlug) return handlePreview(req, res, bySlug.id, `${url.pathname}${url.search}`);
    return send(res, 404, { error: 'not found' });
  }
  if (parts[0] !== 'api') return send(res, 404, { error: 'not found' });
  if (!adminOk(req)) return send(res, 401, { error: 'admin token required' });

  if (parts[1] === 'projects' && parts.length === 2) {
    if (req.method === 'GET') return send(res, 200, await Promise.all(listProjects().map(view)));
    if (req.method === 'POST') {
      const b = await json(req);
      const name = String(b.name ?? '').trim();
      const slug = String(b.slug ?? '').trim();
      const mid = String(b.merchantId ?? '').trim();
      if (!name || !SLUG_RE.test(slug)) return send(res, 400, { error: 'name and slug (lowercase letters and digits) are required' });
      if (!MID_RE.test(mid)) return send(res, 400, { error: 'the sandbox store mid is required (letters and digits)' });
      if (RESERVED.has(slug)) return send(res, 400, { error: `the short id "${slug}" is reserved` });
      if (getProjectBySlug(slug)) return send(res, 409, { error: `the short id "${slug}" is already taken` });
      const id = `p${randomBytes(5).toString('hex')}`;
      const now = Date.now();
      db.prepare(
        'INSERT INTO projects (id, name, slug, merchant_id, status, last_activity_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      ).run(id, name, slug, mid, 'draft', now, now);
      const p = getProject(id) as Project;
      try {
        await registerApp(p, callbackUrl(p));
      } catch (e) {
        return send(res, 502, { error: (e as Error).message, project: await view(getProject(id) as Project) });
      }
      background(startSession(id));
      return send(res, 201, await view(getProject(id) as Project));
    }
  }

  const p = parts[1] === 'projects' && parts[2] ? getProject(parts[2]) : undefined;
  if (!p) return send(res, 404, { error: 'unknown project' });
  const action = parts[3];

  if (!action && req.method === 'GET') {
    const messages = db.prepare('SELECT role, content, created_at FROM messages WHERE project_id = ? ORDER BY id').all(p.id);
    const events = db.prepare('SELECT kind, detail, ms, created_at FROM events WHERE project_id = ? ORDER BY id DESC LIMIT 40').all(p.id);
    return send(res, 200, { project: await view(p), messages, events });
  }
  if (action === 'messages' && req.method === 'POST') {
    const text = String((await json(req)).text ?? '').trim();
    if (!text) return send(res, 400, { error: 'text is required' });
    background(agentTurn(p.id, text));
    return send(res, 202, { accepted: true });
  }
  if (action === 'releases' && req.method === 'POST' && !parts[4]) {
    background(buildSandboxRelease(p.id));
    return send(res, 202, { accepted: true });
  }
  if (action === 'releases' && req.method === 'GET' && parts[4] && parts[5] === 'admin.zip') {
    const zip = await readReleaseZip(p.id, Number(parts[4]));
    if (!zip) return send(res, 404, { error: 'no such release' });
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': `attachment; filename="${p.slug}-admin-sandbox-r${Number(parts[4])}.zip"`,
    });
    return void res.end(zip);
  }
  if (action === 'start' && req.method === 'POST') {
    background(startSession(p.id));
    return send(res, 202, { accepted: true });
  }
  if (action === 'pause' && req.method === 'POST') {
    await pauseProject(p.id);
    return send(res, 200, await view(getProject(p.id) as Project));
  }
  if (action === 'sandbox' && req.method === 'DELETE') {
    await deleteSandbox(p.id);
    return send(res, 200, await view(getProject(p.id) as Project));
  }
  return send(res, 404, { error: 'not found' });
}

const interrupted = db
  .prepare("SELECT id FROM projects WHERE activity NOT IN ('idle', 'error')")
  .all() as { id: string }[];
for (const { id } of interrupted) {
  db.prepare("UPDATE projects SET activity = 'error', last_error = ? WHERE id = ?").run(
    'The last step was interrupted by a control plane restart. Send your message again.',
    id,
  );
  db.prepare('INSERT INTO messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run(
    id,
    'system',
    'The control plane restarted while this was running, so the last reply was lost. Your code is safe; please send your message again.',
    Date.now(),
  );
}

if (role === 'worker' || role === 'all') startLifecycle();

if (role === 'api' || role === 'all') {
  const server = createServer((req, res) => {
    route(req, res).catch((e) => {
      if (!res.headersSent) send(res, 500, { error: (e as Error).message });
      else res.end();
    });
  });
  attachDbTunnel(server);
  server.listen(cfg.port, () => console.log(`control plane (${role}) on http://localhost:${cfg.port}`));
} else {
  console.log('control plane worker running');
}
