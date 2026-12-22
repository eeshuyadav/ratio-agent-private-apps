import type { BackendConfig } from '../../src/config.ts';

export function requireLiveEnv(cfg: BackendConfig, what: string): void {
  if (process.env.BUILDER_LIVE !== '1') {
    console.log(`skipped: set BUILDER_LIVE=1 to run ${what} (costs money)`);
    process.exit(0);
  }
  const need = { E2B_API_KEY: cfg.e2bApiKey, BUILDER_TOKEN_SECRET: cfg.tokenSecret, BUILDER_PUBLIC_URL: cfg.publicUrl, BUILDER_LLM_BASE_URL: cfg.llmBaseUrl };
  const missing = Object.entries(need).filter(([, v]) => !v).map(([k]) => k);
  if (missing.length) throw new Error(`missing: ${missing.join(', ')}`);
  if (!cfg.publicUrl?.startsWith('https://')) throw new Error('BUILDER_PUBLIC_URL must be an https tunnel to BUILDER_CALLBACK_PORT');
}
