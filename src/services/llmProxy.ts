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

export type Usage = { model: string | null; input: number; cacheWrite: number; cacheRead: number; output: number };

export interface Prices {
  readonly in: number;
  readonly out: number;
}

export const DEFAULT_PRICES: Readonly<Record<string, Prices>> = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};

const FAMILY: readonly [RegExp, string][] = [
  [/opus/i, 'claude-opus-5-5'],
  [/sonnet/i, 'claude-sonnet-5-5'],
  [/haiku/i, 'claude-haiku-5-5'],
];

function configuredPrice(v: string | undefined): number {
  const n = Number(v);
  return v !== undefined && v.trim() !== '' && Number.isFinite(n) && n > 0 ? n : 0;
}

export function defaultPrices(model: string | null): Prices {
  const m = model ?? '';
  const exact = DEFAULT_PRICES[m];
  if (exact) return exact;
  const fam = FAMILY.find(([re]) => re.test(m));
  return DEFAULT_PRICES[fam ? fam[1] : 'claude-opus-5-5'] as Prices;
}

const warned = new Set<string>();

export function pricesFor(model: string | null, env: NodeJS.ProcessEnv = process.env, warn: (msg: string) => void = console.warn): Prices {
  const pin = configuredPrice(env.PRICE_IN_PER_MTOK);
  const pout = configuredPrice(env.PRICE_OUT_PER_MTOK);
  if (pin && pout) return { in: pin, out: pout };
  const d = defaultPrices(model);
  const key = model ?? 'unknown';
  if (!warned.has(key)) {
    warned.add(key);
    warn(`llm proxy: PRICE_IN_PER_MTOK or PRICE_OUT_PER_MTOK is unset or 0, pricing ${key} at built-in defaults ($${pin || d.in} in, $${pout || d.out} out per MTok) so the spend cap still applies`);
  }
  return { in: pin || d.in, out: pout || d.out };
}

export function costUsd(u: Usage, prices: Prices = pricesFor(u.model)): number {
  return ((u.input + u.cacheWrite * 1.25 + u.cacheRead * 0.1) * prices.in + u.output * prices.out) / 1_000_000;
}

function record(projectId: string, u: Usage): void {
  db.prepare(
    'INSERT INTO usage (project_id, model, input_tokens, output_tokens, cost_usd, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(projectId, u.model, u.input + u.cacheWrite + u.cacheRead, u.output, costUsd(u), Date.now());
}

export function usageFrom(text: string, streamed: boolean): Usage {
  const u: Usage = { model: null, input: 0, cacheWrite: 0, cacheRead: 0, output: 0 };
  const take = (o: { model?: string; usage?: Record<string, number> } | undefined) => {
    if (!o) return;
    if (o.model) u.model = o.model;
    const g = o.usage ?? {};
    u.input = Math.max(u.input, g.input_tokens ?? 0);
    u.cacheWrite = Math.max(u.cacheWrite, g.cache_creation_input_tokens ?? 0);
    u.cacheRead = Math.max(u.cacheRead, g.cache_read_input_tokens ?? 0);
    u.output = Math.max(u.output, g.output_tokens ?? 0);
  };
  if (!streamed) {
    try {
      take(JSON.parse(text));
    } catch {}
    return u;
  }
  for (const line of text.split('\n')) {
    if (!line.startsWith('data:')) continue;
    try {
      const ev = JSON.parse(line.slice(5)) as { type?: string; message?: object; usage?: Record<string, number> };
      if (ev.type === 'message_start') take(ev.message as never);
      if (ev.type === 'message_delta') take({ usage: ev.usage });
    } catch {}
  }
  return u;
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
  const useOauth = !cfg.anthropicKey && Boolean(cfg.claudeOauthToken);
  if (useOauth) {
    headers.authorization = `Bearer ${cfg.claudeOauthToken}`;
    const beta = new Set((headers['anthropic-beta'] ?? '').split(',').map((s) => s.trim()).filter(Boolean));
    beta.add('oauth-2025-04-20');
    headers['anthropic-beta'] = [...beta].join(',');
  } else {
    headers['x-api-key'] = cfg.anthropicKey as string;
  }
  const chunks: Buffer[] = [];
  for await (const c of req) chunks.push(c as Buffer);
  const base = useOauth ? 'https://api.anthropic.com' : cfg.anthropicBase;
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
    if (u.input || u.cacheWrite || u.cacheRead || u.output) record(projectId, u);
  }
}
