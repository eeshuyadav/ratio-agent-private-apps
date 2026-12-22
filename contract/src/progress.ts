import { ISO_UTC } from './ids.ts';

export const STEP_KINDS = ['read', 'edit', 'run', 'memory', 'skill', 'think', 'tool'] as const;
export type StepKind = (typeof STEP_KINDS)[number];

export const STEP_LABEL_MAX = 120;
export const STEP_LABEL = /^[^\u0000-\u001f\u007f]{1,120}$/;
export const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}|-----BEGIN|[A-Za-z0-9_=-]{32,}|(?=[A-Za-z0-9+/]{0,60}\d)(?=[A-Za-z0-9+/]{0,60}[A-Z])(?=[A-Za-z0-9+/]{0,60}[+/])[A-Za-z0-9+/]{40,}={0,2}|(?:secret|token|password|passwd|api[_-]?key|authorization)\s*[:=]\s*\S+|bearer\s+\S+)/i;

export interface StepEvent {
  readonly seq: number;
  readonly at: string;
  readonly label: string;
  readonly kind: StepKind;
}

export type StepInput = Omit<StepEvent, 'seq'>;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

export function validateStepEvent(raw: unknown): StepEvent {
  if (!isRec(raw)) throw new Error('a step event must be an object');
  for (const k of Object.keys(raw)) if (!['seq', 'at', 'label', 'kind'].includes(k)) throw new Error(`unknown field ${k} in step`);
  if (!Number.isInteger(raw.seq) || (raw.seq as number) < 1) throw new Error('seq must be a positive integer');
  if (typeof raw.at !== 'string' || !ISO_UTC.test(raw.at) || Number.isNaN(Date.parse(raw.at))) throw new Error('at must be an ISO UTC time');
  if (typeof raw.label !== 'string' || !STEP_LABEL.test(raw.label) || raw.label.trim() === '') throw new Error(`label must be 1 to ${STEP_LABEL_MAX} printable characters`);
  if (SECRET_LIKE.test(raw.label)) throw new Error('label looks like it holds a secret');
  if (!STEP_KINDS.includes(raw.kind as StepKind)) throw new Error(`kind must be one of ${STEP_KINDS.join(', ')}`);
  return { seq: raw.seq as number, at: raw.at, label: raw.label, kind: raw.kind as StepKind };
}
