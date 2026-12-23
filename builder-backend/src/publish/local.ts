import { join } from 'node:path';
import type { SecretSink } from '../../../publisher/src/index.ts';
import { RuntimeSecretSink } from '../../../publisher/src/runtimeSecretSink.ts';
import type { Publisher, PublishOutcome, PublishRequest, PendingStep } from '../backend.ts';
import { type AssetConfig, buildFrozen } from './build.ts';
import { type EcosystemUpload, readListing, webhookTopics } from './ecosystem.ts';
import { bundleCheck, type RuntimeControl, RuntimeSecrets, SLUG_RE, stageApp } from './runtime.ts';

export interface LocalRuntimePublisherOptions {
  readonly runtimeDir: string;
  readonly stageDir: string;
  readonly assets: AssetConfig;
  readonly control: RuntimeControl;
  readonly secrets?: RuntimeSecrets;
  readonly ecosystem?: EcosystemUpload;
  readonly sink?: SecretSink;
  readonly log?: (msg: string) => void;
}

export interface LocalPublishRecord {
  readonly slug: string;
  readonly version: string;
  readonly appDir: string;
  readonly adminZip: string;
  readonly widget: string | null;
  readonly bundle: string;
  readonly reloads: number;
  readonly webhooks: 'synced' | 'not_installed' | 'no_merchant';
}

export class LocalRuntimePublisher implements Publisher {
  private readonly o: LocalRuntimePublisherOptions;
  readonly secrets: RuntimeSecrets;
  readonly records: LocalPublishRecord[] = [];

  constructor(o: LocalRuntimePublisherOptions) {
    this.o = o;
    this.secrets = o.secrets ?? new RuntimeSecrets(join(o.runtimeDir, '.local/secrets'));
  }

  private log(m: string): void {
    this.o.log?.(m);
  }

  async publish(r: PublishRequest): Promise<PublishOutcome> {
    const mid = r.merchant.mid;
    if (this.o.ecosystem && !mid) throw new Error('uploading to the developer ecosystem needs the merchant id');
    const built = await buildFrozen(r.sandbox, r.frozen.path, r.version, join(this.o.stageDir, r.appId, r.version), this.o.assets);
    const slug = built.manifest.slug;
    if (typeof slug !== 'string' || !SLUG_RE.test(slug)) throw new Error('manifest slug is malformed');
    this.log(`built ${slug} ${r.version}: admin zip ${built.adminZip}`);

    const bundle = await bundleCheck(this.o.runtimeDir, built.dir, slug);
    if (!bundle.ok) throw new Error(`bundle check failed, nothing was published: ${bundle.output.slice(-600)}`);
    this.log(`bundle check passed for ${slug}`);

    let reloads = 0;
    if (!this.secrets.exists()) {
      await this.o.control.reload();
      reloads++;
    }
    const sink = this.o.sink ?? new RuntimeSecretSink(this.secrets.dir);
    const eco = this.o.ecosystem && mid ? await this.o.ecosystem(r, { slug, mid, adminZipPath: built.adminZip, webhooks: webhookTopics(built.manifest), scopes: r.plan?.scopes ?? [], listing: await readListing(built.dir, built.manifest, r.plan?.title), ...(r.plan ? { changelog: r.plan.title } : {}) }, sink) : null;

    const appDir = await stageApp(built.dir, join(this.o.runtimeDir, 'apps'), slug);
    await this.secrets.ensure(slug);
    await this.o.control.reload();
    reloads++;
    this.log(`runtime reloaded ${reloads}x with ${slug}`);

    let webhooks: LocalPublishRecord['webhooks'] = 'no_merchant';
    if (mid) {
      webhooks = 'not_installed';
      if (await this.o.control.installed(slug, mid)) {
        await this.o.control.syncWebhooks(slug, mid);
        webhooks = 'synced';
      }
    }

    const rec: LocalPublishRecord = { slug, version: r.version, appDir, adminZip: built.adminZip, widget: built.widget, bundle: 'passed', reloads, webhooks };
    this.records.push(rec);
    const pendingSteps: PendingStep[] = [];
    if (!eco) pendingSteps.push({ kind: 'upload_admin_zip', detail: { path: built.adminZip, version: r.version, sha256: built.adminZipSha256 } });
    else if (eco.needsMerchantUpdate) pendingSteps.push({ kind: 'merchant_update', detail: { version: r.version } });
    return {
      kind: r.publishedVersion === null ? 'install_ready' : 'done',
      version: r.version,
      ...(eco?.needsMerchantUpdate ? { summary: `Version ${r.version} is published. Update the app under Merchant Apps to switch your store to it.` } : {}),
      pendingSteps,
      details: {
        slug,
        runtime: { appDir, bundle: 'passed', webhooks },
        widget: built.widget,
        ...(eco ? { ecosystem: { appId: eco.appId, versionId: eco.versionId, installed: eco.installed, needsMerchantUpdate: eco.needsMerchantUpdate } } : {}),
      },
    };
  }
}
