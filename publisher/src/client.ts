import type { Auth } from './auth.ts';
import { redact } from './redact.ts';
import type {
  AddPrivateMerchantsResult,
  AppCredentials,
  Application,
  AppVersion,
  BulkCreateWebhooksRequest,
  BulkCreateWebhooksResult,
  CreateApplicationRequest,
  CreateWebhookRequest,
  DeveloperAppListItem,
  DeveloperAppsPage,
  Envelope,
  ListDeveloperAppsQuery,
  ListVersionsQuery,
  ManagePrivateMerchantsRequest,
  ManifestValidateResult,
  PrivateAppMerchant,
  PromoteResult,
  PromoteVersionRequest,
  PromotionProgress,
  UpdateApplicationRequest,
  UploadBuildRequest,
  VersionListItem,
  WebhookDefault,
} from './types.ts';

export interface LogEvent {
  readonly level: 'debug' | 'info' | 'warn' | 'error';
  readonly msg: string;
  readonly step?: string;
  readonly method?: string;
  readonly path?: string;
  readonly status?: number;
  readonly ms?: number;
  readonly [k: string]: unknown;
}

export type Logger = (e: LogEvent) => void;

export const silentLogger: Logger = () => {};

export class EcosystemError extends Error {
  readonly status: number;
  readonly method: string;
  readonly path: string;
  constructor(status: number, method: string, path: string, message: string) {
    super(`${method} ${path} -> ${status}: ${message}`);
    this.name = 'EcosystemError';
    this.status = status;
    this.method = method;
    this.path = path;
  }
}

export interface EcosystemClientOptions {
  readonly baseUrl: string;
  readonly auth: Auth;
  readonly fetch?: typeof fetch;
  readonly logger?: Logger;
  readonly timeoutMs?: number;
  readonly extraSecrets?: () => readonly string[];
}

interface Req {
  readonly method: 'GET' | 'POST' | 'PATCH' | 'DELETE';
  readonly path: string;
  readonly query?: Record<string, string | number | undefined>;
  readonly json?: unknown;
  readonly form?: () => FormData;
}

const seg = (s: string): string => encodeURIComponent(s);

function messageOf(body: unknown): string {
  if (body && typeof body === 'object') {
    const m = (body as { message?: unknown }).message;
    if (Array.isArray(m)) return m.map(String).join('; ');
    if (typeof m === 'string') return m;
    if (m && typeof m === 'object' && typeof (m as { message?: unknown }).message === 'string') return (m as { message: string }).message;
  }
  return typeof body === 'string' ? body.slice(0, 300) : 'request failed';
}

export class EcosystemClient {
  readonly baseUrl: string;
  readonly #auth: Auth;
  readonly #fetch: typeof fetch;
  readonly #log: Logger;
  readonly #timeoutMs: number;
  readonly #extraSecrets: () => readonly string[];

  constructor(o: EcosystemClientOptions) {
    const u = new URL(o.baseUrl);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('ecosystem baseUrl must be https');
    this.baseUrl = o.baseUrl.replace(/\/+$/, '');
    this.#auth = o.auth;
    this.#fetch = o.fetch ?? fetch;
    this.#log = o.logger ?? silentLogger;
    this.#timeoutMs = o.timeoutMs ?? 60_000;
    this.#extraSecrets = o.extraSecrets ?? (() => []);
  }

  get auth(): Auth {
    return this.#auth;
  }

