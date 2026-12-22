import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { AppRecord, Artifact, Message, StreamEvent, TaskRecord, TaskState } from './types.ts';

export type IdempotencyState = 'pending' | 'sent';

export interface IdempotencyRecord {
  readonly hash: string;
  readonly taskId: string;
  readonly createdAt: number;
  readonly state?: IdempotencyState;
  readonly answer?: string | null;
}

export type ClaimResult = { readonly claimed: true } | { readonly claimed: false; readonly existing: IdempotencyRecord };

export interface StoredEvent {
  readonly seq: number;
  readonly event: StreamEvent;
}

export interface TokenRecord {
  readonly clientId: string;
  readonly storeId: string;
  readonly userId: string;
  readonly mid: string | null;
  readonly scopes: readonly string[];
  readonly expiresAt: number;
}

export interface TaskQuery {
  readonly storeId: string;
  readonly contextId?: string;
  readonly state?: TaskState;
  readonly updatedAfter?: number;
  readonly offset: number;
  readonly limit: number;
}

export interface Repository {
  tx<T>(fn: () => Promise<T>): Promise<T>;
  getApp(appId: string): Promise<AppRecord | null>;
  putApp(app: AppRecord): Promise<void>;
  getTask(id: string): Promise<TaskRecord | null>;
  putTask(task: TaskRecord): Promise<void>;
  openTaskForApp(appId: string): Promise<TaskRecord | null>;
  listTasks(q: TaskQuery): Promise<{ tasks: TaskRecord[]; total: number }>;
  waitingSince(before: number): Promise<TaskRecord[]>;
  putArtifact(taskId: string, artifact: Artifact): Promise<void>;
  artifacts(taskId: string): Promise<Artifact[]>;
  appendEvent(taskId: string, at: number, event: StreamEvent): Promise<number>;
  lastSeq(taskId: string): Promise<number>;
  events(taskId: string, afterSeq: number, limit?: number): Promise<StoredEvent[]>;
  appendMessage(taskId: string, message: Message): Promise<void>;
  messages(taskId: string): Promise<Message[]>;
  getIdempotency(clientId: string, storeId: string, messageId: string): Promise<IdempotencyRecord | null>;
  putIdempotency(clientId: string, storeId: string, messageId: string, rec: IdempotencyRecord): Promise<void>;
  claimIdempotency(clientId: string, storeId: string, messageId: string, hash: string, now: number, staleBefore: number, expiredBefore: number): Promise<ClaimResult>;
  releaseIdempotency(clientId: string, storeId: string, messageId: string, claimedAt: number): Promise<void>;
  putToken(hash: string, rec: TokenRecord): Promise<void>;
  getToken(hash: string): Promise<TokenRecord | null>;
  useJti(clientId: string, jti: string, exp: number, now: number): Promise<boolean>;
  readMemory(appId: string, name: string): Promise<string | null>;
  writeMemory(appId: string, name: string, content: string, at: number): Promise<void>;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS apps (
  app_id TEXT PRIMARY KEY, store_id TEXT NOT NULL, mid TEXT, created_at INTEGER NOT NULL, published_version TEXT
);
CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, app_id TEXT NOT NULL, store_id TEXT NOT NULL, state TEXT NOT NULL,
  paused INTEGER NOT NULL, state_since INTEGER NOT NULL, updated_at INTEGER NOT NULL, json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tasks_store ON tasks (store_id, updated_at);
CREATE INDEX IF NOT EXISTS tasks_app ON tasks (app_id, state);
CREATE TABLE IF NOT EXISTS artifacts (
  task_id TEXT NOT NULL, artifact_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (task_id, artifact_id)
);
CREATE TABLE IF NOT EXISTS events (
  task_id TEXT NOT NULL, seq INTEGER NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (task_id, seq)
);
CREATE TABLE IF NOT EXISTS messages (
  task_id TEXT NOT NULL, seq INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (task_id, seq)
);
CREATE TABLE IF NOT EXISTS idempotency (
  client_id TEXT NOT NULL, store_id TEXT NOT NULL, message_id TEXT NOT NULL, hash TEXT NOT NULL, task_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, state TEXT NOT NULL DEFAULT 'sent', answer TEXT, PRIMARY KEY (client_id, store_id, message_id)
);
CREATE TABLE IF NOT EXISTS tokens (
  hash TEXT PRIMARY KEY, json TEXT NOT NULL, expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS jtis (
  client_id TEXT NOT NULL, jti TEXT NOT NULL, exp INTEGER NOT NULL, PRIMARY KEY (client_id, jti)
);
CREATE TABLE IF NOT EXISTS app_memory (
  app_id TEXT NOT NULL, name TEXT NOT NULL, content TEXT NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (app_id, name)
);
`;

type Row = Record<string, unknown>;
const JTI_PURGE_MARGIN_S = 120;
const TERMINAL_SQL = `('TASK_STATE_COMPLETED','TASK_STATE_FAILED','TASK_STATE_CANCELED','TASK_STATE_REJECTED')`;

export class SqliteRepository implements Repository {
  private readonly db: DatabaseSync;
  private depth = 0;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL; PRAGMA busy_timeout = 5000;');
    this.db.exec(SCHEMA);
    const cols = (this.db.prepare('PRAGMA table_info(idempotency)').all() as Row[]).map((r) => String(r.name));
    if (!cols.includes('state')) this.db.exec("ALTER TABLE idempotency ADD COLUMN state TEXT NOT NULL DEFAULT 'sent'");
    if (!cols.includes('answer')) this.db.exec('ALTER TABLE idempotency ADD COLUMN answer TEXT');
  }

  async tx<T>(fn: () => Promise<T>): Promise<T> {
    if (this.depth > 0) return fn();
    this.depth++;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = await fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    } finally {
      this.depth--;
    }
  }

  async getApp(appId: string): Promise<AppRecord | null> {
    const r = this.db.prepare('SELECT * FROM apps WHERE app_id = ?').get(appId) as Row | undefined;
    if (!r) return null;
    return { appId: String(r.app_id), storeId: String(r.store_id), mid: (r.mid as string | null) ?? null, createdAt: Number(r.created_at), publishedVersion: (r.published_version as string | null) ?? null };
  }

  async putApp(a: AppRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO apps (app_id, store_id, mid, created_at, published_version) VALUES (?, ?, ?, ?, ?) ON CONFLICT (app_id) DO UPDATE SET published_version = excluded.published_version, mid = excluded.mid')
      .run(a.appId, a.storeId, a.mid, a.createdAt, a.publishedVersion);
  }

  async getTask(id: string): Promise<TaskRecord | null> {
    const r = this.db.prepare('SELECT json FROM tasks WHERE id = ?').get(id) as Row | undefined;
    return r ? (JSON.parse(String(r.json)) as TaskRecord) : null;
  }

  async putTask(t: TaskRecord): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO tasks (id, app_id, store_id, state, paused, state_since, updated_at, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO UPDATE SET state = excluded.state, paused = excluded.paused, state_since = excluded.state_since, updated_at = excluded.updated_at, json = excluded.json',
      )
      .run(t.id, t.appId, t.storeId, t.state, t.paused ? 1 : 0, t.stateSince, t.updatedAt, JSON.stringify(t));
  }

  async openTaskForApp(appId: string): Promise<TaskRecord | null> {
    const r = this.db.prepare(`SELECT json FROM tasks WHERE app_id = ? AND state NOT IN ${TERMINAL_SQL} LIMIT 1`).get(appId) as Row | undefined;
    return r ? (JSON.parse(String(r.json)) as TaskRecord) : null;
  }

  async listTasks(q: TaskQuery): Promise<{ tasks: TaskRecord[]; total: number }> {
    const where = ['store_id = ?'];
    const args: (string | number)[] = [q.storeId];
    if (q.contextId !== undefined) {
      where.push('app_id = ?');
      args.push(q.contextId);
    }
    if (q.state !== undefined) {
      where.push('state = ?');
      args.push(q.state);
    }
    if (q.updatedAfter !== undefined) {
      where.push('updated_at > ?');
      args.push(q.updatedAfter);
    }
    const clause = where.join(' AND ');
    const total = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM tasks WHERE ${clause}`).get(...args) as Row).n);
    const rows = this.db.prepare(`SELECT json FROM tasks WHERE ${clause} ORDER BY updated_at DESC, id ASC LIMIT ? OFFSET ?`).all(...args, q.limit, q.offset) as Row[];
    return { tasks: rows.map((r) => JSON.parse(String(r.json)) as TaskRecord), total };
  }

  async waitingSince(before: number): Promise<TaskRecord[]> {
    const rows = this.db.prepare(`SELECT json FROM tasks WHERE state = 'TASK_STATE_INPUT_REQUIRED' AND paused = 0 AND state_since <= ?`).all(before) as Row[];
    return rows.map((r) => JSON.parse(String(r.json)) as TaskRecord);
  }

  async putArtifact(taskId: string, a: Artifact): Promise<void> {
    const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM artifacts WHERE task_id = ?').get(taskId) as Row).n);
    this.db
      .prepare('INSERT INTO artifacts (task_id, artifact_id, seq, json) VALUES (?, ?, ?, ?) ON CONFLICT (task_id, artifact_id) DO UPDATE SET json = excluded.json')
      .run(taskId, a.artifactId, seq, JSON.stringify(a));
  }

  async artifacts(taskId: string): Promise<Artifact[]> {
    const rows = this.db.prepare('SELECT json FROM artifacts WHERE task_id = ? ORDER BY seq').all(taskId) as Row[];
    return rows.map((r) => JSON.parse(String(r.json)) as Artifact);
  }

  async appendEvent(taskId: string, at: number, ev: StreamEvent): Promise<number> {
    const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events WHERE task_id = ?').get(taskId) as Row).n);
    this.db.prepare('INSERT INTO events (task_id, seq, at, json) VALUES (?, ?, ?, ?)').run(taskId, seq, at, JSON.stringify(ev));
    return seq;
  }

  async lastSeq(taskId: string): Promise<number> {
    return Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) AS n FROM events WHERE task_id = ?').get(taskId) as Row).n);
  }

  async events(taskId: string, afterSeq: number, limit = 1000): Promise<StoredEvent[]> {
    const rows = this.db.prepare('SELECT seq, json FROM events WHERE task_id = ? AND seq > ? ORDER BY seq LIMIT ?').all(taskId, afterSeq, limit) as Row[];
    return rows.map((r) => ({ seq: Number(r.seq), event: JSON.parse(String(r.json)) as StreamEvent }));
  }

  async appendMessage(taskId: string, m: Message): Promise<void> {
    const seq = Number((this.db.prepare('SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM messages WHERE task_id = ?').get(taskId) as Row).n);
    this.db.prepare('INSERT INTO messages (task_id, seq, json) VALUES (?, ?, ?)').run(taskId, seq, JSON.stringify(m));
  }

  async messages(taskId: string): Promise<Message[]> {
    const rows = this.db.prepare('SELECT json FROM messages WHERE task_id = ? ORDER BY seq').all(taskId) as Row[];
    return rows.map((r) => JSON.parse(String(r.json)) as Message);
  }

  async getIdempotency(clientId: string, storeId: string, messageId: string): Promise<IdempotencyRecord | null> {
    const r = this.db.prepare('SELECT hash, task_id, created_at, state, answer FROM idempotency WHERE client_id = ? AND store_id = ? AND message_id = ?').get(clientId, storeId, messageId) as Row | undefined;
    return r ? { hash: String(r.hash), taskId: String(r.task_id), createdAt: Number(r.created_at), state: r.state === 'pending' ? 'pending' : 'sent', answer: (r.answer as string | null) ?? null } : null;
  }

  async putIdempotency(clientId: string, storeId: string, messageId: string, rec: IdempotencyRecord): Promise<void> {
    this.db
      .prepare(
        'INSERT INTO idempotency (client_id, store_id, message_id, hash, task_id, created_at, state, answer) VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT DO UPDATE SET hash = excluded.hash, task_id = excluded.task_id, created_at = excluded.created_at, state = excluded.state, answer = excluded.answer',
      )
      .run(clientId, storeId, messageId, rec.hash, rec.taskId, rec.createdAt, rec.state ?? 'sent', rec.answer ?? null);
  }

  async claimIdempotency(clientId: string, storeId: string, messageId: string, hash: string, now: number, staleBefore: number, expiredBefore: number): Promise<ClaimResult> {
    const existing = await this.getIdempotency(clientId, storeId, messageId);
    const free = !existing || existing.createdAt < expiredBefore || (existing.state === 'pending' && existing.createdAt < staleBefore && existing.hash === hash);
    if (!free) return { claimed: false, existing };
    await this.putIdempotency(clientId, storeId, messageId, { hash, taskId: '', createdAt: now, state: 'pending', answer: null });
    return { claimed: true };
  }

  async releaseIdempotency(clientId: string, storeId: string, messageId: string, claimedAt: number): Promise<void> {
    this.db.prepare("DELETE FROM idempotency WHERE client_id = ? AND store_id = ? AND message_id = ? AND state = 'pending' AND created_at = ?").run(clientId, storeId, messageId, claimedAt);
  }

  async putToken(hash: string, rec: TokenRecord): Promise<void> {
    this.db.prepare('INSERT INTO tokens (hash, json, expires_at) VALUES (?, ?, ?)').run(hash, JSON.stringify(rec), rec.expiresAt);
  }

  async getToken(hash: string): Promise<TokenRecord | null> {
    const r = this.db.prepare('SELECT json FROM tokens WHERE hash = ?').get(hash) as Row | undefined;
    return r ? (JSON.parse(String(r.json)) as TokenRecord) : null;
  }

  async useJti(clientId: string, jti: string, exp: number, now: number): Promise<boolean> {
    this.db.prepare('DELETE FROM jtis WHERE exp <= ?').run(Math.floor(now / 1000) - JTI_PURGE_MARGIN_S);
    this.db.prepare('DELETE FROM tokens WHERE expires_at <= ?').run(now);
    const r = this.db.prepare('INSERT INTO jtis (client_id, jti, exp) VALUES (?, ?, ?) ON CONFLICT DO NOTHING').run(clientId, jti, exp);
    return Number(r.changes) === 1;
  }

  async readMemory(appId: string, name: string): Promise<string | null> {
    const r = this.db.prepare('SELECT content FROM app_memory WHERE app_id = ? AND name = ?').get(appId, name) as Row | undefined;
    return r ? String(r.content) : null;
  }

  async writeMemory(appId: string, name: string, content: string, at: number): Promise<void> {
    this.db
      .prepare('INSERT INTO app_memory (app_id, name, content, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT (app_id, name) DO UPDATE SET content = excluded.content, updated_at = excluded.updated_at')
      .run(appId, name, content, at);
  }

  close(): void {
    this.db.close();
  }
}
