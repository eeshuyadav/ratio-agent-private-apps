import { APP_ID, ISO_UTC, isSafeId, SEMVER } from './ids.ts';

export const ALERT_SEVERITIES = ['info', 'warning', 'critical'] as const;
export type AlertSeverity = (typeof ALERT_SEVERITIES)[number];

export const ALERT_CODES = ['handler_errors', 'rate_limited', 'timeout', 'crash', 'quota', 'other'] as const;
export type AlertCode = (typeof ALERT_CODES)[number];

export interface RuntimeAlert {
  readonly kind: 'runtime_alert';
  readonly alertId: string;
  readonly appId: string;
  readonly version: string;
  readonly severity: AlertSeverity;
  readonly code: AlertCode;
  readonly message: string;
  readonly at: string;
  readonly details?: Readonly<Record<string, unknown>>;
}

export interface InstallError {
  readonly code: string;
  readonly message: string;
}

export interface InstallResult {
  readonly kind: 'install_result';
  readonly installId: string;
  readonly appId: string;
  readonly storeId: string;
  readonly version: string;
  readonly ok: boolean;
  readonly error?: InstallError;
  readonly at: string;
}

export type BackendEvent = RuntimeAlert | InstallResult;
export type BackendEventKind = BackendEvent['kind'];
export const BACKEND_EVENT_KINDS: readonly BackendEventKind[] = ['runtime_alert', 'install_result'];

export const EVENT_DETAILS_MAX_BYTES = 4096;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function only(o: Rec, keys: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!keys.includes(k)) throw new Error(`unknown field ${k} in ${where}`);
}

function safeId(v: unknown, name: string): string {
  if (!isSafeId(v)) throw new Error(`${name} must be an id of A-Za-z0-9._:- up to 128 characters`);
  return v;
}

function message(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.trim() === '' || [...v].length > 500) throw new Error(`${name} must be 1 to 500 characters`);
  return v;
}

function common(o: Rec): { appId: string; version: string; at: string } {
  if (typeof o.appId !== 'string' || !APP_ID.test(o.appId)) throw new Error('appId is not a valid app id');
  if (typeof o.version !== 'string' || !SEMVER.test(o.version)) throw new Error('version must be MAJOR.MINOR.PATCH');
  if (typeof o.at !== 'string' || !ISO_UTC.test(o.at) || Number.isNaN(Date.parse(o.at))) throw new Error('at must be an ISO UTC time');
  return { appId: o.appId, version: o.version, at: o.at };
}

export function validateBackendEvent(raw: unknown): BackendEvent {
  if (!isRec(raw)) throw new Error('a backend event must be an object');
  if (raw.kind === 'runtime_alert') {
    only(raw, ['kind', 'alertId', 'appId', 'version', 'severity', 'code', 'message', 'at', 'details'], 'runtime_alert');
    const c = common(raw);
    if (!ALERT_SEVERITIES.includes(raw.severity as AlertSeverity)) throw new Error(`severity must be one of ${ALERT_SEVERITIES.join(', ')}`);
    if (!ALERT_CODES.includes(raw.code as AlertCode)) throw new Error(`code must be one of ${ALERT_CODES.join(', ')}`);
    if (raw.details !== undefined && (!isRec(raw.details) || JSON.stringify(raw.details).length > EVENT_DETAILS_MAX_BYTES)) throw new Error('details must be an object of at most 4 KiB');
    return {
      kind: 'runtime_alert',
      alertId: safeId(raw.alertId, 'alertId'),
      appId: c.appId,
      version: c.version,
      severity: raw.severity as AlertSeverity,
      code: raw.code as AlertCode,
      message: message(raw.message, 'message'),
      at: c.at,
      ...(raw.details === undefined ? {} : { details: raw.details as Rec }),
    };
  }
  if (raw.kind === 'install_result') {
    only(raw, ['kind', 'installId', 'appId', 'storeId', 'version', 'ok', 'error', 'at'], 'install_result');
    const c = common(raw);
    if (typeof raw.ok !== 'boolean') throw new Error('ok must be a boolean');
    let error: InstallError | undefined;
    if (raw.error !== undefined) {
      if (!isRec(raw.error)) throw new Error('error must be an object');
      only(raw.error, ['code', 'message'], 'error');
      error = { code: safeId(raw.error.code, 'error.code'), message: message(raw.error.message, 'error.message') };
    }
    if (raw.ok && error) throw new Error('a successful install has no error');
    if (!raw.ok && !error) throw new Error('a failed install needs an error');
    return {
      kind: 'install_result',
      installId: safeId(raw.installId, 'installId'),
      appId: c.appId,
      storeId: safeId(raw.storeId, 'storeId'),
      version: c.version,
      ok: raw.ok,
      ...(error ? { error } : {}),
      at: c.at,
    };
  }
  throw new Error(`kind must be one of ${BACKEND_EVENT_KINDS.join(', ')}`);
}
