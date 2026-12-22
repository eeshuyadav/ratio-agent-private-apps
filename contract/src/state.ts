import type { Option } from './messages.ts';

export const STATE_SCHEMA_VERSION = 1;

export const PHASES = [
  'intake',
  'discovery',
  'plan_pending',
  'building',
  'reviewing',
  'testing',
  'publish_pending',
  'publishing',
  'live',
  'paused',
  'failed',
] as const;

export type Phase = (typeof PHASES)[number];

export const MODES = ['new', 'change', 'debug'] as const;
export type Mode = (typeof MODES)[number];

export const SLICE_STATUSES = ['todo', 'doing', 'done'] as const;
export type SliceStatus = (typeof SLICE_STATUSES)[number];

export const MAX_SLICES = 20;
export const MAX_FIX_KEYS = 50;
export const MAX_TURNS_PER_TASK = 20;
export const MAX_FIX_ATTEMPTS = 3;

export type StateMerchant = { storeId: string; mid: string | null };

export type OpenQuestion = { id: string; text: string; options: Option[]; askedAt: string };

export type A2ARefs = { taskId: string | null; contextId: string | null };

export type PlanGate = { cardId: string | null; hash: string | null; approvedHash: string | null };

export type ReleaseGate = { cardId: string | null; version: string | null; hash: string | null; approvedHash: string | null; testsPassed: boolean };

export type Slice = { id: string; title: string; status: SliceStatus };

export type Attempts = { turns: number; fix: Record<string, number> };

export type Work = {
  mode: Mode;
  plan: PlanGate;
  release: ReleaseGate;
  slices: Slice[];
  attempts: Attempts;
};

export type AppState = {
  schemaVersion: typeof STATE_SCHEMA_VERSION;
  appId: string;
  phase: Phase;
  pausedFrom: Phase | null;
  merchant: StateMerchant;
  liveVersion: string | null;
  draftVersion: string | null;
  openQuestion: OpenQuestion | null;
  kitVersion: string;
  a2a: A2ARefs;
  work: Work;
  createdAt: string;
  updatedAt: string;
  lastTurnAt: string | null;
  lastTurnId: string | null;
};

export const STATE_KEYS = [
  'schemaVersion',
  'appId',
  'phase',
  'pausedFrom',
  'merchant',
  'liveVersion',
  'draftVersion',
  'openQuestion',
  'kitVersion',
  'a2a',
  'work',
  'createdAt',
  'updatedAt',
  'lastTurnAt',
  'lastTurnId',
] as const;

export function initialWork(mode: Mode = 'new'): Work {
  return {
    mode,
    plan: { cardId: null, hash: null, approvedHash: null },
    release: { cardId: null, version: null, hash: null, approvedHash: null, testsPassed: false },
    slices: [],
    attempts: { turns: 0, fix: {} },
  };
}

export const planGateOpen = (w: Work): boolean => w.plan.hash !== null && w.plan.approvedHash === w.plan.hash;
export const publishGateOpen = (w: Work): boolean => w.release.hash !== null && w.release.approvedHash === w.release.hash && w.release.testsPassed && planGateOpen(w);

export const MEMORY_FILES = {
  state: 'STATE.json',
  plan: 'PLAN.md',
  prd: 'PRD.md',
  decisions: 'DECISIONS.md',
  changelog: 'CHANGELOG.md',
  conversation: 'conversation.md',
  lease: 'LEASE.json',
} as const;

export type MemoryFileKey = keyof typeof MEMORY_FILES;
export const MEMORY_DIR = '.builder';
