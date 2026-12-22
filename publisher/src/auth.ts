import { readFile } from 'node:fs/promises';

export interface Auth {
  readonly mode: 'developer-cookie' | 'bearer' | 'service-account';
  headers(): Promise<Record<string, string>>;
  onUnauthorized(attempt: number): Promise<boolean>;
  secrets(): readonly string[];
  developerId?(): Promise<string | undefined>;
  toJSON(): { mode: string };
}

class SecretBox {
  readonly #value: string;
  constructor(value: string, what: string) {
    if (!value || /[\r\n]/.test(value)) throw new Error(`${what} is empty or malformed`);
    this.#value = value;
  }
  reveal(): string {
    return this.#value;
  }
  toString(): string {
    return '[redacted]';
  }
  toJSON(): string {
    return '[redacted]';
  }
  [Symbol.for('nodejs.util.inspect.custom')](): string {
    return '[redacted]';
  }
}

export interface DeveloperCookieAuthOptions {
  readonly cookie: string;
  readonly agencyId?: string;
}

export function developerCookieAuth(o: DeveloperCookieAuthOptions): Auth {
  const cookie = new SecretBox(o.cookie, 'developer cookie');
  const agencyId = o.agencyId;
  return {
    mode: 'developer-cookie',
    async headers() {
      const h: Record<string, string> = { cookie: cookie.reveal() };
      if (agencyId) h['x-agency-id'] = agencyId;
      return h;
    },
    onUnauthorized: async () => false,
    secrets: () => [cookie.reveal()],
    toJSON: () => ({ mode: 'developer-cookie' }),
  };
}

export interface BearerAuthOptions {
  readonly token: string;
  readonly agencyId?: string;
}

export function bearerAuth(o: BearerAuthOptions): Auth {
  const token = new SecretBox(o.token, 'bearer token');
  const agencyId = o.agencyId;
  return {
    mode: 'bearer',
    async headers() {
      const h: Record<string, string> = { authorization: `Bearer ${token.reveal()}` };
      if (agencyId) h['x-agency-id'] = agencyId;
      return h;
    },
    onUnauthorized: async () => false,
    secrets: () => [token.reveal()],
    toJSON: () => ({ mode: 'bearer' }),
  };
}

export interface SessionFile {
  readonly baseUrl: string;
  readonly accessToken: string;
  readonly exp?: number;
  readonly developerId?: string;
  readonly agencyId?: string;
}

export class SessionFileAuthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'SessionFileAuthError';
  }
}

export async function sessionFileAuth(path: string, now: () => number = () => Math.floor(Date.now() / 1000)): Promise<Auth & { baseUrl: string }> {
  let s: SessionFile;
  try {
    s = JSON.parse(await readFile(path, 'utf8')) as SessionFile;
  } catch {
    throw new SessionFileAuthError(`no developer session at ${path}: run npm --prefix publisher run dev-login`);
  }
  if (!s.accessToken) throw new SessionFileAuthError('developer session file has no token: run dev-login again');
  if (s.exp && s.exp <= now() + 30) throw new SessionFileAuthError('developer session expired: run npm --prefix publisher run dev-login');
  const inner = bearerAuth({ token: s.accessToken, agencyId: s.agencyId });
  return {
    ...inner,
    baseUrl: s.baseUrl,
    onUnauthorized: async () => {
      throw new SessionFileAuthError('the portal refused the saved developer session: run npm --prefix publisher run dev-login');
    },
    developerId: async () => s.developerId,
  };
}

export const KEYCHAIN_SERVICE = 'ratio-builder-dev-portal';

export type CommandRunner = (cmd: string, args: readonly string[]) => Promise<{ code: number; stdout: string }>;

const runCommand: CommandRunner = async (cmd, args) => {
  const { execFile } = await import('node:child_process');
  return new Promise((done) => {
    execFile(cmd, [...args], { encoding: 'utf8', maxBuffer: 1 << 20 }, (err, stdout) => {
      done({ code: err ? ((err as NodeJS.ErrnoException & { code?: number }).code as unknown as number) || 1 : 0, stdout: String(stdout ?? '') });
    });
  });
};

