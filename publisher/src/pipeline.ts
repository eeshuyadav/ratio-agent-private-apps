import { createHash } from 'node:crypto';
import { iconPng, type Listing, listingHash, portalDescription } from './listing.ts';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { EcosystemClient, EcosystemError, type Logger, silentLogger } from './client.ts';
import { redact } from './redact.ts';
import type { SecretSink } from './secrets.ts';
import { type AppRecord, appKeyOf, type Environment, type PublishResult, type ReleaseRecord, type StateStore } from './state.ts';
import { type AppVersion, WEBHOOK_TOPICS } from './types.ts';
import { checkAdminZip } from './zip.ts';

export type PublishErrorCode =
  | 'unknown_scope'
  | 'no_category'
  | 'prod_not_allowed'
  | 'invalid_input'
  | 'bad_zip'
  | 'release_hash_reused'
  | 'ambiguous_app'
  | 'merchant_not_found'
  | 'manifest_invalid'
  | 'version_conflict'
  | 'not_auto_published'
  | 'webhook_failed'
  | 'ecosystem_error';

export class PublishError extends Error {
  readonly code: PublishErrorCode;
  readonly step: string;
  constructor(code: PublishErrorCode, step: string, message: string) {
    super(message);
    this.name = 'PublishError';
    this.code = code;
    this.step = step;
  }
}

export interface PublishPrivateInput {
  readonly appSlug: string;
  readonly merchantId: string;
  readonly environment: Environment;
  readonly adminZipPath: string;
  readonly version: string;
  readonly scopes: readonly string[];
  readonly webhooks: readonly string[];
  readonly redirectUri: string;
  readonly releaseHash: string;
  readonly allowProd?: boolean;
  readonly appName?: string;
  readonly listing?: Listing;
  readonly storeName?: string;
  readonly description?: string;
  readonly categoryIds?: readonly string[];
  readonly changelog?: string;
  readonly ecosystemManifest?: unknown;
  readonly promote?: boolean;
}

export interface PublishDeps {
  readonly client: EcosystemClient;
  readonly state: StateStore;
  readonly secrets: SecretSink;
  readonly gatewayBaseUrl: string;
  readonly developerId?: string;
  readonly logger?: Logger;
  readonly readZip?: (p: string) => Promise<Uint8Array>;
  readonly pollIntervalMs?: number;
  readonly pollAttempts?: number;
  readonly sleep?: (ms: number) => Promise<void>;
  readonly now?: () => number;
}

const SLUG = /^[a-z0-9][a-z0-9-]{1,62}$/;
const SEMVER = /^\d+\.\d+\.\d+$/;
const MID = /^[A-Za-z0-9_-]{1,64}$/;

export function defaultAppName(appSlug: string, merchantId: string): string {
  return `${appSlug}-${merchantId}`.slice(0, 100);
}

export function webhookUrlFor(gatewayBaseUrl: string, appSlug: string): string {
  return `${gatewayBaseUrl.replace(/\/+$/, '')}/${appSlug}/webhook`;
}

export function validateInput(input: PublishPrivateInput, gatewayBaseUrl: string): void {
  const bad = (m: string): never => {
    throw new PublishError('invalid_input', 'validate', m);
  };
  if (input.environment !== 'sandbox' && input.environment !== 'prod') bad('environment must be sandbox or prod');
  if (input.environment === 'prod' && input.allowProd !== true) throw new PublishError('prod_not_allowed', 'validate', 'publishing to prod needs allowProd: true');
  if (!SLUG.test(input.appSlug)) bad('appSlug must be lowercase letters, digits and dashes');
  if (!MID.test(input.merchantId)) bad('merchantId is malformed');
  if (!SEMVER.test(input.version)) bad('version must be MAJOR.MINOR.PATCH');
  if (!/^[A-Za-z0-9:_-]{8,128}$/.test(input.releaseHash)) bad('releaseHash is malformed');
  if (!input.adminZipPath) bad('adminZipPath is required');
  let gw: URL;
  try {
    gw = new URL(gatewayBaseUrl);
  } catch {
    return bad('gatewayBaseUrl is not a URL');
  }
  if (gw.protocol !== 'https:') bad('gatewayBaseUrl must be https (the ecosystem only accepts https webhook URLs)');
  if (input.redirectUri) {
    try {
      if (new URL(input.redirectUri).protocol !== 'https:') bad('redirectUri must be https');
    } catch {
      bad('redirectUri is not a URL');
    }
  }
  const unknown = input.webhooks.filter((t) => !WEBHOOK_TOPICS.includes(t));
  if (unknown.length) bad(`unknown webhook topics: ${unknown.join(', ')}`);
  const name = input.appName ?? defaultAppName(input.appSlug, input.merchantId);
  if (name.length < 3 || name.length > 100) bad('appName must be 3 to 100 characters');
}

