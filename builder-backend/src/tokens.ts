import { createHmac, randomUUID, timingSafeEqual } from 'node:crypto';

export type Audience = 'session' | 'mcp' | 'llm';

export interface TurnClaims {
  readonly aud: Audience;
  readonly app: string;
  readonly task: string;
  readonly turn: string;
  readonly attempt: number;
  readonly scopes: readonly string[];
  readonly sid?: string;
  readonly budgetUsd?: number;
  readonly exp: number;
  readonly jti: string;
}

const b64 = (s: string | Buffer): string => Buffer.from(s).toString('base64url');
const HEADER = b64(JSON.stringify({ alg: 'HS256', typ: 'JWT', kid: 'builder-turn' }));

export class TokenError extends Error {
  readonly reason: 'malformed' | 'signature' | 'expired' | 'audience';
  constructor(reason: TokenError['reason']) {
    super(`token ${reason}`);
    this.reason = reason;
  }
}

export class TurnTokens {
  private readonly secret: Buffer;
  private readonly now: () => number;

  constructor(secret: string | Buffer, now: () => number = Date.now) {
    const s = Buffer.isBuffer(secret) ? secret : Buffer.from(secret, 'utf8');
    if (s.length < 32) throw new Error('the turn token secret must be at least 32 bytes');
    this.secret = s;
    this.now = now;
  }

  mint(c: Omit<TurnClaims, 'jti' | 'exp'> & { readonly ttlMs: number }): string {
    const { ttlMs, ...rest } = c;
    const claims: TurnClaims = { ...rest, exp: Math.floor((this.now() + ttlMs) / 1000), jti: randomUUID() };
    const body = `${HEADER}.${b64(JSON.stringify(claims))}`;
    return `${body}.${this.sign(body)}`;
  }

  verify(token: string | undefined, aud: Audience): TurnClaims {
    if (!token || token.length > 4096) throw new TokenError('malformed');
    const parts = token.split('.');
    if (parts.length !== 3 || parts[0] !== HEADER) throw new TokenError('malformed');
    const want = Buffer.from(this.sign(`${parts[0]}.${parts[1]}`));
    const got = Buffer.from(parts[2] as string);
    if (want.length !== got.length || !timingSafeEqual(want, got)) throw new TokenError('signature');
    let claims: TurnClaims;
    try {
      claims = JSON.parse(Buffer.from(parts[1] as string, 'base64url').toString('utf8')) as TurnClaims;
    } catch {
      throw new TokenError('malformed');
    }
    if (typeof claims.exp !== 'number' || claims.exp * 1000 <= this.now()) throw new TokenError('expired');
    if (claims.aud !== aud) throw new TokenError('audience');
    if (typeof claims.app !== 'string' || typeof claims.turn !== 'string' || !Number.isInteger(claims.attempt) || !Array.isArray(claims.scopes)) throw new TokenError('malformed');
    return claims;
  }

  private sign(body: string): string {
    return createHmac('sha256', this.secret).update(body).digest('base64url');
  }
}

export function bearer(header: string | undefined): string | undefined {
  const m = /^Bearer ([\x21-\x7e]{1,4096})$/.exec(header ?? '');
  return m?.[1];
}
