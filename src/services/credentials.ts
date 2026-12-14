import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { cfg } from '../config.ts';
import { db } from '../db.ts';

function key(): Buffer {
  if (!cfg.masterKey) throw new Error('CP_MASTER_KEY is not set');
  const k = Buffer.from(cfg.masterKey, 'base64');
  if (k.length !== 32) throw new Error('CP_MASTER_KEY must be 32 bytes, base64');
  return k;
}

export function encrypt(plain: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv('aes-256-gcm', key(), iv);
  const body = Buffer.concat([c.update(plain, 'utf8'), c.final()]);
  return Buffer.concat([iv, c.getAuthTag(), body]).toString('base64');
}

export function decrypt(enc: string): string {
  const b = Buffer.from(enc, 'base64');
  const d = createDecipheriv('aes-256-gcm', key(), b.subarray(0, 12));
  d.setAuthTag(b.subarray(12, 28));
  return Buffer.concat([d.update(b.subarray(28)), d.final()]).toString('utf8');
}

export function putSecret(projectId: string, name: string, value: string): void {
  db.prepare(
    'INSERT INTO secrets (project_id, name, value_enc) VALUES (?, ?, ?) ON CONFLICT(project_id, name) DO UPDATE SET value_enc = excluded.value_enc',
  ).run(projectId, name, encrypt(value));
}

export function getSecret(projectId: string, name: string): string | undefined {
  const row = db.prepare('SELECT value_enc FROM secrets WHERE project_id = ? AND name = ?').get(projectId, name) as
    | { value_enc: string }
    | undefined;
  return row ? decrypt(row.value_enc) : undefined;
}

export function secretNames(projectId: string): string[] {
  return (db.prepare('SELECT name FROM secrets WHERE project_id = ?').all(projectId) as { name: string }[]).map(
    (r) => r.name,
  );
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex');

export function issueSessionToken(projectId: string): string {
  const token = `cps_${randomBytes(24).toString('hex')}`;
  db.prepare('DELETE FROM session_tokens WHERE expires_at < ?').run(Date.now());
  db.prepare('INSERT INTO session_tokens (token_hash, project_id, expires_at) VALUES (?, ?, ?)').run(
    hash(token),
    projectId,
    Date.now() + cfg.sessionTokenMinutes * 60_000,
  );
  return token;
}

export function verifySessionToken(token: string | undefined): string | null {
  if (!token) return null;
  const row = db.prepare('SELECT project_id, expires_at FROM session_tokens WHERE token_hash = ?').get(hash(token)) as
    | { project_id: string; expires_at: number }
    | undefined;
  return row && row.expires_at > Date.now() ? row.project_id : null;
}

export function revokeSessionTokens(projectId: string): void {
  db.prepare('DELETE FROM session_tokens WHERE project_id = ?').run(projectId);
}
