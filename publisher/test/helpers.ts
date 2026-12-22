import { bearerAuth, type Auth } from '../src/auth.ts';
import { EcosystemClient, type LogEvent } from '../src/client.ts';
import type { PublishDeps, PublishPrivateInput } from '../src/pipeline.ts';
import { MemorySecretSink } from '../src/secrets.ts';
import { MemoryStateStore } from '../src/state.ts';
import { makeStoredZip } from '../src/zip.ts';
import { MockEcosystem } from './mockEcosystem.ts';

export const DEV_ID = '6f1c2b9e-1111-4a5b-9c1d-000000000001';
export const MID = '19g6jle2d5p3';
export const GATEWAY = 'https://gw.example.test';

export const zipV1 = makeStoredZip({ 'index.html': '<!doctype html><title>v1</title>', 'assets/app.js': 'console.log(1)' });
export const zipV2 = makeStoredZip({ 'index.html': '<!doctype html><title>v2</title>', 'assets/app.js': 'console.log(2)' });

export interface Harness {
  mock: MockEcosystem;
  token: string;
  logs: LogEvent[];
  state: MemoryStateStore;
  sink: MemorySecretSink;
  zips: Map<string, Uint8Array>;
  deps(o?: { fetch?: typeof fetch; auth?: Auth; developerId?: string | null }): PublishDeps;
  stop(): Promise<void>;
}

export async function harness(): Promise<Harness> {
  const mock = new MockEcosystem();
  mock.addDeveloper({ id: DEV_ID, email: 'builder@ratio.example', password: 'pw-correct-horse-1', agencyId: 'ag-77' });
  mock.merchants.add(MID);
  mock.merchants.add('otherstore01');
  await mock.start();
  const token = mock.issueToken(DEV_ID, 86_400);
  const logs: LogEvent[] = [];
  const state = new MemoryStateStore();
  const sink = new MemorySecretSink();
  const zips = new Map<string, Uint8Array>([
    ['/builds/v1.zip', zipV1],
    ['/builds/v2.zip', zipV2],
  ]);
  return {
    mock,
    token,
    logs,
    state,
    sink,
    zips,
    deps(o = {}) {
      const client = new EcosystemClient({ baseUrl: mock.baseUrl, auth: o.auth ?? bearerAuth({ token }), fetch: o.fetch, logger: (e) => logs.push(e) });
      return {
        client,
        state,
        secrets: sink,
        gatewayBaseUrl: GATEWAY,
        developerId: o.developerId === null ? undefined : (o.developerId ?? DEV_ID),
        logger: (e) => logs.push(e),
        readZip: async (p) => {
          const z = zips.get(p);
          if (!z) throw new Error('missing');
          return z;
        },
        pollIntervalMs: 0,
        pollAttempts: 3,
        sleep: async () => {},
      };
    },
    stop: () => mock.stop(),
  };
}

export function input(over: Partial<PublishPrivateInput> = {}): PublishPrivateInput {
  return {
    appSlug: 'banner',
    merchantId: MID,
    environment: 'sandbox',
    adminZipPath: '/builds/v1.zip',
    version: '1.0.0',
    scopes: [],
    webhooks: ['orders/create', 'app/uninstalled'],
    redirectUri: 'https://gw.example.test/banner/oauth/callback',
    releaseHash: 'rel-0000000000000001',
    ...over,
  };
}
