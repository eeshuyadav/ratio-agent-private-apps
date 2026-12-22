import { MemoryError } from './errors.ts';

const APP_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/;
const TURN_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

export const MEMORY_FILES = {
  state: 'STATE.json',
  plan: 'PLAN.md',
  prd: 'PRD.md',
  decisions: 'DECISIONS.md',
  changelog: 'CHANGELOG.md',
  conversation: 'conversation.md',
  lease: 'LEASE.json',
} as const;

export type MemoryFile = keyof typeof MEMORY_FILES;

export function assertAppId(appId: unknown): asserts appId is string {
  if (typeof appId !== 'string' || !APP_ID.test(appId)) {
    throw new MemoryError('invalid_app_id', 'appId must be 3 to 64 chars of a-z, 0-9, _ or -, starting with a letter or digit');
  }
}

export function assertTurnId(turnId: unknown): asserts turnId is string {
  if (typeof turnId !== 'string' || !TURN_ID.test(turnId) || turnId.includes('..')) {
    throw new MemoryError('invalid_turn_id', 'turnId must be 1 to 128 chars of A-Z, a-z, 0-9, ., _, : or -');
  }
}

export function isSafeId(v: unknown): v is string {
  return typeof v === 'string' && ID.test(v) && !v.includes('..');
}

export function assertSafeSegment(seg: string): void {
  if (!seg || seg === '.' || seg === '..' || /[/\\\0]/.test(seg) || seg.includes('..')) {
    throw new MemoryError('invalid_path', `unsafe path segment: ${JSON.stringify(seg.slice(0, 40))}`);
  }
}

export function safeKey(...segments: string[]): string {
  for (const s of segments) assertSafeSegment(s);
  return segments.join('/');
}

export const appPrefix = (appId: string): string => {
  assertAppId(appId);
  return safeKey('apps', appId);
};

export const memoryKey = (appId: string, file: MemoryFile): string => `${appPrefix(appId)}/${safeKey('.builder', MEMORY_FILES[file])}`;
export const draftPrefix = (appId: string): string => `${appPrefix(appId)}/draft/`;
export const releasesPrefix = (appId: string): string => `${appPrefix(appId)}/releases/`;

export function assertRelativePath(p: string): void {
  if (p.startsWith('/') || p.includes('\\') || p.includes('\0')) throw new MemoryError('invalid_path', 'unsafe path');
  for (const seg of p.split('/')) if (seg === '..' || seg === '.') throw new MemoryError('invalid_path', 'unsafe path');
}
