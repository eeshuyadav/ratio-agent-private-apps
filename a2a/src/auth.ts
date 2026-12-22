import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { A2aError, fail } from './errors.ts';
import type { Repository } from './store.ts';
import type { Principal } from './types.ts';

export const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const TOKEN_TTL_S = 900;
const MAX_ASSERTION_S = 300;
const SKEW_S = 60;
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/;
export const SERVICE_JWT_MAX_LIFETIME_S = 300;
const SERVICE_JWT_SKEW_S = 30;
const MAX_TOKEN_BYTES = 4096;
const JTI = /^[A-Za-z0-9._:-]{16,128}$/;
const HEADER_MEMBERS = new Set(['alg', 'kid', 'typ']);
const UNAVAILABLE_CODES = new Set(['ERR_JWKS_TIMEOUT', 'ERR_JOSE_GENERIC', 'ERR_JWKS_INVALID']);

export interface ServiceJwtConfig {
  readonly issuer: string;
  readonly audience: string;
  readonly jwksUrl?: string;
  readonly jwks?: { keys: unknown[] };
  readonly scopes: readonly string[];
}

export function checkJwksUrl(raw: string): URL {
  const u = new URL(raw);
  const loopback = u.hostname === '127.0.0.1' || u.hostname === 'localhost' || u.hostname === '[::1]';
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback)) throw new Error('the JWKS URL must be https');
  return u;
}

export interface ClientConfig {
  readonly clientId: string;
  readonly jwksUrl?: string;
  readonly jwks?: { keys: unknown[] };
  readonly scopes: readonly string[];
}

export type OAuthReply = { status: number; body: Record<string, unknown> };

class OAuthError extends Error {
  readonly status: number;
  constructor(code: string, status: number) {
    super(code);
    this.status = status;
  }
}

const sha = (s: string): string => createHash('sha256').update(s).digest('hex');

export class TokenIssuer {
  private readonly keySets = new Map<string, JWTVerifyGetKey>();
  private readonly clients: Map<string, ClientConfig>;
  private readonly repo: Repository;
  private readonly now: () => number;
  private readonly claimPrefix: string;

  private readonly service: ServiceJwtConfig | null;
  private serviceKeys: JWTVerifyGetKey | null = null;
  readonly clientCredentials: boolean;

  constructor(opts: { clients: readonly ClientConfig[]; repo: Repository; now: () => number; claimPrefix: string; serviceJwt?: ServiceJwtConfig | null; clientCredentials?: boolean }) {
    this.clients = new Map(opts.clients.map((c) => [c.clientId, c]));
    this.repo = opts.repo;
    this.now = opts.now;
    this.claimPrefix = opts.claimPrefix;
    this.service = opts.serviceJwt ?? null;
    this.clientCredentials = opts.clientCredentials ?? opts.clients.length > 0;
    if (this.service?.jwksUrl) checkJwksUrl(this.service.jwksUrl);
  }

  get serviceJwt(): boolean {
    return this.service !== null;
  }

  private serviceKeySet(c: ServiceJwtConfig): JWTVerifyGetKey {
    if (!this.serviceKeys) {
      if (c.jwks) this.serviceKeys = createLocalJWKSet(c.jwks as Parameters<typeof createLocalJWKSet>[0]);
      else if (c.jwksUrl) this.serviceKeys = createRemoteJWKSet(checkJwksUrl(c.jwksUrl), { timeoutDuration: 3_000, cooldownDuration: 30_000, cacheMaxAge: 600_000 });
      else return fail('unauthorized');
    }
    return this.serviceKeys;
  }

  private keySet(c: ClientConfig): JWTVerifyGetKey {
    let set = this.keySets.get(c.clientId);
    if (!set) {
      if (c.jwks) set = createLocalJWKSet(c.jwks as Parameters<typeof createLocalJWKSet>[0]);
      else if (c.jwksUrl) set = createRemoteJWKSet(new URL(c.jwksUrl), { cacheMaxAge: 3_600_000, cooldownDuration: 60_000 });
      else throw new OAuthError('invalid_client', 401);
      this.keySets.set(c.clientId, set);
    }
    return set;
  }

