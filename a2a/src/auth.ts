import { createHash, randomBytes } from 'node:crypto';
import { createLocalJWKSet, createRemoteJWKSet, decodeProtectedHeader, jwtVerify, type JWTVerifyGetKey } from 'jose';
import type { Repository } from './store.ts';
import type { Principal } from './types.ts';

export const ASSERTION_TYPE = 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer';
export const TOKEN_TTL_S = 900;
const MAX_ASSERTION_S = 300;
const SKEW_S = 60;
const SUBJECT = /^[A-Za-z0-9_-]{1,128}$/;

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

  constructor(opts: { clients: readonly ClientConfig[]; repo: Repository; now: () => number; claimPrefix: string }) {
    this.clients = new Map(opts.clients.map((c) => [c.clientId, c]));
    this.repo = opts.repo;
    this.now = opts.now;
    this.claimPrefix = opts.claimPrefix;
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

  async principal(authorization: string | undefined): Promise<Principal | null> {
    const m = /^Bearer ([\x21-\x7e]{1,512})$/.exec(authorization ?? '');
    if (!m) return null;
    const rec = await this.repo.getToken(sha(m[1]));
    if (!rec || rec.expiresAt <= this.now()) return null;
    return { clientId: rec.clientId, storeId: rec.storeId, userId: rec.userId, mid: rec.mid, scopes: rec.scopes };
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
