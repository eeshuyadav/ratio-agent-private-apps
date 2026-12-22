import { createHash } from 'node:crypto';
import { SAFE_ID } from './ids.ts';
import type { PlanCardContent } from './messages.ts';

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && !Number.isFinite(value)) throw new Error('canonical JSON has no NaN or Infinity');
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' || typeof value === 'bigint') throw new Error(`canonical JSON cannot hold ${typeof value}`);
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map((v) => canonicalJson(v === undefined ? null : v)).join(',')}]`;
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

export function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

export function planHashInput(card: PlanCardContent): PlanCardContent {
  return {
    title: card.title,
    shopperSees: [...card.shopperSees],
    merchantControls: [...card.merchantControls],
    storeData: { reads: [...card.storeData.reads], changes: [...card.storeData.changes] },
    wontDo: [...card.wontDo],
    acceptance: card.acceptance.map((a) => ({ id: a.id, text: a.text })),
    scopes: [...card.scopes],
  };
}

export function planHash(card: PlanCardContent): string {
  return sha256Hex(canonicalJson(planHashInput(card)));
}

export interface VersionHashInput {
  readonly planHash: string;
  readonly version: string;
  readonly manifestSha256: string;
  readonly bundleSha256: string;
}

export function versionHash(v: VersionHashInput): string {
  return sha256Hex(canonicalJson({ planHash: v.planHash, version: v.version, manifestSha256: v.manifestSha256, bundleSha256: v.bundleSha256 }));
}

export const APPROVAL_DOMAIN = 'ratio-builder-approval/v1';

export interface ApprovalFields {
  readonly cardId: string;
  readonly hash: string;
  readonly decision: 'approve' | 'reject';
  readonly storeId: string;
  readonly signedAt: string;
}

export function approvalMessage(f: ApprovalFields): string {
  for (const v of [f.cardId, f.hash, f.storeId, f.signedAt]) if (/[\r\n]/.test(v)) throw new Error('approval fields are single line');
  return [APPROVAL_DOMAIN, f.cardId, f.hash, f.decision, f.storeId, f.signedAt].join('\n');
}

export function turnIdFor(messageId: string): string {
  return SAFE_ID.test(messageId) && !messageId.includes('..') ? messageId : `msg-${sha256Hex(messageId).slice(0, 40)}`;
}