  async exchange(form: string, tokenUrl: string): Promise<OAuthReply> {
    if (!this.clientCredentials) return { status: 400, body: { error: 'unsupported_grant_type' } };
    try {
      return { status: 200, body: await this.issue(new URLSearchParams(form), tokenUrl) };
    } catch (e) {
      if (e instanceof OAuthError) return { status: e.status, body: { error: e.message } };
      return { status: 401, body: { error: 'invalid_client' } };
    }
  }

  private async issue(form: URLSearchParams, tokenUrl: string): Promise<Record<string, unknown>> {
    if (form.get('grant_type') !== 'client_credentials') throw new OAuthError('unsupported_grant_type', 400);
    if (form.get('client_assertion_type') !== ASSERTION_TYPE) throw new OAuthError('invalid_client', 401);
    const assertion = form.get('client_assertion') ?? '';
    let header;
    try {
      header = decodeProtectedHeader(assertion);
    } catch {
      throw new OAuthError('invalid_client', 401);
    }
    if (header.alg !== 'EdDSA' && header.alg !== 'Ed25519') throw new OAuthError('invalid_client', 401);
    const iss = issuerOf(assertion);
    const client = iss === null ? undefined : this.clients.get(iss);
    if (!client) throw new OAuthError('invalid_client', 401);
    const nowS = Math.floor(this.now() / 1000);
    let claims: Record<string, unknown>;
    try {
      const out = await jwtVerify(assertion, this.keySet(client), {
        algorithms: ['EdDSA', 'Ed25519'],
        issuer: client.clientId,
        subject: client.clientId,
        audience: tokenUrl,
        currentDate: new Date(this.now()),
        clockTolerance: SKEW_S,
      });
      claims = out.payload as Record<string, unknown>;
    } catch (e) {
      if (e instanceof Error && 'code' in e && (e.code === 'ERR_JWT_CLAIM_VALIDATION_FAILED' || e.code === 'ERR_JWT_EXPIRED')) throw new OAuthError('invalid_grant', 400);
      throw new OAuthError('invalid_client', 401);
    }
    const { iat, exp, jti } = claims;
    if (typeof iat !== 'number' || typeof exp !== 'number' || exp - iat > MAX_ASSERTION_S || iat > nowS + SKEW_S || exp <= nowS) throw new OAuthError('invalid_grant', 400);
    if (typeof jti !== 'string' || jti === '') throw new OAuthError('invalid_grant', 400);
    if (!(await this.repo.useJti(client.clientId, jti, exp, this.now()))) throw new OAuthError('invalid_grant', 400);

    const scopeClaim = typeof claims.scope === 'string' ? claims.scope : '';
    const scopes = scopeClaim.split(' ').filter((s) => s !== '');
    const asked = form.get('scope');
    if (scopes.length === 0 || (asked !== null && asked !== scopeClaim)) throw new OAuthError('invalid_scope', 400);
    if (!scopes.every((s) => client.scopes.includes(s))) throw new OAuthError('invalid_scope', 400);
    const store = claims[`${this.claimPrefix}_store`];
    const user = claims[`${this.claimPrefix}_user`];
    const mid = claims[`${this.claimPrefix}_mid`];
    if (typeof store !== 'string' || !SUBJECT.test(store) || typeof user !== 'string' || !SUBJECT.test(user)) throw new OAuthError('invalid_scope', 400);
    if (mid !== undefined && (typeof mid !== 'string' || !SUBJECT.test(mid))) throw new OAuthError('invalid_grant', 400);

    const accessToken = `bat_${randomBytes(32).toString('base64url')}`;
    await this.repo.putToken(sha(accessToken), {
      clientId: client.clientId,
      storeId: store,
      userId: user,
      mid: typeof mid === 'string' ? mid : null,
      scopes,
      expiresAt: this.now() + TOKEN_TTL_S * 1000,
    });
    return { access_token: accessToken, token_type: 'Bearer', expires_in: TOKEN_TTL_S, scope: scopes.join(' ') };
  }

