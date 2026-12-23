import { readFileSync } from 'node:fs';
import { validateListing } from './listing.ts';
import { readFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { PublishError, type PublishPrivateInput, validateInput } from './pipeline.ts';
import { DEVELOPER_API, planCalls } from './plan.ts';
import { checkAdminZip } from './zip.ts';

const list = (s: string | undefined): string[] => (s ? s.split(',').map((x) => x.trim()).filter(Boolean) : []);

export async function main(argv: readonly string[], out: (s: string) => void = (s) => process.stdout.write(`${s}\n`)): Promise<number> {
  const { values } = parseArgs({
    args: [...argv],
    options: {
      'dry-run': { type: 'boolean', default: false },
      slug: { type: 'string' },
      mid: { type: 'string' },
      env: { type: 'string', default: 'sandbox' },
      version: { type: 'string', default: '1.0.0' },
      zip: { type: 'string', default: 'build/admin.zip' },
      scopes: { type: 'string' },
      webhooks: { type: 'string' },
      'redirect-uri': { type: 'string', default: '' },
      listing: { type: 'string' },
      'store-name': { type: 'string' },
      gateway: { type: 'string', default: 'https://gateway.invalid' },
      'release-hash': { type: 'string', default: 'dry-run-release' },
      'allow-prod': { type: 'boolean', default: false },
      'service-account': { type: 'boolean', default: false },
      'no-promote': { type: 'boolean', default: false },
      live: { type: 'boolean', default: false },
      'category-ids': { type: 'string' },
      'state-dir': { type: 'string' },
    },
    strict: true,
  });
  if (!values['dry-run'] && !values.live) {
    out('Pass --dry-run to print the plan, or --live to publish with the service account in RATIO_BUILDER_DEV_EMAIL and RATIO_BUILDER_DEV_PASSWORD.');
    return 2;
  }
  if (!values.slug || !values.mid) {
    out('usage: npm run publish:dry -- --slug <appSlug> --mid <merchantId> [--env sandbox|prod] [--version x.y.z] [--zip path] [--scopes a,b] [--webhooks t1,t2] [--redirect-uri url] [--gateway url] [--listing listing.json] [--store-name name]');
    return 2;
  }
  const env = values.env === 'prod' ? 'prod' : values.env === 'sandbox' ? 'sandbox' : (values.env as 'sandbox');
  const input: PublishPrivateInput = {
    appSlug: values.slug,
    merchantId: values.mid,
    environment: env,
    adminZipPath: values.zip!,
    version: values.version!,
    scopes: list(values.scopes),
    webhooks: list(values.webhooks),
    redirectUri: values['redirect-uri'] || `${String(values.gateway ?? '').replace(/\/+$/, '')}/${values.slug}/oauth/callback`,
    ...(values.listing ? { listing: validateListing(JSON.parse(readFileSync(values.listing, 'utf8'))) } : {}),
    ...(values['store-name'] ? { storeName: values['store-name'] } : {}),
    releaseHash: values['release-hash']!,
    allowProd: values['allow-prod'],
    promote: !values['no-promote'],
    categoryIds: list(values['category-ids']),
  };
  try {
    validateInput(input, values.gateway!);
  } catch (e) {
    if (e instanceof PublishError) {
      out(`refused (${e.code}): ${e.message}`);
      return 1;
    }
    throw e;
  }
  if (values.live) return live(input, values.gateway!, values['state-dir'], out);
  out(`DRY RUN: nothing is sent. environment=${env} base=${DEVELOPER_API[env]}`);
  try {
    const problems = checkAdminZip(await readFile(input.adminZipPath));
    out(problems.length ? `zip ${input.adminZipPath}: ${problems.join('; ')}` : `zip ${input.adminZipPath}: layout ok`);
  } catch {
    out(`zip ${input.adminZipPath}: not found (not checked)`);
  }
  for (const [i, c] of planCalls(input, values.gateway!, { serviceAccount: values['service-account'] }).entries()) {
    out(`${String(i + 1).padStart(2)}. [${c.step}] ${c.method} ${c.path}${c.when ? `  [when ${c.when}]` : ''}`);
    if (c.body !== undefined) out(`      body ${JSON.stringify(c.body)}`);
  }
  return 0;
}

async function live(input: PublishPrivateInput, gateway: string, stateDir: string | undefined, out: (s: string) => void): Promise<number> {
  const { ServiceAccountAuth, envSecretSource } = await import('./auth.ts');
  const { EcosystemClient } = await import('./client.ts');
  const { FileStateStore } = await import('./state.ts');
  const { MemorySecretSink } = await import('./secrets.ts');
  const { PlatformSecretSink } = await import('./platformSecretSink.ts');
  const { publishPrivate } = await import('./pipeline.ts');
  const base = DEVELOPER_API[input.environment];
  const auth = new ServiceAccountAuth({ baseUrl: base, source: envSecretSource(), useSigninAgency: true });
  const client = new EcosystemClient({ baseUrl: base, auth });
  const platform = process.env.RUNTIME_INTERNAL_KEY ? new PlatformSecretSink() : undefined;
  const secrets = platform ?? new MemorySecretSink();
  out(`LIVE publish to ${input.environment} (${base}) as the service account from RATIO_BUILDER_DEV_EMAIL; credentials go to ${platform ? `the Platform API at ${platform.platformUrl}` : 'memory only (RUNTIME_INTERNAL_KEY is not set)'}`);
  try {
    const r = await publishPrivate(input, { client, state: new FileStateStore(stateDir ?? 'data/publisher-state'), secrets, gatewayBaseUrl: gateway, developerId: await auth.developerId?.() });
    out(JSON.stringify(r, null, 2));
    return 0;
  } catch (e) {
    const err = e as Error & { code?: string; step?: string };
    out(`publish failed${err.code ? ` (${err.code}${err.step ? ` at ${err.step}` : ''})` : ''}: ${err.message}`);
    return 1;
  }
}

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