export function keychainSecretSource(service = KEYCHAIN_SERVICE, run: CommandRunner = runCommand): SecretSource {
  return {
    async getDeveloperLogin() {
      const meta = await run('security', ['find-generic-password', '-s', service]);
      const account = /"acct"<blob>="([^"]+)"/.exec(meta.stdout)?.[1];
      if (meta.code !== 0 || !account) throw new ServiceAccountAuthError('missing_credentials', `no developer login in the macOS Keychain (service ${service}): run npm --prefix publisher run dev-credentials`);
      const pw = await run('security', ['find-generic-password', '-s', service, '-a', account, '-w']);
      const password = pw.stdout.replace(/\n$/, '');
      if (pw.code !== 0 || !password) throw new ServiceAccountAuthError('missing_credentials', 'the Keychain item has no password: run dev-credentials again');
      return { email: account, password };
    },
  };
}

export interface DeveloperLogin {
  readonly email: string;
  readonly password: string;
}

export interface SecretSource {
  getDeveloperLogin(): Promise<DeveloperLogin>;
}

export function envSecretSource(env: NodeJS.ProcessEnv = process.env, prefix = 'RATIO_BUILDER_DEV'): SecretSource {
  return {
    async getDeveloperLogin() {
      const email = env[`${prefix}_EMAIL`];
      const password = env[`${prefix}_PASSWORD`];
      if (!email || !password) throw new ServiceAccountAuthError('missing_credentials', `${prefix}_EMAIL and ${prefix}_PASSWORD must be set`);
      return { email, password };
    },
  };
}

export function fileSecretSource(path: string): SecretSource {
  return {
    async getDeveloperLogin() {
      let parsed: unknown;
      try {
        parsed = JSON.parse(await readFile(path, 'utf8'));
      } catch {
        throw new ServiceAccountAuthError('missing_credentials', 'the service account secret file is missing or not JSON');
      }
      const p = parsed as Partial<DeveloperLogin>;
      if (typeof p?.email !== 'string' || typeof p?.password !== 'string' || !p.email || !p.password) {
        throw new ServiceAccountAuthError('missing_credentials', 'the service account secret file needs email and password');
      }
      return { email: p.email, password: p.password };
    },
  };
}

export type ServiceAccountErrorCode = 'missing_credentials' | 'invalid_credentials' | 'rate_limited' | 'signin_failed' | 'unauthorized';

export class ServiceAccountAuthError extends Error {
  readonly code: ServiceAccountErrorCode;
  readonly status: number;
  constructor(code: ServiceAccountErrorCode, message: string, status = 0) {
    super(message);
    this.name = 'ServiceAccountAuthError';
    this.code = code;
    this.status = status;
  }
}

export interface SigninDeveloper {
  readonly id: string;
  readonly displayName?: string;
  readonly email?: string;
  readonly status?: string;
  readonly accountType?: string;
  readonly agency?: { readonly id: string; readonly name?: string; readonly role?: string } | null;
  readonly agencies?: readonly { readonly id: string; readonly name?: string; readonly role?: string }[];
}

export interface SigninResponse {
  readonly accessToken: string;
  readonly developer: SigninDeveloper;
}

export interface ServiceAccountAuthOptions {
  readonly baseUrl: string;
  readonly source: SecretSource;
  readonly fetch?: typeof fetch;
  readonly agencyId?: string;
  readonly useSigninAgency?: boolean;
  readonly refreshSkewSec?: number;
  readonly defaultTtlSec?: number;
  readonly now?: () => number;
  readonly timeoutMs?: number;
}

export function jwtExp(token: string): number | undefined {
  const part = token.split('.')[1];
  if (!part) return undefined;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: unknown };
    return typeof payload.exp === 'number' && Number.isFinite(payload.exp) ? payload.exp : undefined;
  } catch {
    return undefined;
  }
}

interface Session {
  readonly token: SecretBox;
  readonly refreshAt: number;
  readonly developerId: string;
  readonly agencyId: string | undefined;
}

