import { validateOutput } from '../../a2a/src/contract.ts';
import type { BuilderOutput } from '../../contract/src/index.ts';
import { planHash } from '../../contract/src/hash.ts';
import { type StatePatch, validateStatePatch } from '../../builder-memory/src/schema.ts';
import type { TurnUpdates } from '../../builder-memory/src/memory.ts';
import type { McpToolName } from './runner/protocol.ts';

export interface CheckResult {
  readonly ok: boolean;
  readonly exitCode: number;
  readonly report: unknown;
}

export interface ProvisioningRequest {
  readonly kind: string;
  readonly reason: string;
  readonly detail: Readonly<Record<string, unknown>>;
}

export interface LiveTurn {
  readonly appId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly scopes: readonly McpToolName[];
  message: BuilderOutput | null;
  updates: TurnUpdates;
  readonly provisioning: ProvisioningRequest[];
  readonly runChecks: (mode: 'now' | 'target') => Promise<CheckResult>;
  readonly onProvision: (p: ProvisioningRequest) => Promise<string>;
  readonly onTool: (name: string) => void;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

const TEXT_KEYS = ['plan', 'prd', 'conversationSummary'] as const;
const UPDATE_KEYS = new Set(['state', 'decisions', 'plan', 'prd', 'conversationSummary']);

function mergeState(a: StatePatch | undefined, b: StatePatch): StatePatch {
  if (!a) return b;
  const work = a.work || b.work ? { ...a.work, ...b.work, ...(a.work?.plan || b.work?.plan ? { plan: { ...a.work?.plan, ...b.work?.plan } } : {}), ...(a.work?.release || b.work?.release ? { release: { ...a.work?.release, ...b.work?.release } } : {}) } : undefined;
  return { ...a, ...b, ...(work ? { work } : {}) } as StatePatch;
}

export function mergeUpdates(base: TurnUpdates, raw: unknown): TurnUpdates {
  if (!isRec(raw)) throw new Error('updates must be an object');
  for (const k of Object.keys(raw)) if (!UPDATE_KEYS.has(k)) throw new Error(`updates.${k} is not allowed`);
  let out: TurnUpdates = { ...base };
  if (raw.state !== undefined) out = { ...out, state: mergeState(out.state as StatePatch | undefined, validateStatePatch(raw.state)) };
  if (raw.decisions !== undefined) {
    if (!Array.isArray(raw.decisions) || raw.decisions.length > 20) throw new Error('decisions must be a list of at most 20');
    for (const d of raw.decisions) {
      if (!isRec(d) || typeof d.question !== 'string' || typeof d.answer !== 'string' || typeof d.reason !== 'string') throw new Error('each decision needs question, answer and reason');
    }
    out = { ...out, decisions: [...(out.decisions ?? []), ...(raw.decisions as NonNullable<TurnUpdates['decisions']>)] };
  }
  for (const k of TEXT_KEYS) {
    const v = raw[k];
    if (v === undefined) continue;
    if (typeof v !== 'string') throw new Error(`${k} must be a string`);
    out = { ...out, [k]: v };
  }
  return out;
}

export function acceptMessage(turn: LiveTurn, raw: unknown): BuilderOutput {
  if (turn.message) throw new Error('this turn already emitted its one message');
  if (raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === 'plan_card') {
    const card = raw as Record<string, unknown>;
    card.planHash = planHash(card as never);
  }
  if (raw && typeof raw === 'object' && (raw as { kind?: unknown }).kind === 'publish_card') {
    (raw as Record<string, unknown>).versionHash = '0'.repeat(64);
  }
  const out = validateOutput(raw);
  if (out.kind === 'problem' && out.limit !== undefined) throw new Error('limit is set by the backend, not by the agent');
  turn.message = out;
  return out;
}

export function emitWithMemory(turn: LiveTurn, message: unknown, memory: unknown): BuilderOutput {
  if (turn.message) throw new Error('this turn already emitted its one message');
  const updates = memory === undefined ? turn.updates : mergeUpdates(turn.updates, memory);
  const out = acceptMessage(turn, message);
  turn.updates = updates;
  return out;
}

export class TurnRegistry {
  private readonly turns = new Map<string, LiveTurn>();

  private key(turnId: string, attempt: number): string {
    return `${turnId}#${attempt}`;
  }

  register(t: LiveTurn): () => void {
    const k = this.key(t.turnId, t.attempt);
    this.turns.set(k, t);
    return () => {
      if (this.turns.get(k) === t) this.turns.delete(k);
    };
  }

  get(turnId: string, attempt: number): LiveTurn | undefined {
    return this.turns.get(this.key(turnId, attempt));
  }
}
