import type { BuilderBackend } from './backend.ts';
import { loadConfig } from './config.ts';
import { ScriptedFakeBackend } from './fakeBackend.ts';
import { createBuilderServer } from './server.ts';
import { SqliteRepository } from './store.ts';

const cfg = loadConfig();
const repo = new SqliteRepository(cfg.dbPath);
let backend: BuilderBackend;
let closeBackend: () => Promise<void> = async () => undefined;
if (cfg.backend === 'sdk') {
  const { sdkBackendFromEnv } = await import('../../builder-backend/src/fromEnv.ts');
  const running = await sdkBackendFromEnv();
  backend = running.backend;
  closeBackend = running.close;
  console.log(`builder callbacks on ${running.callbackUrl}`);
} else {
  backend = new ScriptedFakeBackend({ stepMs: cfg.fakeStepMs });
}
const app = createBuilderServer({
  repo,
  backend,
  clients: cfg.clients,
  dashboardKeys: cfg.dashboardKeys,
  metadataKey: cfg.metadataKey,
  claimPrefix: cfg.claimPrefix,
  pauseAfterMs: cfg.pauseAfterMs,
  serviceJwt: cfg.serviceJwt,
  clientCredentials: cfg.clientCredentials,
  allowedStores: cfg.allowedStores,
  limits: cfg.limits,
  ...(cfg.publicUrl ? { publicUrl: cfg.publicUrl } : {}),
});
const url = await app.listen(cfg.port, cfg.host);
console.log(`builder a2a listening on ${url} (backend ${backend.name}, ${cfg.clients.length} client(s), ${cfg.dashboardKeys.length} dashboard key(s))`);
const stop = async (): Promise<void> => {
  await app.close();
  await closeBackend();
  repo.close();
  process.exit(0);
};
process.on('SIGINT', () => void stop());
process.on('SIGTERM', () => void stop());