export class ServiceAccountAuth implements Auth {
  readonly mode = 'service-account' as const;
  readonly #o: ServiceAccountAuthOptions;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;
  #session: Session | null = null;
  #pending: Promise<Session> | null = null;
  #signins = 0;

  constructor(o: ServiceAccountAuthOptions) {
    const u = new URL(o.baseUrl);
    if (u.protocol !== 'https:' && u.hostname !== '127.0.0.1' && u.hostname !== 'localhost') throw new Error('signin baseUrl must be https');
    this.#o = o;
    this.#fetch = o.fetch ?? fetch;
    this.#now = o.now ?? Date.now;
  }

  get signinCount(): number {
    return this.#signins;
  }

  toJSON(): { mode: string } {
    return { mode: 'service-account' };
  }

  secrets(): readonly string[] {
    return this.#session ? [this.#session.token.reveal()] : [];
  }

  async developerId(): Promise<string> {
    return (await this.#current()).developerId;
  }

  async headers(): Promise<Record<string, string>> {
    const s = await this.#current();
    const h: Record<string, string> = { authorization: `Bearer ${s.token.reveal()}` };
    if (s.agencyId) h['x-agency-id'] = s.agencyId;
    return h;
  }

  async onUnauthorized(attempt: number): Promise<boolean> {
    if (attempt > 0) throw new ServiceAccountAuthError('unauthorized', 'the ecosystem refused the service account token after a fresh signin', 401);
    this.#session = null;
    await this.#current();
    return true;
  }

  invalidate(): void {
    this.#session = null;
  }

  #current(): Promise<Session> {
    const s = this.#session;
    if (s && this.#now() < s.refreshAt) return Promise.resolve(s);
    if (!this.#pending) {
      this.#pending = this.#signin().finally(() => {
        this.#pending = null;
      });
    }
    return this.#pending;
  }

  async #signin(): Promise<Session> {
    this.#signins++;
    const login = await this.#o.source.getDeveloperLogin();
    const url = `${this.#o.baseUrl.replace(/\/+$/, '')}/developers/signin`;
    let res: Response;
    try {
      res = await this.#fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: JSON.stringify({ email: login.email, password: login.password }),
        signal: AbortSignal.timeout(this.#o.timeoutMs ?? 30_000),
      });
    } catch {
      throw new ServiceAccountAuthError('signin_failed', 'developer signin could not reach the ecosystem');
    }
    if (res.status === 401 || res.status === 403) {
      await res.body?.cancel();
      throw new ServiceAccountAuthError('invalid_credentials', 'developer signin refused the service account login', res.status);
    }
    if (res.status === 429) {
      await res.body?.cancel();
      throw new ServiceAccountAuthError('rate_limited', 'developer signin is rate limited', 429);
    }
    if (!res.ok) {
      await res.body?.cancel();
      throw new ServiceAccountAuthError('signin_failed', `developer signin failed with HTTP ${res.status}`, res.status);
    }
    let body: Partial<SigninResponse> & { data?: Partial<SigninResponse> };
    try {
      body = (await res.json()) as typeof body;
    } catch {
      throw new ServiceAccountAuthError('signin_failed', 'developer signin returned a body that is not JSON', res.status);
    }
    const r = body.accessToken ? body : (body.data ?? {});
    if (typeof r.accessToken !== 'string' || !r.accessToken || typeof r.developer?.id !== 'string') {
      throw new ServiceAccountAuthError('signin_failed', 'developer signin returned no access token or developer id', res.status);
    }
    const nowSec = Math.floor(this.#now() / 1000);
    const exp = jwtExp(r.accessToken) ?? nowSec + (this.#o.defaultTtlSec ?? 900);
    const skew = this.#o.refreshSkewSec ?? 60;
    const refreshAtSec = Math.max(nowSec, exp - skew);
    const agencyId = this.#o.agencyId ?? (this.#o.useSigninAgency !== false ? (r.developer.agency?.id ?? undefined) : undefined);
    const s: Session = { token: new SecretBox(r.accessToken, 'access token'), refreshAt: refreshAtSec * 1000, developerId: r.developer.id, agencyId };
    this.#session = s;
    return s;
  }
}
