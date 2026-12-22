export type MemoryErrorCode =
  | 'invalid_app_id'
  | 'invalid_turn_id'
  | 'invalid_path'
  | 'invalid_input'
  | 'invalid_state'
  | 'not_found'
  | 'already_exists'
  | 'lease_held'
  | 'lease_lost'
  | 'conflict'
  | 'too_large'
  | 'append_only_violation';

export class MemoryError extends Error {
  readonly code: MemoryErrorCode;
  readonly details?: Record<string, unknown>;
  constructor(code: MemoryErrorCode, message: string, details?: Record<string, unknown>) {
    super(message);
    this.name = 'MemoryError';
    this.code = code;
    this.details = details;
  }
}

export class PreconditionFailed extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`precondition failed for ${key}`);
    this.name = 'PreconditionFailed';
    this.key = key;
  }
}
