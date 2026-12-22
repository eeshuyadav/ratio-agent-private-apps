export const CONTRACT_VERSION = '2.0.0';

export const APP_ID = /^[a-z0-9][a-z0-9_-]{2,63}$/;
export const SAFE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const OUT_ID = /^[A-Za-z0-9._:-]{1,128}$/;
export const WIRE_ID = /^[\x21-\x7e]{1,128}$/;
export const HASH_HEX = /^[0-9a-f]{64}$/;
export const SEMVER = /^(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})\.(0|[1-9][0-9]{0,5})$/;
export const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
export const PLAN_SCOPE = /^(read|write)_[a-z][a-z0-9_]{1,62}$/;
export const ACCEPTANCE_ID = /^AC[1-9][0-9]?$/;
export const KIT_VERSION = /^[A-Za-z0-9][A-Za-z0-9.+_-]{0,63}$/;

export const isSafeId = (v: unknown): v is string => typeof v === 'string' && SAFE_ID.test(v) && !v.includes('..');
export const isHash = (v: unknown): v is string => typeof v === 'string' && HASH_HEX.test(v);
export const isSemver = (v: unknown): v is string => typeof v === 'string' && SEMVER.test(v);
export const isPlanScope = (v: unknown): v is PlanScope => typeof v === 'string' && PLAN_SCOPE.test(v);

export type PlanScope = `read_${string}` | `write_${string}`;

export function compareSemver(a: string, b: string): number {
  if (!isSemver(a) || !isSemver(b)) throw new Error('compareSemver needs MAJOR.MINOR.PATCH versions');
  const x = a.split('.').map(Number);
  const y = b.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
