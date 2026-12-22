import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { EcosystemClient } from '../../../publisher/src/index.ts';
import { type Publisher, RecordingPublisher } from '../backend.ts';
import type { BuilderRepository } from '../repo.ts';
import type { AssetConfig } from './build.ts';
import { developerAuth, EcosystemBuildPublisher, type EcosystemUpload, ecosystemUpload, FileCredentialSink } from './ecosystem.ts';
import { LocalRuntimePublisher } from './local.ts';
import { DevUpRuntimeControl, type RuntimeControl, RuntimeSecrets } from './runtime.ts';

export const PUBLISHER_MODES = ['recording', 'local', 'ecosystem', 'local+ecosystem'] as const;
export type PublisherMode = (typeof PUBLISHER_MODES)[number];

const repoRoot = resolve(fileURLToPath(new URL('../../../', import.meta.url)));

export interface PublisherEnv {
  readonly mode: PublisherMode;
  readonly runtimeDir: string;
  readonly stageDir: string;
  readonly gatewayPort: string;
  readonly platformPort: string;
  readonly runnerPort: string;
  readonly dynamodbPort: string;
  readonly platformUrl: string;
  readonly publicBaseUrl: string | undefined;
  readonly adminGatewayUrl: string;
  readonly assets: AssetConfig;
  readonly sessionFile: string;
  readonly ecosystemStateDir: string;
}

export function publisherMode(v: string | undefined): PublisherMode {
  const m = (v ?? 'recording').trim();
  if (!(PUBLISHER_MODES as readonly string[]).includes(m)) throw new Error(`BUILDER_PUBLISHER must be one of ${PUBLISHER_MODES.join(', ')}`);
  return m as PublisherMode;
}

export function publisherEnv(env: NodeJS.ProcessEnv = process.env): PublisherEnv {
  const runtimeDir = resolve(env.RUNTIME_DIR ?? join(repoRoot, 'runtime'));
  const gatewayPort = env.GATEWAY_PORT ?? '4000';
  const platformPort = env.PLATFORM_PORT ?? '4100';
  const publicBaseUrl = env.PUBLIC_BASE_URL?.replace(/\/+$/, '') || undefined;
  const adminGatewayUrl = (env.BUILDER_ADMIN_GATEWAY_URL ?? publicBaseUrl ?? `http://127.0.0.1:${gatewayPort}`).replace(/\/+$/, '');
  return {
    mode: publisherMode(env.BUILDER_PUBLISHER),
    runtimeDir,
    stageDir: resolve(env.BUILDER_PUBLISH_DIR ?? join(repoRoot, 'builder-backend/data/publish')),
    gatewayPort,
    platformPort,
    runnerPort: env.RUNNER_PORT ?? '4200',
    dynamodbPort: env.DYNAMODB_PORT ?? '8010',
    platformUrl: (env.BUILDER_PLATFORM_URL ?? `http://127.0.0.1:${platformPort}`).replace(/\/+$/, ''),
    publicBaseUrl,
    adminGatewayUrl,
    assets: {
      gatewayUrl: adminGatewayUrl,
      dashboardOrigins: env.BUILDER_DASHBOARD_ORIGINS ?? '',
      widgetCdnBase: env.WIDGET_CDN_BASE ?? 'http://127.0.0.1:8080/cdn',
      nodeModulesFallback: env.BUILDER_NODE_MODULES ?? join(repoRoot, 'starter/node_modules'),
      trustedScriptsDir: join(repoRoot, 'starter/scripts'),
    },
    sessionFile: resolve(env.BUILDER_DEV_SESSION_FILE ?? join(repoRoot, 'data/dev-portal-session.json')),
    ecosystemStateDir: resolve(env.BUILDER_ECOSYSTEM_STATE_DIR ?? join(repoRoot, 'builder-backend/data/ecosystem')),
  };
}

async function upload(p: PublisherEnv, gatewayBaseUrl: string): Promise<EcosystemUpload> {
  const a = await developerAuth(p.sessionFile);
  const client = new EcosystemClient({ baseUrl: a.baseUrl, auth: a.auth });
  return ecosystemUpload({ environment: 'sandbox', client, stateDir: p.ecosystemStateDir, gatewayBaseUrl });
}

export async function publisherFromEnv(repo: BuilderRepository, env: NodeJS.ProcessEnv = process.env, o: { control?: RuntimeControl } = {}): Promise<Publisher> {
  const p = publisherEnv(env);
  if (p.mode === 'recording') return new RecordingPublisher(repo);
  if ((p.mode === 'ecosystem' || p.mode === 'local+ecosystem') && !p.publicBaseUrl?.startsWith('https://')) throw new Error(`BUILDER_PUBLISHER=${p.mode} needs PUBLIC_BASE_URL, the https URL of the runtime gateway`);
  if (p.mode === 'ecosystem') {
    return new EcosystemBuildPublisher({ stageDir: p.stageDir, assets: p.assets, upload: await upload(p, p.publicBaseUrl as string), sink: new FileCredentialSink(join(p.ecosystemStateDir, 'credentials')) });
  }
  const secrets = new RuntimeSecrets(join(p.runtimeDir, '.local/secrets'));
  const control =
    o.control ??
    new DevUpRuntimeControl({
      runtimeDir: p.runtimeDir,
      platformUrl: p.platformUrl,
      secrets,
      env: { GATEWAY_PORT: p.gatewayPort, PLATFORM_PORT: p.platformPort, RUNNER_PORT: p.runnerPort, DYNAMODB_PORT: p.dynamodbPort, PUBLIC_BASE_URL: p.publicBaseUrl ?? '', RATIO_API_BASE_URL: env.RATIO_API_BASE_URL ?? '' },
    });
  return new LocalRuntimePublisher({
    runtimeDir: p.runtimeDir,
    stageDir: p.stageDir,
    assets: p.assets,
    control,
    secrets,
    ...(p.mode === 'local+ecosystem' ? { ecosystem: await upload(p, p.publicBaseUrl as string) } : {}),
    log: (m) => console.log(`[publish] ${m}`),
  });
}