export async function publishPrivate(input: PublishPrivateInput, deps: PublishDeps): Promise<PublishResult> {
  validateInput(input, deps.gatewayBaseUrl);
  const log = deps.logger ?? silentLogger;
  const now = deps.now ?? Date.now;
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const { client, state } = deps;
  const env = input.environment;
  const appKey = appKeyOf(env, input.appSlug, input.merchantId);
  const appName = input.appName ?? defaultAppName(input.appSlug, input.merchantId);
  const webhookUrl = webhookUrlFor(deps.gatewayBaseUrl, input.appSlug);

  const zip = await (deps.readZip ?? ((p: string) => readFile(p)))(input.adminZipPath).catch(() => {
    throw new PublishError('bad_zip', 'validate', 'admin zip could not be read');
  });
  const problems = checkAdminZip(zip);
  if (problems.length) throw new PublishError('bad_zip', 'validate', problems.join('; '));
  const zipSha256 = createHash('sha256').update(zip).digest('hex');

  let rel = await state.getRelease(input.releaseHash);
  if (rel) {
    if (rel.appKey !== appKey || rel.version !== input.version || rel.zipSha256 !== zipSha256) {
      throw new PublishError('release_hash_reused', 'validate', 'this releaseHash was used for a different app, version or zip');
    }
    if (rel.result) {
      log({ level: 'info', msg: 'release already published', step: 'done' });
      return rel.result;
    }
  } else {
    rel = { releaseHash: input.releaseHash, appKey, environment: env, appSlug: input.appSlug, merchantId: input.merchantId, version: input.version, zipSha256, updatedAt: now() };
    await state.putRelease(rel);
  }
  const r: ReleaseRecord = rel;
  const save = async (): Promise<void> => {
    r.updatedAt = now();
    await state.putRelease(r);
  };

  const step = async <T>(name: string, fn: () => Promise<T>): Promise<T> => {
    log({ level: 'info', msg: 'step start', step: name });
    try {
      const out = await fn();
      log({ level: 'info', msg: 'step done', step: name });
      return out;
    } catch (e) {
      if (e instanceof PublishError) throw e;
      if (e instanceof EcosystemError) {
        log({ level: 'error', msg: 'step failed', step: name, status: e.status, error: e.message });
        throw new PublishError('ecosystem_error', name, e.message);
      }
      throw e;
    }
  };

  let app = await state.getApp(appKey);

  await step('app', async () => {
    if (r.appId && app?.appId === r.appId) return;
    if (app) {
      r.appId = app.appId;
      await save();
      return;
    }
    const developerId = deps.developerId ?? (await client.auth.developerId?.());
    let appId: string | undefined;
    if (developerId) {
      const matches: string[] = [];
      for (let page = 1; page <= 20; page++) {
        const res = await client.getApplicationsByDeveloper(developerId, { page, limit: 100, search: appName });
        for (const a of res.applications) if (a.name === appName || a.slug === appName) matches.push(a.id);
        if (res.applications.length < 100) break;
      }
      if (matches.length > 1) throw new PublishError('ambiguous_app', 'app', `${matches.length} apps are named ${appName}`);
      appId = matches[0];
    } else {
      log({ level: 'warn', msg: 'no developerId, cannot look up an app created before a crash', step: 'app' });
    }
    if (!appId) {
      const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
      let scopeIds = [...input.scopes];
      if (scopeIds.some((x) => !uuid.test(x))) {
        const known = await client.listScopes();
        scopeIds = input.scopes.map((code) => {
          if (uuid.test(code)) return code;
          const hit = known.find((k) => k.code === code);
          if (!hit) throw new PublishError('unknown_scope', 'app', `scope ${code} is not offered by the ecosystem`);
          return hit.id;
        });
      }
      let categoryIds = input.categoryIds?.length ? [...input.categoryIds] : [];
      if (!categoryIds.length || categoryIds.some((x) => !uuid.test(x))) {
        const cats = await client.listCategories();
        const want = categoryIds.length ? categoryIds : ['Other'];
        categoryIds = want.map((c) => (uuid.test(c) ? c : (cats.find((k) => k.name.toLowerCase() === c.toLowerCase()) ?? cats.find((k) => k.name === 'Other') ?? cats[0])?.id)).filter((x): x is string => Boolean(x));
        if (!categoryIds.length) throw new PublishError('no_category', 'app', 'the ecosystem returned no app categories');
      }
      try {
        const created = await client.createApplication({
          name: appName,
          description: input.listing ? portalDescription(input.listing, input.storeName) : (input.description ?? `Private app ${input.appSlug} built for one store by Ratio App Builder.`),
          categoryIds,
          redirectUri: input.redirectUri || undefined,
          scopeIds: scopeIds.length ? scopeIds : undefined,
          appType: 'private',
          merchantIds: [input.merchantId],
          appKind: 'embedded',
        });
        appId = created.id;
      } catch (e) {
        if (e instanceof EcosystemError && e.status === 404 && /merchant/i.test(e.message)) throw new PublishError('merchant_not_found', 'app', `merchant ${input.merchantId} is not known to the ecosystem`);
        throw e;
      }
    }
    app = { appKey, environment: env, appSlug: input.appSlug, merchantId: input.merchantId, appId, appName, scopes: [...input.scopes].sort(), publishedVersions: [], credentialsStored: false, updatedAt: now() };
    await state.putApp(app);
    r.appId = appId;
    await save();
  });
  const appId = r.appId!;
  let appRec: AppRecord = app!;

  if (input.listing) {
    const listing = input.listing;
    const lh = listingHash(listing);
    await step('listing', async () => {
      if (appRec.listingHash === lh) return;
      const cats = await client.listCategories();
      const cat = cats.find((k) => k.name.toLowerCase() === listing.category.toLowerCase()) ?? cats.find((k) => k.name === 'Other');
      await client.updateApplication(appId, {
        name: listing.displayName,
        slug: appName,
        shortDescription: listing.tagline,
        description: portalDescription(listing, input.storeName),
        searchKeywords: listing.keywords.join(' ').slice(0, 500),
        tags: listing.keywords.slice(0, 8),
        ...(cat ? { categoryIds: [cat.id] } : {}),
      });
      try {
        await client.uploadIcon(appId, await iconPng(listing));
      } catch (e) {
        log({ level: 'warn', msg: `icon upload failed: ${(e as Error).message}`, step: 'listing' });
      }
      appRec = { ...appRec, appName: listing.displayName, listingHash: lh, updatedAt: now() };
      await state.putApp(appRec);
    });
  }
  const firstVersion = appRec.publishedVersions.filter((v) => v !== input.version).length === 0;
  const scopesChanged = !firstVersion && JSON.stringify([...input.scopes].sort()) !== JSON.stringify(appRec.scopes);

  await step('whitelist', async () => {
    if (r.whitelisted) return;
    const list = await client.listPrivateMerchants(appId);
    if (!list.some((m) => m.merchantId === input.merchantId)) {
      try {
        await client.addPrivateMerchants(appId, { merchantIds: [input.merchantId], notes: `Ratio App Builder ${input.appSlug}` });
      } catch (e) {
        if (e instanceof EcosystemError && e.status === 404) throw new PublishError('merchant_not_found', 'whitelist', `merchant ${input.merchantId} is not known to the ecosystem`);
        throw e;
      }
    }
    r.whitelisted = true;
    await save();
  });

  if (input.ecosystemManifest !== undefined) {
    await step('manifest', async () => {
      if (r.manifestValidated) return;
      const v = await client.validateManifest(appId, input.ecosystemManifest);
      if (!v.success) throw new PublishError('manifest_invalid', 'manifest', `manifest has ${v.errors.length} error(s): ${redact(JSON.stringify(v.errors)).slice(0, 500)}`);
      r.manifestValidated = true;
      await save();
    });
  }

  await step('upload', async () => {
    if (r.versionId) return;
    const adopt = async (): Promise<string | undefined> => {
      const existing = (await client.listVersions(appId)).find((v) => v.version === input.version);
      if (!existing) return undefined;
      const full = await client.getVersion(existing.id);
      const sum = full.buildChecksum?.replace(/^sha256:/, '');
      if (sum && sum !== zipSha256) throw new PublishError('version_conflict', 'upload', `version ${input.version} already exists with a different build`);
      return existing.id;
    };
    let versionId = await adopt();
    if (!versionId) {
      try {
        const v = await client.uploadBuild(appId, {
          zip,
          fileName: `${input.appSlug}-${input.version}.zip`,
          version: input.version,
          changelog: input.changelog ?? `Release ${input.version}`,
        });
        if (v.version !== input.version) throw new PublishError('version_conflict', 'upload', `ecosystem created version ${v.version}, expected ${input.version}`);
        versionId = v.id;
      } catch (e) {
        if (e instanceof EcosystemError && e.status === 400 && /already exists/i.test(e.message)) versionId = await adopt();
        if (!versionId) throw e;
      }
    }
    r.versionId = versionId;
    await save();
  });
  const versionId = r.versionId!;

  await step('confirm', async () => {
    if (r.published) return;
    const attempts = deps.pollAttempts ?? 10;
    let v: AppVersion | undefined;
    for (let i = 0; i < attempts; i++) {
      v = await client.getVersion(versionId);
      if (v.status === 'published') break;
      if (['rejected', 'suspended', 'disabled', 'archived'].includes(v.status)) break;
      if (i < attempts - 1) await sleep(deps.pollIntervalMs ?? 2000);
    }
    if (v?.status !== 'published') {
      throw new PublishError('not_auto_published', 'confirm', `version ${input.version} is ${v?.status ?? 'unknown'}, not published; the app may not be private`);
    }
    r.published = true;
    await save();
    if (!appRec.publishedVersions.includes(input.version)) {
      appRec = { ...appRec, publishedVersions: [...appRec.publishedVersions, input.version], scopes: [...input.scopes].sort(), updatedAt: now() };
      await state.putApp(appRec);
    }
  });

  let promoted = false;
  let installed = false;
  let pendingReauth = 0;
  if (input.promote !== false) {
    await step('promote', async () => {
      if (!r.promotionId && !r.promoteSkipped) {
        const list = await client.listVersions(appId);
        const mine = list.find((v) => v.id === versionId);
        try {
          const p = await client.promoteVersion(appId, versionId, { reason: `Ratio App Builder release ${input.version}` });
          r.promotionId = p.promotionId;
        } catch (e) {
          if (!(e instanceof EcosystemError) || e.status === 0 || e.status >= 500) throw e;
          log({ level: 'warn', msg: 'promote refused', step: 'promote', status: e.status, error: e.message, activeStable: mine?.isActiveStable ?? false });
          r.promoteSkipped = true;
        }
        await save();
      }
      if (r.promotionId) {
        promoted = true;
        try {
          const p = await client.getPromotionProgress(appId, r.promotionId);
          installed = p.install_count > 0;
          pendingReauth = p.pending_reauth + p.failed;
        } catch (e) {
          if (!(e instanceof EcosystemError)) throw e;
          log({ level: 'warn', msg: 'promotion progress unavailable', step: 'promote', status: e.status });
        }
      }
    });
  }

  await step('webhooks', async () => {
    if (r.webhooksRegistered) return;
    if (input.webhooks.length) {
      const existing = await client.listWebhooks(appId);
      const have = new Set(existing.filter((w) => w.defaultUrl === webhookUrl).map((w) => w.eventName));
      const missing = [...new Set(input.webhooks)].filter((t) => !have.has(t));
      if (missing.length) {
        const res = await client.createWebhooksBulk(appId, { webhookUrl, eventNames: missing, name: `ratio-gateway-${input.appSlug}` });
        if (res.errors.length) throw new PublishError('webhook_failed', 'webhooks', res.errors.map((x) => `${x.eventName}: ${x.error}`).join('; '));
      }
    }
    r.webhooksRegistered = true;
    await save();
  });

  await step('credentials', async () => {
    if (r.credentialsStored) return;
    if (!appRec.credentialsStored) {
      const creds = await client.getCredentials(appId);
      if (!creds?.clientId || !creds?.clientSecret) throw new PublishError('ecosystem_error', 'credentials', 'credentials response had no client id or secret');
      await deps.secrets.putAppCredentials({ environment: env, appSlug: input.appSlug, merchantId: input.merchantId, appId }, creds);
      appRec = { ...appRec, credentialsStored: true, updatedAt: now() };
      await state.putApp(appRec);
    }
    r.credentialsStored = true;
    await save();
  });

  const result: PublishResult = {
    appId,
    versionId,
    version: input.version,
    installed,
    needsMerchantUpdate: !firstVersion && (!promoted || pendingReauth > 0 || scopesChanged),
  };
  r.result = result;
  await save();
  log({ level: 'info', msg: 'published', step: 'done', appId, versionId, version: input.version, zip: path.basename(input.adminZipPath) });
  return result;
}
