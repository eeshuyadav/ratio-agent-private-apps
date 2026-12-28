import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { type AppVersion, type PrivateAppMerchant, WEBHOOK_TOPICS, type WebhookDefault } from '../src/types.ts';
import { zipEntries } from '../src/zip.ts';

export interface MockDeveloper {
  readonly id: string;
  readonly email: string;
  readonly password: string;
  readonly agencyId?: string;
}

interface MockApp {
  id: string;
  name: string;
  listing?: Record<string, unknown>;
  iconBytes?: number;
  slug: string;
  developerId: string;
  appType: 'public' | 'private';
  appKind: string;
  status: string;
  redirectUri: string;
  clientId: string;
  clientSecret: string;
  scopeIds: string[];
  whitelist: PrivateAppMerchant[];
  versions: (AppVersion & { scopes: string[] })[];
  webhooks: WebhookDefault[];
  activeStableVersionId: string | null;
  installs: number;
  promotions: Map<string, string>;
  createdAt: string;
  updatedAt: string;
}

export interface Fault {
  readonly method: string;
  readonly path: RegExp;
  readonly status: number;
  readonly message?: string;
  times: number;
}

export interface MockRequestLog {
  readonly method: string;
  readonly path: string;
  readonly status: number;
}

const b64u = (o: unknown): string => Buffer.from(JSON.stringify(o)).toString('base64url');

export class MockEcosystem {
  readonly developers: MockDeveloper[] = [];
  readonly merchants = new Set<string>();
  readonly apps = new Map<string, MockApp>();
  readonly tokens = new Map<string, { developerId: string; exp: number }>();
  readonly cookies = new Map<string, string>();
  readonly log: MockRequestLog[] = [];
  readonly faults: Fault[] = [];
  readonly receivedAuth: string[] = [];
  readonly receivedAgency: (string | undefined)[] = [];
  tokenTtlSec = 3600;
  clock = (): number => Date.now();
  signins = 0;
  autoPublishPrivate = true;
  #server: Server | null = null;
  baseUrl = '';

  addDeveloper(d: MockDeveloper): void {
    this.developers.push(d);
  }

  issueToken(developerId: string, ttlSec = this.tokenTtlSec): string {
    const iat = Math.floor(this.clock() / 1000);
    const exp = iat + ttlSec;
    const token = `${b64u({ alg: 'HS256', typ: 'JWT' })}.${b64u({ sub: developerId, type: 'developer', iat, exp })}.${randomBytes(16).toString('base64url')}`;
    this.tokens.set(token, { developerId, exp });
    return token;
  }

  issueCookie(developerId: string): string {
    const c = randomBytes(18).toString('hex');
    this.cookies.set(c, developerId);
    return `dev_token=${c}`;
  }

  revokeAllTokens(): void {
    this.tokens.clear();
  }

  fault(method: string, path: RegExp, status: number, times = 1, message?: string): void {
    this.faults.push({ method, path, status, times, message });
  }

  calls(method: string, path: RegExp): number {
    return this.log.filter((l) => l.method === method && path.test(l.path)).length;
  }

  app(id: string): MockApp {
    const a = this.apps.get(id);
    if (!a) throw new Error(`no app ${id}`);
    return a;
  }

