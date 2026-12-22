import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { dashboardKeysFromJwks, type DashboardKey } from './approval.ts';
import type { ClientConfig, ServiceJwtConfig } from './auth.ts';
import { DEFAULT_LIMITS, type Limits } from './limits.ts';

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

const list = (v: string | undefined): string[] | null => (v === undefined || v.trim() === '' ? null : v.split(/[\s,]+/).filter((x) => x !== ''));

function serviceJwt(): ServiceJwtConfig | null {
  const jwks = jsonEnv('A2A_JWT_JWKS', 'A2A_JWT_JWKS_FILE') as { keys: unknown[] } | undefined;
  const jwksUrl = process.env.A2A_JWT_JWKS_URL;
  if (!jwks && !jwksUrl) return null;
  return {
    issuer: process.env.A2A_JWT_ISSUER ?? 'arya',
    audience: process.env.A2A_JWT_AUDIENCE ?? 'builder',
    ...(jwks ? { jwks } : { jwksUrl: jwksUrl as string }),
    scopes: list(process.env.A2A_JWT_SCOPES) ?? ['app.build', 'app.edit', 'app.read'],
  };
}

function builderBackend(v: string | undefined): 'fake' | 'sdk' {
  if (v === undefined || v === '' || v === 'fake') return 'fake';
  if (v === 'sdk') return 'sdk';
  throw new Error('BUILDER_BACKEND must be fake or sdk');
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
  readonly serviceJwt: ServiceJwtConfig | null;
  readonly clientCredentials: boolean;
  readonly allowedStores: string[] | null;
  readonly limits: Limits;
  readonly backend: 'fake' | 'sdk';
}

export function loadConfig(): Config {
  const modes = list(process.env.A2A_AUTH_MODES);
  const cls = clients(jsonEnv('A2A_CLIENTS', 'A2A_CLIENTS_FILE'));
  const svc = serviceJwt();
  if (modes?.includes('service_jwt') && !svc) throw new Error('A2A_AUTH_MODES has service_jwt but no A2A_JWT_JWKS or A2A_JWT_JWKS_URL');
  return {
    port: num(process.env.A2A_PORT, 8787),
    host: process.env.A2A_HOST ?? '127.0.0.1',
    publicUrl: process.env.A2A_PUBLIC_URL?.replace(/\/$/, ''),
    dbPath: process.env.A2A_DB_PATH ?? join(root, 'data', 'a2a.db'),
    metadataKey: process.env.A2A_METADATA_KEY ?? 'builder',
    claimPrefix: process.env.A2A_CLAIM_PREFIX ?? process.env.A2A_METADATA_KEY ?? 'builder',
    clients: cls,
    dashboardKeys: dashboardKeysFromJwks(jsonEnv('A2A_DASHBOARD_JWKS', 'A2A_DASHBOARD_JWKS_FILE') ?? { keys: [] }),
    pauseAfterMs: num(process.env.A2A_PAUSE_AFTER_MS, 30 * 60_000),
    fakeStepMs: num(process.env.A2A_FAKE_STEP_MS, 300),
    serviceJwt: modes && !modes.includes('service_jwt') ? null : svc,
    clientCredentials: modes ? modes.includes('client_credentials') : cls.length > 0,
    allowedStores: list(process.env.A2A_ALLOWED_STORES),
    limits: {
      writesPerMinute: num(process.env.A2A_RATE_WRITES_PER_MIN, DEFAULT_LIMITS.writesPerMinute),
      readsPerMinute: num(process.env.A2A_RATE_READS_PER_MIN, DEFAULT_LIMITS.readsPerMinute),
      streamsPerApp: num(process.env.A2A_STREAMS_PER_APP, DEFAULT_LIMITS.streamsPerApp),
      maxInFlight: num(process.env.A2A_MAX_IN_FLIGHT, DEFAULT_LIMITS.maxInFlight),
    },
    backend: builderBackend(process.env.BUILDER_BACKEND),
  };
}
