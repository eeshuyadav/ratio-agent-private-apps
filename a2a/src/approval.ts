import { createPublicKey, verify, type KeyObject } from 'node:crypto';
import type { Approval } from './types.ts';

export const APPROVAL_DOMAIN = 'ratio-builder-approval/v1';
const MAX_AGE_MS = 10 * 60_000;
const SKEW_MS = 60_000;

export interface ApprovalFields {
  readonly cardId: string;
  readonly hash: string;
  readonly decision: 'approve' | 'reject';
  readonly storeId: string;
  readonly signedAt: string;
}

export function approvalPayload(f: ApprovalFields): Buffer {
  return Buffer.from([APPROVAL_DOMAIN, f.cardId, f.hash, f.decision, f.storeId, f.signedAt].join('\n'), 'utf8');
}

export interface DashboardKey {
  readonly kid: string;
  readonly key: KeyObject;
}

export function dashboardKeysFromJwks(jwks: unknown): DashboardKey[] {
  const keys = typeof jwks === 'object' && jwks !== null && Array.isArray((jwks as { keys?: unknown }).keys) ? (jwks as { keys: Record<string, unknown>[] }).keys : [];
  const out: DashboardKey[] = [];
  for (const k of keys) {
    if (k.kty !== 'OKP' || k.crv !== 'Ed25519' || typeof k.x !== 'string' || typeof k.kid !== 'string' || 'd' in k) throw new Error('dashboard key must be a public Ed25519 JWK with a kid');
    out.push({ kid: k.kid, key: createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: k.x }, format: 'jwk' }) });
  }
  return out;
}

export type ApprovalVerdict = { ok: true } | { ok: false; reason: 'no_key' | 'signature' | 'expired' | 'future' };

export function verifyApproval(a: Approval, storeId: string, keys: readonly DashboardKey[], now: number): ApprovalVerdict {
  const at = Date.parse(a.signature.signedAt);
  if (at > now + SKEW_MS) return { ok: false, reason: 'future' };
  if (now - at > MAX_AGE_MS) return { ok: false, reason: 'expired' };
  const candidates = a.signature.kid === undefined ? keys : keys.filter((k) => k.kid === a.signature.kid);
  if (candidates.length === 0) return { ok: false, reason: 'no_key' };
  const payload = approvalPayload({ cardId: a.cardId, hash: a.hash, decision: a.decision, storeId, signedAt: a.signature.signedAt });
  const sig = Buffer.from(a.signature.value, 'base64url');
  return candidates.some((k) => verify(null, payload, k.key, sig)) ? { ok: true } : { ok: false, reason: 'signature' };
}