  toJSON(): { baseUrl: string; auth: { mode: string } } {
    return { baseUrl: this.baseUrl, auth: this.#auth.toJSON() };
  }

  #secrets(): string[] {
    return [...this.#auth.secrets(), ...this.#extraSecrets()];
  }

  async #call<T>(r: Req): Promise<{ status: number; body: T }> {
    const url = new URL(this.baseUrl + r.path);
    for (const [k, v] of Object.entries(r.query ?? {})) if (v !== undefined && v !== '') url.searchParams.set(k, String(v));
    for (let attempt = 0; ; attempt++) {
      const headers: Record<string, string> = { accept: 'application/json', ...(await this.#auth.headers()) };
      let body: BodyInit | undefined;
      if (r.json !== undefined) {
        headers['content-type'] = 'application/json';
        body = JSON.stringify(r.json);
      } else if (r.form) {
        body = r.form();
      }
      const t0 = Date.now();
      let res: Response;
      try {
        res = await this.#fetch(url, { method: r.method, headers, body, signal: AbortSignal.timeout(this.#timeoutMs) });
      } catch (e) {
        const msg = redact(e instanceof Error ? e.message : String(e), this.#secrets());
        this.#log({ level: 'warn', msg: 'request failed', method: r.method, path: r.path, ms: Date.now() - t0, error: msg });
        throw new EcosystemError(0, r.method, r.path, msg);
      }
      const text = await res.text();
      let parsed: unknown = text;
      try {
        parsed = text ? JSON.parse(text) : null;
      } catch {}
      this.#log({ level: res.ok ? 'info' : 'warn', msg: 'ecosystem call', method: r.method, path: r.path, status: res.status, ms: Date.now() - t0 });
      if (res.status === 401 && (await this.#auth.onUnauthorized(attempt))) continue;
      if (!res.ok) throw new EcosystemError(res.status, r.method, r.path, redact(messageOf(parsed), this.#secrets()));
      return { status: res.status, body: parsed as T };
    }
  }

  async #data<T>(r: Req): Promise<T> {
    const { body } = await this.#call<Envelope<T>>(r);
    return body.data;
  }

  async listScopes(): Promise<{ id: string; code: string }[]> {
    const data = await this.#data<Record<string, { id: string; code: string }[]> | { id: string; code: string }[]>({ method: 'GET', path: '/scopes', query: { limit: 500 } });
    return Array.isArray(data) ? data : Object.values(data).flat();
  }

  async listCategories(): Promise<{ id: string; name: string }[]> {
    const data = await this.#data<{ id: string; name: string }[] | { categories: { id: string; name: string }[] }>({ method: 'GET', path: '/categories' });
    return Array.isArray(data) ? data : data.categories;
  }

  createApplication(req: CreateApplicationRequest): Promise<Application> {
    return this.#data({ method: 'POST', path: '/applications', json: req });
  }

  async getApplicationsByDeveloper(developerId: string, q: ListDeveloperAppsQuery = {}): Promise<DeveloperAppsPage> {
    try {
      const data = await this.#data<DeveloperAppsPage | DeveloperAppListItem[]>({
        method: 'GET',
        path: `/applications/developer/${seg(developerId)}`,
        query: { page: q.page ?? 1, limit: q.limit ?? 100, status: q.status ?? 'all', search: q.search },
      });
      if (Array.isArray(data)) return { applications: data, total: data.length, page: q.page ?? 1 };
      return data;
    } catch (e) {
      if (e instanceof EcosystemError && e.status === 404) return { applications: [], total: 0, page: q.page ?? 1 };
      throw e;
    }
  }

  listPrivateMerchants(appId: string): Promise<PrivateAppMerchant[]> {
    return this.#data({ method: 'GET', path: `/applications/${seg(appId)}/private-merchants` });
  }

  addPrivateMerchants(appId: string, req: ManagePrivateMerchantsRequest): Promise<AddPrivateMerchantsResult> {
    return this.#data({ method: 'POST', path: `/applications/${seg(appId)}/private-merchants`, json: req });
  }

  async removePrivateMerchant(appId: string, merchantId: string): Promise<void> {
    await this.#call({ method: 'DELETE', path: `/applications/${seg(appId)}/private-merchants/${seg(merchantId)}` });
  }

  async deleteApplication(appId: string): Promise<void> {
    await this.#call({ method: 'DELETE', path: `/applications/${seg(appId)}` });
  }

  updateApplication(appId: string, req: UpdateApplicationRequest): Promise<Application> {
    return this.#data({ method: 'PATCH', path: `/applications/${seg(appId)}`, json: req });
  }

  uploadIcon(appId: string, png: Uint8Array): Promise<unknown> {
    const form = (): FormData => {
      const f = new FormData();
      f.append('icon', new Blob([png as Uint8Array<ArrayBuffer>], { type: 'image/png' }), 'icon.png');
      return f;
    };
    return this.#data({ method: 'POST', path: `/applications/${seg(appId)}/upload-icon`, form });
  }

  uploadBuild(appId: string, req: UploadBuildRequest): Promise<AppVersion> {
    const form = (): FormData => {
      const f = new FormData();
      f.append('buildZip', new Blob([req.zip as Uint8Array<ArrayBuffer>], { type: 'application/zip' }), req.fileName ?? 'build.zip');
      if (req.version) f.append('version', req.version);
      if (req.changelog) f.append('changelog', req.changelog);
      for (const s of req.scopeIds ?? []) f.append('scopeIds[]', s);
      return f;
    };
    return this.#data({ method: 'POST', path: `/applications/${seg(appId)}/upload-build`, form });
  }

  listVersions(appId: string, q: ListVersionsQuery = {}): Promise<VersionListItem[]> {
    return this.#data({ method: 'GET', path: `/applications/${seg(appId)}/versions`, query: { track: q.track, status: q.status } });
  }

  getVersion(versionId: string): Promise<AppVersion> {
    return this.#data({ method: 'GET', path: `/applications/versions/${seg(versionId)}` });
  }

  promoteVersion(appId: string, versionId: string, req: PromoteVersionRequest = {}): Promise<PromoteResult> {
    return this.#data({ method: 'POST', path: `/applications/${seg(appId)}/versions/${seg(versionId)}/promote`, json: req });
  }

  getPromotionProgress(appId: string, promotionId: string): Promise<PromotionProgress> {
    return this.#data({ method: 'GET', path: `/applications/${seg(appId)}/promotions/${seg(promotionId)}` });
  }

  getCredentials(appId: string): Promise<AppCredentials> {
    return this.#data({ method: 'GET', path: `/applications/${seg(appId)}/credentials` });
  }

  rotateSecret(appId: string): Promise<AppCredentials> {
    return this.#data({ method: 'POST', path: `/applications/${seg(appId)}/rotate-secret` });
  }

  createWebhook(appId: string, req: CreateWebhookRequest): Promise<WebhookDefault> {
    return this.#data({ method: 'POST', path: `/app-webhooks/developer/${seg(appId)}`, json: req });
  }

  createWebhooksBulk(appId: string, req: BulkCreateWebhooksRequest): Promise<BulkCreateWebhooksResult> {
    return this.#data({ method: 'POST', path: `/app-webhooks/developer/${seg(appId)}/bulk`, json: req });
  }

  listWebhooks(appId: string): Promise<WebhookDefault[]> {
    return this.#data({ method: 'GET', path: `/app-webhooks/developer/${seg(appId)}` });
  }

  async validateManifest(appId: string, manifest: unknown): Promise<ManifestValidateResult> {
    const { body } = await this.#call<ManifestValidateResult>({ method: 'POST', path: `/applications/${seg(appId)}/manifest/validate`, json: manifest });
    return body;
  }
}