  async authenticate(authorization: string | undefined): Promise<Principal> {
    const m = /^Bearer ([\x21-\x7e]+)$/.exec(authorization ?? '');
    if (!m || m[1].length > MAX_TOKEN_BYTES) return fail('unauthorized');
    const token = m[1];
    if (token.startsWith('bat_')) {
      if (!this.clientCredentials || token.length > 512) return fail('unauthorized');
      const rec = await this.repo.getToken(sha(token));
      if (!rec || rec.expiresAt <= this.now()) return fail('unauthorized');
      return { clientId: rec.clientId, storeId: rec.storeId, userId: rec.userId, mid: rec.mid, scopes: rec.scopes };
    }
    if (!this.service) return fail('unauthorized');
    return this.verifyServiceJwt(this.service, token);
  }

  private async verifyServiceJwt(c: ServiceJwtConfig, token: string): Promise<Principal> {
    let header: Record<string, unknown>;
    try {
      header = decodeProtectedHeader(token) as Record<string, unknown>;
    } catch {
      return fail('unauthorized');
    }
    if (Object.keys(header).some((k) => !HEADER_MEMBERS.has(k))) fail('unauthorized');
    if (header.alg !== 'EdDSA' || typeof header.kid !== 'string' || (header.typ !== undefined && header.typ !== 'JWT')) fail('unauthorized');
    let claims: Record<string, unknown>;
    try {
      const out = await jwtVerify(token, this.serviceKeySet(c), {
        algorithms: ['EdDSA'],
        issuer: c.issuer,
        audience: c.audience,
        currentDate: new Date(this.now()),
        clockTolerance: SERVICE_JWT_SKEW_S,
        requiredClaims: ['iat', 'exp', 'jti', 'sub'],
      });
      claims = out.payload as Record<string, unknown>;
    } catch (e) {
      if (e instanceof A2aError) throw e;
      const code = e instanceof Error && 'code' in e ? String(e.code) : '';
      if (code === '' || UNAVAILABLE_CODES.has(code)) fail('unavailable');
      return fail('unauthorized');
    }
    const nowS = Math.floor(this.now() / 1000);
    const { aud, iat, exp, jti, sub, store, mid } = claims;
    if (Array.isArray(aud) && aud.length !== 1) fail('unauthorized');
    if (!Number.isInteger(iat) || !Number.isInteger(exp)) fail('unauthorized');
    if ((exp as number) <= (iat as number) || (exp as number) - (iat as number) > SERVICE_JWT_MAX_LIFETIME_S || (iat as number) > nowS + SERVICE_JWT_SKEW_S) fail('unauthorized');
    if (typeof jti !== 'string' || !JTI.test(jti)) fail('unauthorized');
    if (typeof sub !== 'string' || !SUBJECT.test(sub)) fail('unauthorized');
    if (store !== undefined && (typeof store !== 'string' || !SUBJECT.test(store))) fail('unauthorized');
    if (mid !== undefined && (typeof mid !== 'string' || !SUBJECT.test(mid))) fail('unauthorized');
    if (sub !== store && sub !== mid) fail('unauthorized');
    let scopes = [...c.scopes];
    if (claims.scope !== undefined) {
      if (typeof claims.scope !== 'string') fail('unauthorized');
      scopes = (claims.scope as string).split(' ').filter((x) => x !== '');
      if (scopes.length === 0 || !scopes.every((x) => c.scopes.includes(x))) fail('unauthorized');
    }
    if (!(await this.repo.useJti(`svc:${c.issuer}`, jti as string, exp as number, this.now()))) fail('unauthorized');
    return { clientId: c.issuer, storeId: typeof store === 'string' ? store : (sub as string), userId: null, mid: typeof mid === 'string' ? mid : null, scopes };
  }
}

function issuerOf(jwt: string): string | null {
  try {
    const body = JSON.parse(Buffer.from(jwt.split('.')[1] ?? '', 'base64url').toString('utf8')) as Record<string, unknown>;
    return typeof body.iss === 'string' ? body.iss : null;
  } catch {
    return null;
  }
}
