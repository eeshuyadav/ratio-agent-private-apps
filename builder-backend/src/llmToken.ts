import { TokenError, TurnTokens } from './tokens.ts';

export type ProxyGrant = { readonly ok: true; readonly projectId: string; readonly capUsd: number } | { readonly ok: false; readonly status: number; readonly error: string };

export function looksLikeTurnToken(token: string | undefined): boolean {
  return typeof token === 'string' && token.split('.').length === 3;
}

export function authorizeTurnToken(token: string, secret: string | undefined, spentUsd: (projectId: string) => number, now: () => number = Date.now): ProxyGrant {
  if (!secret) return { ok: false, status: 401, error: 'builder tokens are not enabled' };
  let claims;
  try {
    claims = new TurnTokens(secret, now).verify(token, 'llm');
  } catch (e) {
    return { ok: false, status: 401, error: e instanceof TokenError ? `token ${e.reason}` : 'invalid token' };
  }
  if (!claims.scopes.includes('messages')) return { ok: false, status: 403, error: 'scope' };
  const projectId = `builder:${claims.app}:${claims.task}:${claims.turn}:${claims.attempt}`;
  const capUsd = typeof claims.budgetUsd === 'number' ? claims.budgetUsd : 0;
  if (spentUsd(projectId) >= capUsd) return { ok: false, status: 403, error: 'turn budget reached' };
  return { ok: true, projectId, capUsd };
}
