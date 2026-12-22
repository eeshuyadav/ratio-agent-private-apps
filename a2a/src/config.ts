import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dashboardKeysFromJwks, type DashboardKey } from './approval.ts';
import type { ClientConfig } from './auth.ts';

const root = new URL('../', import.meta.url).pathname;
const num = (v: string | undefined, d: number): number => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

function jsonEnv(name: string, fileName: string): unknown {
  const inline = process.env[name];
  const file = process.env[fileName];
  if (inline) return JSON.parse(inline);
  if (file) return JSON.parse(readFileSync(file, 'utf8'));
  return undefined;
}

function clients(v: unknown): ClientConfig[] {
  if (v === undefined) return [];
  if (!Array.isArray(v)) throw new Error('A2A_CLIENTS must be a JSON array');
  return v.map((c: Record<string, unknown>) => {
    if (typeof c.clientId !== 'string' || !Array.isArray(c.scopes)) throw new Error('each client needs clientId and scopes');
    if (typeof c.jwksUrl !== 'string' && typeof c.jwks !== 'object') throw new Error(`client ${c.clientId} needs jwksUrl or jwks`);
    return c as unknown as ClientConfig;
  });
}

export interface Config {
  readonly port: number;
  readonly host: string;
  readonly publicUrl: string | undefined;
  readonly dbPath: string;
  readonly metadataKey: string;
  readonly claimPrefix: string;
  readonly clients: ClientConfig[];
  readonly dashboardKeys: DashboardKey[];
  readonly pauseAfterMs: number;
  readonly fakeStepMs: number;
}

export function loadConfig(): Config {
  return {
    port: num(process.env.A2A_PORT, 8787),
    host: process.env.A2A_HOST ?? '127.0.0.1',
    publicUrl: process.env.A2A_PUBLIC_URL?.replace(/\/$/, ''),
    dbPath: process.env.A2A_DB_PATH ?? join(root, 'data', 'a2a.db'),
    metadataKey: process.env.A2A_METADATA_KEY ?? 'builder',
    claimPrefix: process.env.A2A_CLAIM_PREFIX ?? process.env.A2A_METADATA_KEY ?? 'builder',
    clients: clients(jsonEnv('A2A_CLIENTS', 'A2A_CLIENTS_FILE')),
    dashboardKeys: dashboardKeysFromJwks(jsonEnv('A2A_DASHBOARD_JWKS', 'A2A_DASHBOARD_JWKS_FILE') ?? { keys: [] }),
    pauseAfterMs: num(process.env.A2A_PAUSE_AFTER_MS, 30 * 60_000),
    fakeStepMs: num(process.env.A2A_FAKE_STEP_MS, 300),
  };
}