  async start(): Promise<string> {
    this.#server = createServer((req, res) => {
      this.#handle(req, res).catch((e) => {
        this.#send(res, req, 500, { statusCode: 500, message: String(e), error: 'Internal Server Error' });
      });
    });
    await new Promise<void>((r) => this.#server!.listen(0, '127.0.0.1', r));
    const { port } = this.#server.address() as AddressInfo;
    this.baseUrl = `http://127.0.0.1:${port}/api/v1`;
    return this.baseUrl;
  }

  async stop(): Promise<void> {
    await new Promise<void>((r) => this.#server?.close(() => r()));
  }

  #send(res: ServerResponse, req: IncomingMessage, status: number, body: unknown): void {
    const u = new URL(req.url ?? '/', 'http://x');
    this.log.push({ method: req.method ?? 'GET', path: u.pathname.replace(/^\/api\/v1/, ''), status });
    const text = body === undefined ? '' : JSON.stringify(body);
    res.writeHead(status, { 'content-type': 'application/json' });
    res.end(text);
  }

  #auth(req: IncomingMessage): string | null {
    const h = req.headers.authorization;
    if (h) this.receivedAuth.push(h);
    this.receivedAgency.push(req.headers['x-agency-id'] as string | undefined);
    if (h?.startsWith('Bearer ')) {
      const t = this.tokens.get(h.slice(7));
      if (t && t.exp * 1000 > this.clock()) return t.developerId;
      return null;
    }
    const m = /(?:^|;\s*)dev_token=([^;]+)/.exec(req.headers.cookie ?? '');
    if (m) return this.cookies.get(m[1]!) ?? null;
    return null;
  }

  async #handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const chunks: Buffer[] = [];
    for await (const c of req) chunks.push(c as Buffer);
    const raw = Buffer.concat(chunks);
    const u = new URL(req.url ?? '/', 'http://x');
    const p = u.pathname.replace(/^\/api\/v1/, '');
    const method = req.method ?? 'GET';
    const ok = (data: unknown, status = 200, message = 'ok'): void => this.#send(res, req, status, { success: true, message, data });
    const fail = (status: number, message: string | string[]): void =>
      this.#send(res, req, status, { statusCode: status, message, error: status === 404 ? 'Not Found' : status === 401 ? 'Unauthorized' : status === 403 ? 'Forbidden' : 'Bad Request' });

    const f = this.faults.find((x) => x.times > 0 && x.method === method && x.path.test(p));
    if (f) {
      f.times--;
      return fail(f.status, f.message ?? 'injected fault');
    }

    const json = (): Record<string, unknown> => (raw.length ? (JSON.parse(raw.toString('utf8')) as Record<string, unknown>) : {});

    if (method === 'POST' && p === '/developers/signin') {
      this.signins++;
      const b = json();
      const d = this.developers.find((x) => x.email === b.email && x.password === b.password);
      if (!d) return fail(401, 'Invalid credentials');
      const token = this.issueToken(d.id);
      const agency = d.agencyId ? { id: d.agencyId, name: 'Ratio App Builder', role: 'admin' } : null;
      return this.#send(res, req, 200, {
        accessToken: token,
        developer: { id: d.id, displayName: 'Ratio App Builder', email: d.email, status: 'active', accountType: agency ? 'agency' : 'individual', agency, agencies: agency ? [agency] : [], createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z' },
      });
    }

    const dev = this.#auth(req);
    if (!dev) return fail(401, 'Invalid or expired token');

    const owned = (id: string): MockApp | null => {
      const a = this.apps.get(id);
      return a && a.developerId === dev ? a : null;
    };
    const now = new Date(this.clock()).toISOString();
    let m: RegExpExecArray | null;

    if (method === 'GET' && p === '/scopes') {
      return this.#send(res, req, 200, { success: true, data: { orders: [{ id: '11111111-1111-4111-8111-111111111111', code: 'read_orders' }, { id: '22222222-2222-4222-8222-222222222222', code: 'write_orders' }], products: [{ id: '33333333-3333-4333-8333-333333333333', code: 'read_products' }] } });
    }
    if (method === 'GET' && p === '/categories') {
      return this.#send(res, req, 200, { success: true, data: [{ id: '44444444-4444-4444-8444-444444444444', name: 'Marketing' }, { id: '55555555-5555-4555-8555-555555555555', name: 'Other' }] });
    }
    if (method === 'DELETE' && (m = /^\/applications\/([^/]+)$/.exec(p))) {
      if (!owned(m[1])) return fail(404, 'Application not found');
      this.apps.delete(m[1]);
      return ok(null, 200, 'Application deleted successfully');
    }
    if (method === 'PATCH' && (m = /^\/applications\/([^/]+)$/.exec(p))) {
      const a = owned(m[1]);
      if (!a) return fail(404, 'Application not found');
      const b = json();
      if (b.name !== undefined && (typeof b.name !== 'string' || b.name.length < 3 || b.name.length > 100)) return fail(400, ['name must be 3 to 100 characters']);
      if (typeof b.name === 'string') a.name = b.name;
      if (typeof b.slug === 'string') a.slug = b.slug;
      a.listing = { ...(a.listing ?? {}), ...b };
      return this.#send(res, req, 200, { success: true, data: { id: a.id, name: a.name, slug: a.slug, status: a.status } });
    }
    if (method === 'POST' && (m = /^\/applications\/([^/]+)\/upload-icon$/.exec(p))) {
      const a = owned(m[1]);
      if (!a) return fail(404, 'Application not found');
      a.iconBytes = raw.length;
      return this.#send(res, req, 201, { success: true, data: { icon: `https://cdn.invalid/icons/${a.id}.png` } });
    }
    if (method === 'POST' && p === '/applications') {
      const b = json();
      const errs: string[] = [];
      if (typeof b.name !== 'string' || b.name.length < 3 || b.name.length > 100) errs.push('name must be 3 to 100 characters');
      if (typeof b.description !== 'string' || b.description.length < 10) errs.push('Description must be at least 10 characters');
      if (!Array.isArray(b.categoryIds) || b.categoryIds.length === 0) errs.push('At least one category is required');
      if (errs.length) return fail(400, errs);
      const mids = [...new Set((b.merchantIds as string[] | undefined) ?? [])];
      const missing = mids.filter((x) => !this.merchants.has(x));
      if (missing.length) return fail(404, `Merchant not found: ${missing.join(', ')}`);
      const id = randomUUID();
      const a: MockApp = {
        id,
        name: b.name as string,
        slug: (b.name as string).toLowerCase().replace(/[^a-z0-9]+/g, '-'),
        developerId: dev,
        appType: b.appType === 'private' ? 'private' : 'public',
        appKind: (b.appKind as string) ?? 'embedded',
        status: 'draft',
        redirectUri: (b.redirectUri as string) ?? '',
        clientId: randomBytes(12).toString('hex'),
        clientSecret: randomBytes(20).toString('hex'),
        scopeIds: (b.scopeIds as string[]) ?? [],
        whitelist: mids.map((mid) => ({ id: randomUUID(), appId: id, merchantId: mid, addedBy: dev, notes: null, createdAt: now, updatedAt: now })),
        versions: [],
        webhooks: [],
        activeStableVersionId: null,
        installs: 0,
        promotions: new Map(),
        createdAt: now,
        updatedAt: now,
      };
      this.apps.set(id, a);
      const { clientSecret: _s, whitelist: _w, versions: _v, webhooks: _h, promotions: _p, ...pub } = a;
      return ok(pub, 201, 'Application created successfully');
    }

    if (method === 'GET' && (m = /^\/applications\/developer\/([^/]+)$/.exec(p))) {
      if (m[1]!.toLowerCase() !== dev.toLowerCase()) return fail(403, "You do not have access to this developer's applications");
      const search = (u.searchParams.get('search') ?? '').toLowerCase();
      const page = Number(u.searchParams.get('page') ?? '1');
      const limit = Number(u.searchParams.get('limit') ?? '10');
      const all = [...this.apps.values()].filter((a) => a.developerId === dev && a.name.toLowerCase().includes(search));
      const slice = all.slice((page - 1) * limit, page * limit).map((a) => {
        const v = a.versions.at(-1);
        return { id: a.id, name: a.name, status: a.status, appKind: a.appKind, updatedAt: a.updatedAt, version: v ? { id: v.id, version: v.version, changelog: v.changelog, status: v.status, buildZipKey: v.buildZipKey, submittedAt: v.submittedAt, updatedAt: v.updatedAt } : null };
      });
      return ok({ applications: slice, total: all.length, page, totalPages: Math.ceil(all.length / limit) }, 200, 'Developer applications retrieved successfully');
    }

    if ((m = /^\/applications\/([^/]+)\/private-merchants(?:\/([^/]+))?$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      if (method === 'GET' && !m[2]) return this.#send(res, req, 200, { success: true, data: a.whitelist });
      if (method === 'POST' && !m[2]) {
        const b = json();
        if (!Array.isArray(b.merchantIds) || b.merchantIds.length === 0) return fail(400, ['merchantIds must contain at least 1 elements']);
        const have = new Set(a.whitelist.map((w) => w.merchantId));
        const fresh = [...new Set(b.merchantIds as string[])].filter((x) => !have.has(x));
        const nf = fresh.filter((x) => !this.merchants.has(x));
        if (nf.length) return fail(404, `Merchant not found: ${nf.join(', ')}`);
        for (const mid of fresh) a.whitelist.push({ id: randomUUID(), appId: a.id, merchantId: mid, addedBy: dev, notes: (b.notes as string) ?? null, createdAt: now, updatedAt: now });
        return ok({ added: fresh.length, total: a.whitelist.length }, 200, 'Merchants added');
      }
      if (method === 'DELETE' && m[2]) {
        const i = a.whitelist.findIndex((w) => w.merchantId === m![2]);
        if (i < 0) return fail(404, 'Merchant not in whitelist');
        a.whitelist.splice(i, 1);
        return this.#send(res, req, 200, { success: true, message: 'Merchant removed' });
      }
    }

    if (method === 'POST' && (m = /^\/applications\/([^/]+)\/upload-build$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      const form = await new Request('http://x/', { method: 'POST', headers: { 'content-type': req.headers['content-type'] ?? '' }, body: raw }).formData();
      const file = form.get('buildZip');
      if (!(file instanceof Blob)) return fail(400, 'buildZip file is required');
      const zip = new Uint8Array(await file.arrayBuffer());
      let names: string[];
      try {
        names = zipEntries(zip);
      } catch {
        return fail(400, 'buildZip is not a zip');
      }
      if (!names.includes('index.html')) return fail(400, 'Build zip must contain index.html at its root');
      const requested = form.get('version');
      const last = a.versions.at(-1)?.version;
      const version = typeof requested === 'string' && requested ? requested : last ? last.replace(/(\d+)$/, (n) => String(Number(n) + 1)) : '1.0.0';
      if (!/^\d+\.\d+\.\d+$/.test(version)) return fail(400, ['version must be in format x.y.z (e.g., 1.0.0)']);
      if (a.versions.some((v) => v.version === version)) return fail(400, `Version ${version} already exists for this application. Please use a different version number.`);
      const id = randomUUID();
      const priv = a.appType === 'private' && this.autoPublishPrivate;
      const v = {
        id,
        appId: a.id,
        version,
        changelog: String(form.get('changelog') ?? 'Build uploaded'),
        status: (priv ? 'published' : 'submitted') as AppVersion['status'],
        track: 'stable' as const,
        buildZipKey: priv ? `https://cdn.invalid/apps/${a.id}/${version}/index.html` : `builds/${dev}/${a.id}/${version}/build.zip`,
        buildZipBytes: String(zip.length),
        buildChecksum: `sha256:${createHash('sha256').update(zip).digest('hex')}`,
        submittedAt: now,
        approvedAt: priv ? now : undefined,
        publishedAt: priv ? now : undefined,
        createdAt: now,
        updatedAt: now,
        scopes: [...a.scopeIds],
      };
      a.versions.push(v);
      if (priv) a.status = 'published';
      const { scopes: _s, ...out } = v;
      return ok(out, 201, 'Build uploaded successfully');
    }

    if (method === 'GET' && (m = /^\/applications\/([^/]+)\/versions$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      const list = [...a.versions]
        .sort((x, y) => -x.version.localeCompare(y.version, undefined, { numeric: true }))
        .map((v) => ({ id: v.id, version: v.version, track: v.track, status: v.status, isActiveStable: v.id === a.activeStableVersionId, changelog: v.changelog, createdAt: v.createdAt, scopes: v.scopes }));
      return ok(list, 200, 'Application versions retrieved successfully');
    }

    if (method === 'GET' && (m = /^\/applications\/versions\/([^/]+)$/.exec(p))) {
      for (const a of this.apps.values()) {
        const v = a.versions.find((x) => x.id === m![1]);
        if (v) {
          const { scopes: _s, ...out } = v;
          return ok({ ...out, application: { id: a.id, name: a.name, slug: a.slug, status: a.status } }, 200, 'Version retrieved successfully');
        }
      }
      return fail(404, 'Agent version not found');
    }

    if (method === 'POST' && (m = /^\/applications\/([^/]+)\/versions\/([^/]+)\/promote$/.exec(p))) {
      const a = this.apps.get(m[1]!);
      if (!a) return fail(404, 'Application not found');
      if (a.developerId !== dev) return fail(403, 'Requesting developer does not own this app.');
      const v = a.versions.find((x) => x.id === m![2]);
      if (!v) return fail(404, 'Target version not found for this app');
      if (v.track !== 'stable') return fail(400, `Only 'stable' track versions can be promoted/rolled back to (got track='${v.track}')`);
      if (!['approved', 'published'].includes(v.status)) return fail(400, `Target version status must be one of [approved, published] (got '${v.status}')`);
      a.activeStableVersionId = v.id;
      const promotionId = randomUUID();
      a.promotions.set(promotionId, v.id);
      return ok({ promotionId }, 202, 'Promotion batch created; fan-out enqueued.');
    }

    if (method === 'GET' && (m = /^\/applications\/([^/]+)\/promotions\/([^/]+)$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a || !a.promotions.has(m[2]!)) return fail(404, 'Promotion batch not found for this app.');
      return ok({ install_count: a.installs, updated: a.installs, pending_reauth: 0, failed: 0 }, 200, 'Promotion progress retrieved successfully.');
    }

    if (method === 'GET' && (m = /^\/applications\/([^/]+)\/credentials$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      return ok({ clientId: a.clientId, clientSecret: a.clientSecret }, 200, 'Application credentials retrieved successfully');
    }

    if (method === 'POST' && (m = /^\/applications\/([^/]+)\/rotate-secret$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      a.clientSecret = randomBytes(20).toString('hex');
      return ok({ clientId: a.clientId, clientSecret: a.clientSecret }, 200, 'Client secret rotated successfully');
    }

    if (method === 'POST' && (m = /^\/applications\/([^/]+)\/manifest\/validate$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(404, 'Application not found');
      const b = json();
      const errors = b.invalid ? [{ path: 'invalid', message: 'unknown key' }] : [];
      return this.#send(res, req, 200, { success: errors.length === 0, errors });
    }

    if ((m = /^\/app-webhooks\/developer\/([^/]+)(\/bulk)?$/.exec(p))) {
      const a = owned(m[1]!);
      if (!a) return fail(401, 'Unauthorized - Invalid developer token or agent does not belong to developer');
      const mk = (eventName: string, url: string, name?: string): WebhookDefault => ({ id: randomUUID(), appId: a.id, name: name ?? new URL(url).hostname, eventName, defaultUrl: url, hasSecretKey: false, customHeaderKeys: [], isActive: true, createdAt: now, updatedAt: now });
      const https = (url: unknown): boolean => {
        try {
          return new URL(String(url)).protocol === 'https:';
        } catch {
          return false;
        }
      };
      if (method === 'GET' && !m[2]) return ok(a.webhooks, 200, 'Webhook defaults retrieved successfully');
      if (method === 'POST' && !m[2]) {
        const b = json();
        if (!https(b.webhookUrl)) return fail(400, 'webhook URL must be https');
        if (!WEBHOOK_TOPICS.includes(String(b.eventName))) return fail(400, 'eventName must be a valid webhook topic. See API docs for supported topics.');
        if (a.webhooks.some((w) => w.eventName === b.eventName && w.defaultUrl === b.webhookUrl)) return fail(400, 'A webhook default with this event and URL already exists');
        const w = mk(String(b.eventName), String(b.webhookUrl));
        a.webhooks.push(w);
        return ok(w, 201, 'Webhook created');
      }
      if (method === 'POST' && m[2]) {
        const b = json();
        if (!https(b.webhookUrl)) return fail(400, 'webhook URL must be https');
        const created: WebhookDefault[] = [];
        const skipped: string[] = [];
        const errors: { eventName: string; error: string }[] = [];
        for (const e of [...new Set((b.eventNames as string[]) ?? [])]) {
          if (!WEBHOOK_TOPICS.includes(e)) errors.push({ eventName: e, error: 'Invalid event name' });
          else if (a.webhooks.some((w) => w.eventName === e && w.defaultUrl === b.webhookUrl)) skipped.push(e);
          else {
            const w = mk(e, String(b.webhookUrl), b.name as string | undefined);
            a.webhooks.push(w);
            created.push(w);
          }
        }
        return ok({ created, skipped, errors }, 201, 'Webhooks created');
      }
    }

    return fail(404, `Cannot ${method} ${p}`);
  }
}
