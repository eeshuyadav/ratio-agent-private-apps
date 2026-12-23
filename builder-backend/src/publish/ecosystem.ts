import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { type Auth, DEVELOPER_API, EcosystemClient, EcosystemPublisher, type Environment, FileStateStore, type PublishResult, type SecretSink, ServiceAccountAuth, envSecretSource, fallbackListing, type Listing, validateListing } from '../../../publisher/src/index.ts';
import type { Publisher, PublishOutcome, PublishRequest } from '../backend.ts';
import { type AssetConfig, buildFrozen } from './build.ts';
import { SLUG_RE } from './runtime.ts';

export interface UploadTarget {
  readonly slug: string;
  readonly mid: string;
  readonly adminZipPath: string;
  readonly webhooks: readonly string[];
  readonly scopes: readonly string[];
  readonly appName?: string;
  readonly changelog?: string;
  readonly listing?: Listing;
}

export async function readListing(dir: string, manifest: { slug: string; name?: string }, summary?: string): Promise<Listing> {
  try {
    return validateListing(JSON.parse(await readFile(join(dir, 'listing.json'), 'utf8')));
  } catch {
    return fallbackListing({ slug: manifest.slug, ...(manifest.name ? { name: manifest.name } : {}), ...(summary ? { summary } : {}) });
  }
}

export type EcosystemUpload = (r: PublishRequest, t: UploadTarget, sink: SecretSink) => Promise<PublishResult>;

export interface EcosystemUploadOptions {
  readonly environment: Environment;
  readonly client: EcosystemClient;
  readonly stateDir: string;
  readonly gatewayBaseUrl: string;
  readonly developerId?: string;
  readonly pollIntervalMs?: number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export function ecosystemUpload(o: EcosystemUploadOptions): EcosystemUpload {
  const state = new FileStateStore(o.stateDir);
  const base = o.gatewayBaseUrl.replace(/\/+$/, '');
  return async (r, t, sink) => {
    let result: PublishResult | null = null;
    const pub = new EcosystemPublisher({
      environment: o.environment,
      deps: { client: o.client, state, secrets: sink, gatewayBaseUrl: base, ...(o.developerId ? { developerId: o.developerId } : {}), ...(o.pollIntervalMs !== undefined ? { pollIntervalMs: o.pollIntervalMs } : {}), ...(o.sleep ? { sleep: o.sleep } : {}) },
      resolve: async () => ({ appSlug: t.slug, merchantId: t.mid, adminZipPath: t.adminZipPath, scopes: t.scopes, webhooks: t.webhooks, redirectUri: `${base}/${t.slug}/oauth/callback`, ...(t.appName ? { appName: t.appName } : {}), ...(t.changelog ? { changelog: t.changelog } : {}), ...(t.listing ? { listing: t.listing } : {}) }),
      onPublished: async (_r, res) => {
        result = res;
      },
    });
    await pub.publish({ appId: r.appId, taskId: r.taskId, version: r.version, versionHash: r.versionHash, frozen: { appId: r.appId, version: r.version, versionHash: r.versionHash, bundleSha256: r.frozen.bundleSha256, path: r.frozen.path } });
    if (!result) throw new Error('the ecosystem publish returned no result');
    return result;
  };
}

export interface DeveloperAuthChoice {
  readonly auth: Auth;
  readonly baseUrl: string;
  readonly source: 'service-account';
}

export function developerAuth(env: NodeJS.ProcessEnv = process.env, baseUrl: string = DEVELOPER_API.sandbox): DeveloperAuthChoice {
  return { auth: new ServiceAccountAuth({ baseUrl, source: envSecretSource(env), useSigninAgency: true }), baseUrl, source: 'service-account' };
}

export class FileCredentialSink implements SecretSink {
  private readonly dir: string;
  constructor(dir: string) {
    this.dir = dir;
  }
  async putAppCredentials(ref: { environment: string; appSlug: string; merchantId: string; appId: string }, creds: { clientId: string; clientSecret: string }): Promise<void> {
    await mkdir(this.dir, { recursive: true, mode: 0o700 });
    await writeFile(join(this.dir, `${ref.environment}-${ref.appSlug}-${ref.merchantId}.json`), JSON.stringify({ appId: ref.appId, client_id: creds.clientId, client_secret: creds.clientSecret }), { mode: 0o600 });
  }
}

export function webhookTopics(manifest: { webhooks?: Record<string, string> }): string[] {
  return Object.keys(manifest.webhooks ?? {});
}

export interface EcosystemBuildPublisherOptions {
  readonly stageDir: string;
  readonly assets: AssetConfig;
  readonly upload: EcosystemUpload;
  readonly sink: SecretSink;
}

export class EcosystemBuildPublisher implements Publisher {
  private readonly o: EcosystemBuildPublisherOptions;
  constructor(o: EcosystemBuildPublisherOptions) {
    this.o = o;
  }

  async publish(r: PublishRequest): Promise<PublishOutcome> {
    if (!r.merchant.mid) throw new Error('publishing to the developer ecosystem needs the merchant id');
    const built = await buildFrozen(r.sandbox, r.frozen.path, r.version, join(this.o.stageDir, r.appId, r.version), this.o.assets);
    const slug = built.manifest.slug;
    if (!SLUG_RE.test(slug)) throw new Error('manifest slug is malformed');
    const res = await this.o.upload(r, { slug, mid: r.merchant.mid, adminZipPath: built.adminZip, webhooks: webhookTopics(built.manifest), scopes: r.plan?.scopes ?? [], listing: await readListing(built.dir, built.manifest, r.plan?.title), ...(r.plan ? { changelog: r.plan.title } : {}) }, this.o.sink);
    return {
      kind: r.publishedVersion === null ? 'install_ready' : 'done',
      version: r.version,
      ...(res.needsMerchantUpdate ? { summary: `Version ${r.version} is published. Update the app under Merchant Apps to switch your store to it.` } : {}),
      pendingSteps: res.needsMerchantUpdate ? [{ kind: 'merchant_update', detail: { version: r.version } }] : [],
      details: { slug, ecosystem: { appId: res.appId, versionId: res.versionId, installed: res.installed, needsMerchantUpdate: res.needsMerchantUpdate } },
    };
  }
}
