import type { DenyClass, Usage } from './runner/protocol.ts';

export interface TraceEvent {
  readonly ms: number;
  readonly kind: string;
  readonly detail?: string;
}

export interface TurnTrace {
  readonly appId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly event: string;
  readonly phase: string;
  readonly startedAt: number;
  durationMs: number;
  outcome: string;
  failure: string | null;
  emitted: string | null;
  readonly events: TraceEvent[];
  readonly tools: Record<string, number>;
  readonly denials: { readonly tool: string; readonly cls: DenyClass; readonly ms: number }[];
  usage: Usage | null;
}

const MAX_EVENTS = 2000;
const MAX_DETAIL = 300;

export class TraceRecorder {
  readonly trace: TurnTrace;
  private readonly now: () => number;

  constructor(base: { appId: string; taskId: string; turnId: string; attempt: number; event: string; phase: string }, now: () => number = Date.now) {
    this.now = now;
    this.trace = { ...base, startedAt: now(), durationMs: 0, outcome: 'running', failure: null, emitted: null, events: [], tools: {}, denials: [], usage: null };
  }

  private rel(): number {
    return this.now() - this.trace.startedAt;
  }

  mark(kind: string, detail?: string): void {
    if (this.trace.events.length >= MAX_EVENTS) return;
    this.trace.events.push({ ms: this.rel(), kind, ...(detail ? { detail: detail.slice(0, MAX_DETAIL) } : {}) });
  }

  tool(name: string): void {
    this.trace.tools[name] = (this.trace.tools[name] ?? 0) + 1;
    this.mark('tool', name);
  }

  deny(tool: string, cls: DenyClass): void {
    this.trace.denials.push({ tool, cls, ms: this.rel() });
    this.mark('fence', `${tool}:${cls}`);
  }

  finish(outcome: string, failure: string | null, usage: Usage | null, emitted: string | null): TurnTrace {
    this.trace.durationMs = this.rel();
    this.trace.outcome = outcome;
    this.trace.failure = failure;
    this.trace.usage = usage;
    this.trace.emitted = emitted;
    this.mark('end', outcome);
    return this.trace;
  }
}
