import { spawn } from 'node:child_process';

const base = `http://localhost:${process.env.PORT ?? 4000}`;
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const api = async (path: string, init: RequestInit = {}) => {
  const r = await fetch(`${base}${path}`, {
    headers: { 'content-type': 'application/json', 'x-cp-admin-token': process.env.CP_ADMIN_TOKEN ?? '' },
    ...init,
  });
  return { status: r.status, body: (await r.json()) as Record<string, any> };
};
const log = (step: string, detail: unknown) => console.log(JSON.stringify({ step, at: new Date().toISOString(), detail }));

async function waitFor(id: string, pred: (p: Record<string, any>) => boolean, label: string, maxS = 900) {
  const t = Date.now();
  for (let i = 0; i < maxS / 5; i++) {
    const { body } = await api(`/api/projects/${id}`);
    if (body.project.activity === 'error') throw new Error(`${label}: ${body.project.last_error}`);
    if (pred(body.project)) {
      log(label, { seconds: Math.round((Date.now() - t) / 1000), state: body.project.sandbox_state, bundle: body.project.bundle_version });
      return body;
    }
    await sleep(5000);
  }
  throw new Error(`${label}: timed out`);
}

const server = spawn(process.execPath, ['--env-file-if-exists=.env', 'src/server.ts'], { stdio: ['ignore', 'pipe', 'pipe'], env: process.env });
server.stderr.on('data', (d) => process.stderr.write(d));
try {
  for (let i = 0; i < 30; i++) {
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {}
    await sleep(500);
  }
  const slug = `smoke${Date.now().toString(36).slice(-5)}`;
  const created = await api('/api/projects', { method: 'POST', body: JSON.stringify({ name: 'Smoke Test App', slug, merchantId: 'smoketestmid1' }) });
  if (created.status !== 201) throw new Error(`create: ${JSON.stringify(created.body)}`);
  const id = created.body.id as string;
  log('created', { id, slug, registered: created.body.app_registered, secrets: created.body.secrets });

  await waitFor(id, (p) => p.sandbox_state === 'running' && p.activity === 'idle' && p.bundle_version >= 1, 'first start');
  const ready = await fetch(`${base}/preview/${id}/ready`).then((r) => r.status);
  log('preview /ready through router', ready);

  const turn = await api(`/api/projects/${id}/messages`, { method: 'POST', body: JSON.stringify({ text: 'Say hello.' }) });
  log('message accepted', turn.status);
  await waitFor(id, (p) => p.activity === 'idle' && p.bundle_version >= 2, 'agent turn saved');

  let t = Date.now();
  await api(`/api/projects/${id}/pause`, { method: 'POST' });
  log('paused', { seconds: Math.round((Date.now() - t) / 1000) });
  t = Date.now();
  const resumed = await fetch(`${base}/preview/${id}/ready`).then((r) => r.status);
  log('resumed by preview request', { status: resumed, seconds: Math.round((Date.now() - t) / 1000) });

  t = Date.now();
  await api(`/api/projects/${id}/sandbox`, { method: 'DELETE' });
  log('sandbox deleted', { seconds: Math.round((Date.now() - t) / 1000) });
  t = Date.now();
  const rebuilt = await fetch(`${base}/preview/${id}/ready`).then((r) => r.status);
  log('rebuilt from bundle by preview request', { status: rebuilt, seconds: Math.round((Date.now() - t) / 1000) });

  const final = await api(`/api/projects/${id}`);
  log('final', { bundles: final.body.project.bundles.length, spent: final.body.project.spent_usd, events: final.body.events.slice(0, 12).map((e: any) => `${e.kind} ${e.ms ?? ''}`) });
  await api(`/api/projects/${id}/sandbox`, { method: 'DELETE' });
  log('cleanup', 'sandbox deleted');
} catch (e) {
  console.error('SMOKE FAILED:', (e as Error).message);
  process.exitCode = 1;
} finally {
  server.kill();
}
