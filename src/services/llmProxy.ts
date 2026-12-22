import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { cfg, llmConfigured } from '../config.ts';
import { db } from '../db.ts';
import { authorizeTurnToken, looksLikeTurnToken } from '../../builder-backend/src/llmToken.ts';
import { verifySessionToken } from './credentials.ts';

const HOP = new Set(['host', 'connection', 'content-length', 'x-api-key', 'authorization', 'accept-encoding']);

export function spentUsd(projectId: string): number {
  const r = db.prepare('SELECT COALESCE(SUM(cost_usd), 0) AS s FROM usage WHERE project_id = ?').get(projectId) as { s: number };
  return r.s;
}

function record(projectId: string, model: string | null, input: number, output: number): void {
  const cost = (input * cfg.priceInPerMTok + output * cfg.priceOutPerMTok) / 1_000_000;
  db.prepare(
    'INSERT INTO usage (project_id, model, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(projectId, model, input, output, cost, Date.now());
}

function usageFrom(text: string, streamed: boolean): { model: string | null; input: number; output: number } {
  let model: string | null = null;
  let input = 0;
  let output = 0;
  const take = (o: { model?: string; usage?: Record<string, number> } | undefined) => {
    if (!o) return;
    if (o.model) model = o.model;
    const u = o.usage ?? {};
    input = Math.max(
      input,
      (u.input_tokens ?? 0) + (u.cache_creation_input_tokens ?? 0) + (u.cache_read_input_tokens ?? 0),
    );
    output = Math.max(output, u.output_tokens ?? 0);
  };
  if (!streamed) {
    try {
      take(JSON.parse(text));
    } catch {}
    return { model, input, output };
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const ev = JSON.parse(line.slice(5)) as { type?: string; message?: object; usage?: Record<string, number> };
      if (ev.type === 'message_start') take(ev.message as never);
      if (ev.type === 'message_delta') take({ usage: ev.usage });
    } catch {}
  }
  return { model, input, output };
}

export async function handleLlm(req: IncomingMessage, res: ServerResponse, path: string): Promise<void> {
  const presented =
    (req.headers['x-api-key'] as string | undefined) ??
    (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '') ??
    undefined;
  let projectId: string | null;
  let capUsd = cfg.spendCapUsd;
  if (looksLikeTurnToken(presented)) {
    const grant = authorizeTurnToken(presented as string, cfg.builderTokenSecret, spentUsd);
    if (!grant.ok) {
      res.writeHead(grant.status, { 'content-type': 'application/json' }).end(JSON.stringify({ error: grant.error }));
      return;
    }
    projectId = grant.projectId;
    capUsd = grant.capUsd;
  } else {
    projectId = verifySessionToken(presented);
  }
  if (!projectId) {
    res.writeHead(401, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'invalid session token' }));
    return;
  }
  if (!llmConfigured()) {
    res.writeHead(503, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'LLM proxy has no upstream key' }));
    return;
  }
  if (spentUsd(projectId) >= capUsd) {
    res.writeHead(projectId.startsWith('builder:') ? 403 : 429, { 'content-type': 'application/json' }).end(JSON.stringify({ error: 'project spend cap reached' }));
    return;
  }
  const headers: Record<string, string> = {};
  for (const [k, v] of Object.entries(req.headers)) if (!HOP.has(k) && typeof v === 'string') headers[k] = v;
  if (cfg.claudeOauthToken) {
    headers.authorization = `Bearer ${cfg.claudeOauthToken}`;
    const beta = new Set((headers['anthropic-beta'] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    beta.add('oauth-2025-04-20');
    headers['anthropic-beta'] = [...beta].join(',');
  } else {
    headers['x-api-key'] = cfg.anthropicKey as string;
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const base = cfg.claudeOauthToken ? 'https://api.anthropic.com' : cfg.anthropicBase;
  const upstream = await fetch(`${base}${path}`, {
    method: req.method,
    headers,
    body: ['GET', 'HEAD'].includes(req.method ?? 'GET') ? undefined : Buffer.concat(chunks),
  });
  const outHeaders: Record<string, string> = {};
  upstream.headers.forEach((v, k) => {
    if (!['content-encoding', 'content-length', 'transfer-encoding', 'connection'].includes(k)) outHeaders[k] = v;
  });
  res.writeHead(upstream.status, outHeaders);
  const streamed = (upstream.headers.get('content-type') ?? '').includes('event-stream');
  let seen = '';
  if (upstream.body) {
    for await (const chunk of Readable.fromWeb(upstream.body as never)) {
      const b = chunk as Buffer;
      if (seen.length < 4_000_000) seen += b.toString('utf8');
      res.write(b);
    }
  }
  res.end();
  if (upstream.ok && path.includes('/messages')) {
    const u = usageFrom(seen, streamed);
    if (u.input || u.output) record(projectId, u.model, u.input, u.output);
  }
}
