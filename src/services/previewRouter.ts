import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { getProject, updateProject } from '../db.ts';
import { getSecret } from './credentials.ts';
import { ensureRunning } from './runner.ts';

const DROP = new Set(['host', 'connection', 'content-length', 'accept-encoding']);

export async function handlePreview(req: IncomingMessage, res: ServerResponse, projectId: string, rest: string): Promise<void> {
  const project = getProject(projectId);
  if (!project) {
    res.writeHead(404).end('unknown project');
    return;
  }
  let host = project.preview_host;
  if (project.sandbox_state !== 'running' || !host) {
    try {
      const sbx = await ensureRunning(project.id);
      host = sbx.host(3000);
    } catch (e) {
      res.writeHead(503, { 'content-type': 'text/plain' }).end(`sandbox not available: ${(e as Error).message}`);
      return;
    }
  }
  updateProject(project.id, { last_activity_at: Date.now() });
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!DROP.has(k) && typeof v === 'string') headers[k] = v;
  const traffic = getSecret(project.id, 'sandbox_traffic_token');
  if (traffic) headers['e2b-traffic-access-token'] = traffic;
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const upstream = await fetch(`https://${host}${rest || '/'}`, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks),
    redirect: 'manual',
  });
  const out: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) out[k] = v;
  });
  res.writeHead(upstream.status, out);
  if (upstream.body) for await (const c of Readable.fromWeb(upstream.body as never)) res.write(c as Buffer);
  res.end();
}
