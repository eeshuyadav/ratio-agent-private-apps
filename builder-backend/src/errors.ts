import type { ProblemCode } from '../../contract/src/index.ts';

export type FailureKind =
  | 'sandbox_unavailable'
  | 'runner_start_failed'
  | 'already_ran'
  | 'memory_lease_held'
  | 'memory_conflict'
  | 'memory_invalid'
  | 'timeout'
  | 'canceled'
  | 'budget_exceeded'
  | 'max_turns'
  | 'runner_crashed'
  | 'sdk_error'
  | 'no_message'
  | 'invalid_message'
  | 'emit_refused'
  | 'model_busy'
  | 'tool_cap'
  | 'gate_closed'
  | 'publish_failed';

export type Certainty = 'did_not_run' | 'ran' | 'indeterminate';

interface Spec {
  readonly terminal: boolean;
  readonly certainty: Certainty;
  readonly code: ProblemCode;
}

export const FAILURES: Readonly<Record<FailureKind, Spec>> = {
  sandbox_unavailable: { terminal: false, certainty: 'did_not_run', code: 'platform_error' },
  runner_start_failed: { terminal: false, certainty: 'did_not_run', code: 'platform_error' },
  memory_lease_held: { terminal: false, certainty: 'did_not_run', code: 'platform_error' },
  already_ran: { terminal: true, certainty: 'indeterminate', code: 'platform_error' },
  memory_conflict: { terminal: true, certainty: 'ran', code: 'platform_error' },
  memory_invalid: { terminal: true, certainty: 'ran', code: 'internal' },
  timeout: { terminal: true, certainty: 'ran', code: 'timeout' },
  canceled: { terminal: true, certainty: 'ran', code: 'canceled' },
  budget_exceeded: { terminal: true, certainty: 'ran', code: 'budget_exceeded' },
  max_turns: { terminal: true, certainty: 'ran', code: 'internal' },
  runner_crashed: { terminal: true, certainty: 'indeterminate', code: 'platform_error' },
  sdk_error: { terminal: true, certainty: 'indeterminate', code: 'platform_error' },
  no_message: { terminal: true, certainty: 'ran', code: 'internal' },
  invalid_message: { terminal: true, certainty: 'ran', code: 'internal' },
  emit_refused: { terminal: true, certainty: 'ran', code: 'internal' },
  model_busy: { terminal: false, certainty: 'ran', code: 'platform_error' },
  tool_cap: { terminal: true, certainty: 'ran', code: 'budget_exceeded' },
  gate_closed: { terminal: true, certainty: 'did_not_run', code: 'internal' },
  publish_failed: { terminal: true, certainty: 'indeterminate', code: 'platform_error' },
};

export class TurnFailure extends Error {
  readonly kind: FailureKind;
  readonly terminal: boolean;
  readonly certainty: Certainty;
  readonly code: ProblemCode;

  constructor(kind: FailureKind, message?: string) {
    super(message ?? kind);
    this.kind = kind;
    const s = FAILURES[kind];
    this.terminal = s.terminal;
    this.certainty = s.certainty;
    this.code = s.code;
  }

  get retryable(): boolean {
    return !this.terminal && this.certainty === 'did_not_run';
  }
}

export const isTurnFailure = (e: unknown): e is TurnFailure => e instanceof TurnFailure;
