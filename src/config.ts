import { mkdirSync } from 'node:fs';
import { join } from 'node:path';

const root = new URL('../', import.meta.url).pathname;
const num = (v: string | undefined, d: number) => (v && !Number.isNaN(Number(v)) ? Number(v) : d);

export const cfg = {
  root,
  port: num(process.env.PORT, 4000),
  dataDir: process.env.DATA_DIR ?? join(root, 'data'),
  publicUrl: process.env.CP_PUBLIC_URL?.replace(/\/$/, ''),
  masterKey: process.env.CP_MASTER_KEY,
  adminToken: process.env.CP_ADMIN_TOKEN,
  e2bApiKey: process.env.E2B_API_KEY,
  anthropicKey: process.env.ANTHROPIC_API_KEY,
  claudeOauthToken: process.env.CLAUDE_CODE_OAUTH_TOKEN,
  builderTokenSecret: process.env.BUILDER_TOKEN_SECRET,
  anthropicBase: (process.env.ANTHROPIC_UPSTREAM ?? 'https://api.anthropic.com').replace(/\/$/, ''),
  llmModel: process.env.LLM_MODEL,
  llmSmallModel: process.env.LLM_SMALL_MODEL ?? process.env.LLM_MODEL,
  priceInPerMTok: num(process.env.PRICE_IN_PER_MTOK, 3),
  priceOutPerMTok: num(process.env.PRICE_OUT_PER_MTOK, 15),
  spendCapUsd: num(process.env.SPEND_CAP_USD, 5),
  sessionTokenMinutes: num(process.env.SESSION_TOKEN_MINUTES, 90),
  ratioApiBase: process.env.RATIO_API_BASE_URL ?? 'https://api-gw-v4.dev.gokwik.in/sandbox/aes',
  developerApiBase: (process.env.RATIO_DEVELOPER_BASE_URL ?? 'https://api-gw-v4.dev.gokwik.in/sandbox/aes/api/v1').replace(/\/$/, ''),
  developerToken: process.env.RATIO_DEVELOPER_TOKEN,
  codeStore: (process.env.CODE_STORE ?? 'local') as 'local' | 's3',
  s3Endpoint: process.env.S3_ENDPOINT,
  s3Region: process.env.S3_REGION ?? 'us-east-1',
  s3Bucket: process.env.S3_BUCKET ?? 'ratio-code-bundles',
  s3AccessKey: process.env.S3_ACCESS_KEY,
  s3SecretKey: process.env.S3_SECRET_KEY,
  devDbMode: (process.env.DEV_DB_MODE ?? 'sandbox') as 'sandbox' | 'external',
  devDbAdminUrl: process.env.DEV_DB_ADMIN_URL,
  devDbPublicHost: process.env.DEV_DB_PUBLIC_HOST ?? '127.0.0.1:3307',
  devDbTunnelTarget: process.env.DEV_DB_TUNNEL_TARGET,
  idlePauseMinutes: num(process.env.IDLE_PAUSE_MINUTES, 10),
  pausedDeleteHours: num(process.env.PAUSED_DELETE_HOURS, 48),
  sandboxTimeoutMinutes: num(process.env.SANDBOX_TIMEOUT_MINUTES, 60),
  sandboxTemplate: process.env.SANDBOX_TEMPLATE ?? 'ratio-starter',
  sandboxCpu: num(process.env.SANDBOX_CPU, 2),
  sandboxMemoryMb: num(process.env.SANDBOX_MEMORY_MB, 2048),
  mysqlUrl: 'https://cdn.mysql.com/archives/mysql-9.7/mysql-9.7.0-linux-glibc2.28-x86_64-minimal.tar.xz',
  nodeVersion: 'v24.22.1',
};

export const paths = {
  db: join(cfg.dataDir, 'control-plane.sqlite'),
  bundles: join(cfg.dataDir, 'bundles'),
  starter: join(cfg.dataDir, 'starter.tgz'),
  privateStarter: join(cfg.dataDir, 'private-starter.tgz'),
};

mkdirSync(paths.bundles, { recursive: true });

export function llmConfigured(): boolean {
  return Boolean(cfg.claudeOauthToken || cfg.anthropicKey);
}

export function requireConfig(keys: Array<keyof typeof cfg>): void {
  const missing = keys.filter((k) => !cfg[k]);
  if (missing.length) throw new Error(`missing settings: ${missing.join(', ')}`);
}
