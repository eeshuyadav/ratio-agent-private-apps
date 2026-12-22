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
      gateway: { type: 'string', default: 'https://gateway.invalid' },
      'release-hash': { type: 'string', default: 'dry-run-release' },
      'allow-prod': { type: 'boolean', default: false },
      'service-account': { type: 'boolean', default: false },
      'no-promote': { type: 'boolean', default: false },
    },
    strict: true,
  });
  if (!values['dry-run']) {
    out('Only --dry-run is supported from the command line. Live publishes run from the builder backend.');
    return 2;
  }
  if (!values.slug || !values.mid) {
    out('usage: npm run publish:dry -- --slug <appSlug> --mid <merchantId> [--env sandbox|prod] [--version x.y.z] [--zip path] [--scopes a,b] [--webhooks t1,t2] [--redirect-uri url] [--gateway url]');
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
    redirectUri: values['redirect-uri']!,
    releaseHash: values['release-hash']!,
    allowProd: values['allow-prod'],
    promote: !values['no-promote'],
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

if (import.meta.url === `file://${process.argv[1]}`) {
  process.exitCode = await main(process.argv.slice(2));
}
