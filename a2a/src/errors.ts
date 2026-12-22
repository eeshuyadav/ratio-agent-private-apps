export const APP_ERROR = -32050;

export type ErrorCode =
  | 'parse_error'
  | 'invalid_envelope'
  | 'method_not_found'
  | 'invalid_request'
  | 'payload_too_large'
  | 'text_too_long'
  | 'typed_part_required'
  | 'version_not_supported'
  | 'unauthorized'
  | 'forbidden'
  | 'idempotency_conflict'
  | 'in_progress'
  | 'not_found'
  | 'not_cancelable'
  | 'task_ended'
  | 'push_unsupported'
  | 'app_not_found'
  | 'app_busy'
  | 'question_closed'
  | 'stale_question'
  | 'invalid_option'
  | 'card_closed'
  | 'approval_signature_required'
  | 'approval_invalid'
  | 'hash_mismatch'
  | 'rate_limited'
  | 'too_many_streams'
  | 'unavailable'
  | 'internal';

export type ForbiddenReason = 'scope' | 'merchant' | 'store_unavailable';

interface Row {
  readonly rpc: number;
  readonly http: number;
  readonly retryable: boolean;
  readonly message: string;
  readonly retryAfterSeconds?: number;
}

export const ERROR_MAP: Readonly<Record<ErrorCode, Row>> = {
  parse_error: { rpc: -32700, http: 200, retryable: false, message: 'Parse error' },
  invalid_envelope: { rpc: -32600, http: 200, retryable: false, message: 'Invalid JSON-RPC envelope' },
  method_not_found: { rpc: -32601, http: 200, retryable: false, message: 'Method not found' },
  invalid_request: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The request does not match the contract' },
  payload_too_large: { rpc: -32600, http: 413, retryable: false, message: 'Request body is over 1 MiB' },
  text_too_long: { rpc: APP_ERROR, http: 200, retryable: false, message: 'Text is over 4000 characters' },
  typed_part_required: { rpc: APP_ERROR, http: 200, retryable: false, message: 'This message needs a typed data part' },
  version_not_supported: { rpc: -32009, http: 200, retryable: false, message: 'A2A-Version must be 1.0' },
  unauthorized: { rpc: APP_ERROR, http: 401, retryable: false, message: 'A valid bearer token is required' },
  forbidden: { rpc: APP_ERROR, http: 403, retryable: false, message: 'Not allowed' },
  idempotency_conflict: { rpc: APP_ERROR, http: 200, retryable: false, message: 'messageId was already used with a different body' },
  in_progress: { rpc: APP_ERROR, http: 200, retryable: true, message: 'A send with this messageId is still in progress', retryAfterSeconds: 2 },
  not_found: { rpc: -32001, http: 200, retryable: false, message: 'Task not found' },
  not_cancelable: { rpc: -32002, http: 200, retryable: false, message: 'Task is already terminal' },
  task_ended: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The task has ended and takes no more messages' },
  push_unsupported: { rpc: -32003, http: 200, retryable: false, message: 'Push notifications are not supported' },
  app_not_found: { rpc: APP_ERROR, http: 200, retryable: false, message: 'No such app for this store' },
  app_busy: { rpc: APP_ERROR, http: 200, retryable: false, message: 'This app already has an open task' },
  question_closed: { rpc: APP_ERROR, http: 200, retryable: false, message: 'There is no open question' },
  stale_question: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The answer names a question that is not the open one' },
  invalid_option: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The answer names options the question does not offer' },
  card_closed: { rpc: APP_ERROR, http: 200, retryable: false, message: 'There is no open card with that id' },
  approval_signature_required: { rpc: APP_ERROR, http: 200, retryable: false, message: 'Approval needs a signed approval part from the dashboard' },
  approval_invalid: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The approval signature does not verify' },
  hash_mismatch: { rpc: APP_ERROR, http: 200, retryable: false, message: 'The approval hash does not match the open card' },
  rate_limited: { rpc: APP_ERROR, http: 429, retryable: true, message: 'Too many requests for this store', retryAfterSeconds: 60 },
  too_many_streams: { rpc: APP_ERROR, http: 429, retryable: true, message: 'Too many open streams for this app', retryAfterSeconds: 5 },
  unavailable: { rpc: APP_ERROR, http: 503, retryable: true, message: 'The service is unavailable', retryAfterSeconds: 5 },
  internal: { rpc: -32603, http: 500, retryable: true, message: 'Internal error' },
};

export interface ErrorOptions {
  readonly reason?: string;
  readonly taskId?: string;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;
}

export class A2aError extends Error {
  readonly code: ErrorCode;
  readonly reason?: string;
  readonly taskId?: string;
  readonly detail?: string;
  readonly retryAfterSeconds?: number;

  constructor(code: ErrorCode, opts: ErrorOptions = {}) {
    super(ERROR_MAP[code].message);
    this.code = code;
    this.reason = opts.reason;
    this.taskId = opts.taskId;
    this.detail = opts.detail;
    this.retryAfterSeconds = opts.retryAfterSeconds ?? ERROR_MAP[code].retryAfterSeconds;
  }

  get http(): number {
    return ERROR_MAP[this.code].http;
  }

  toRpc(): { code: number; message: string; data: Record<string, unknown> } {
    const row = ERROR_MAP[this.code];
    const data: Record<string, unknown> = { code: this.code };
    if (this.reason) data.reason = this.reason;
    data.retryable = row.retryable;
    if (this.retryAfterSeconds !== undefined) data.retryAfterSeconds = this.retryAfterSeconds;
    if (this.taskId) data.taskId = this.taskId;
    return { code: row.rpc, message: row.message, data };
  }
}

export const fail = (code: ErrorCode, opts?: ErrorOptions): never => {
  throw new A2aError(code, opts);
};
