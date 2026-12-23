import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type { TurnTrace } from './trace.ts';

export type SessionEntry = Record<string, unknown>;
export type AppendOutcome = 'inserted' | 'duplicate' | 'conflict';
export type AttemptOutcome = 'running' | 'ok' | 'failed' | 'indeterminate' | 'not_started' | 'busy';

export interface SessionKeyRef {
  readonly appId: string;
  readonly sessionId: string;
  readonly subpath: string | null;
}

export interface AppendRef extends SessionKeyRef {
  readonly projectKey: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly appendId: string;
  readonly appendSeq: number;
}

export interface AttemptRecord {
  readonly turnId: string;
  readonly attempt: number;
  readonly appId: string;
  readonly taskId: string;
  readonly outcome: AttemptOutcome;
  readonly startedAt: number;
  readonly finishedAt: number | null;
}

export interface PendingAction {
  readonly id: string;
  readonly appId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly kind: string;
  readonly detail: Readonly<Record<string, unknown>>;
  readonly createdAt: number;
}

export interface SandboxRecord {
  readonly appId: string;
  readonly sandboxId: string;
  readonly state: 'running' | 'paused' | 'killed';
  readonly lastUsedAt: number;
  readonly kitVersion?: string | null;
}

export interface Spend {
  readonly usd: number;
  readonly tokens: number;
  readonly toolCalls: number;
  readonly activeMs: number;
  readonly grants: number;
}

export interface SpendDelta {
  readonly usd: number;
  readonly tokens: number;
  readonly toolCalls: number;
  readonly activeMs: number;
}

export interface FrozenBuild {
  readonly appId: string;
  readonly version: string;
  readonly versionHash: string;
  readonly planHash: string;
  readonly bundleSha256: string;
  readonly manifestSha256: string;
  readonly files: number;
  readonly path: string;
  readonly sandboxId: string;
  readonly frozenAt: number;
  readonly goesLive?: readonly string[];
}

export interface PlanRecord {
  readonly appId: string;
  readonly planHash: string;
  readonly title: string;
  readonly scopes: readonly string[];
}

export interface SessionRepository {
  loadSession(k: SessionKeyRef): Promise<SessionEntry[] | null>;
  appendSession(a: AppendRef, entries: readonly SessionEntry[]): Promise<AppendOutcome>;
  closeSession(k: { appId: string; sessionId: string; turnId: string; attempt: number }, expected: number): Promise<{ complete: boolean; missing: number[] }>;
  hasSession(appId: string, sessionId: string): Promise<boolean>;
}

export interface BuilderRepository extends SessionRepository {
  claimAttempt(r: { turnId: string; attempt: number; appId: string; taskId: string; at: number }): Promise<boolean>;
  finishAttempt(turnId: string, attempt: number, outcome: AttemptOutcome, at: number): Promise<void>;
  getAttempt(turnId: string, attempt: number): Promise<AttemptRecord | null>;
  attempts(turnId: string): Promise<AttemptRecord[]>;
  addSpend(taskId: string, d: SpendDelta): Promise<Spend>;
  turnCost(sessionId: string, sessionTotalUsd: number): Promise<number>;
  grantLimit(taskId: string): Promise<Spend>;
  spend(taskId: string): Promise<Spend>;
  putFrozen(f: FrozenBuild): Promise<void>;
  getFrozen(appId: string, version: string): Promise<FrozenBuild | null>;
  putPlan(p: PlanRecord): Promise<void>;
  getPlan(appId: string, planHash: string): Promise<PlanRecord | null>;
  putTrace(t: TurnTrace): Promise<void>;
  getTrace(turnId: string, attempt: number): Promise<TurnTrace | null>;
  traces(appId: string, limit?: number): Promise<TurnTrace[]>;
  addPendingAction(a: PendingAction): Promise<void>;
  pendingActions(appId: string): Promise<PendingAction[]>;
  getSandbox(appId: string): Promise<SandboxRecord | null>;
  putSandbox(r: SandboxRecord): Promise<void>;
  close(): void;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS session_appends (
  app_id TEXT NOT NULL, session_id TEXT NOT NULL, subpath TEXT NOT NULL, turn_id TEXT NOT NULL, attempt INTEGER NOT NULL,
  append_seq INTEGER NOT NULL, append_id TEXT NOT NULL, project_key TEXT NOT NULL, count INTEGER NOT NULL, created_at INTEGER NOT NULL,
  PRIMARY KEY (app_id, session_id, subpath, turn_id, attempt, append_seq)
);
CREATE TABLE IF NOT EXISTS session_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT, app_id TEXT NOT NULL, session_id TEXT NOT NULL, subpath TEXT NOT NULL,
  turn_id TEXT NOT NULL, attempt INTEGER NOT NULL, append_seq INTEGER NOT NULL, idx INTEGER NOT NULL, json TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS session_entries_key ON session_entries (app_id, session_id, subpath, id);
CREATE TABLE IF NOT EXISTS attempts (
  turn_id TEXT NOT NULL, attempt INTEGER NOT NULL, app_id TEXT NOT NULL, task_id TEXT NOT NULL, outcome TEXT NOT NULL,
  started_at INTEGER NOT NULL, finished_at INTEGER, PRIMARY KEY (turn_id, attempt)
);
CREATE TABLE IF NOT EXISTS spend (task_id TEXT PRIMARY KEY, usd REAL NOT NULL, tokens INTEGER NOT NULL, tool_calls INTEGER NOT NULL DEFAULT 0, active_ms INTEGER NOT NULL DEFAULT 0, grants INTEGER NOT NULL DEFAULT 0);
CREATE TABLE IF NOT EXISTS session_cost (session_id TEXT PRIMARY KEY, total_usd REAL NOT NULL);
CREATE TABLE IF NOT EXISTS frozen (app_id TEXT NOT NULL, version TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (app_id, version));
CREATE TABLE IF NOT EXISTS plans (app_id TEXT NOT NULL, plan_hash TEXT NOT NULL, json TEXT NOT NULL, PRIMARY KEY (app_id, plan_hash));
CREATE TABLE IF NOT EXISTS traces (turn_id TEXT NOT NULL, attempt INTEGER NOT NULL, app_id TEXT NOT NULL, at INTEGER NOT NULL, json TEXT NOT NULL, PRIMARY KEY (turn_id, attempt));
CREATE INDEX IF NOT EXISTS traces_app ON traces (app_id, at);
CREATE TABLE IF NOT EXISTS pending_actions (id TEXT PRIMARY KEY, app_id TEXT NOT NULL, created_at INTEGER NOT NULL, json TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS sandboxes (app_id TEXT PRIMARY KEY, sandbox_id TEXT NOT NULL, state TEXT NOT NULL, last_used_at INTEGER NOT NULL);
`;

type Row = Record<string, unknown>;

export class SqliteBuilderRepository implements BuilderRepository {
  private readonly db: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec(SCHEMA);
    const cols = this.db.prepare('PRAGMA table_info(sandboxes)').all() as Row[];
    if (!cols.some((c) => c.name === 'kit_version')) this.db.exec('ALTER TABLE sandboxes ADD COLUMN kit_version TEXT');
  }

  private tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  async loadSession(k: SessionKeyRef): Promise<SessionEntry[] | null> {
    const rows = this.db
      .prepare('SELECT json FROM session_entries WHERE app_id = ? AND session_id = ? AND subpath = ? ORDER BY id')
      .all(k.appId, k.sessionId, k.subpath ?? '') as Row[];
    return rows.length === 0 ? null : rows.map((r) => JSON.parse(r.json as string) as SessionEntry);
  }

  async appendSession(a: AppendRef, entries: readonly SessionEntry[]): Promise<AppendOutcome> {
    return this.tx(() => {
      const sub = a.subpath ?? '';
      const seen = this.db
        .prepare('SELECT append_id, count FROM session_appends WHERE app_id = ? AND session_id = ? AND subpath = ? AND turn_id = ? AND attempt = ? AND append_seq = ?')
        .get(a.appId, a.sessionId, sub, a.turnId, a.attempt, a.appendSeq) as Row | undefined;
      if (seen) return seen.append_id === a.appendId && seen.count === entries.length ? 'duplicate' : 'conflict';
      const now = Date.now();
      this.db
        .prepare('INSERT INTO session_appends (app_id, session_id, subpath, turn_id, attempt, append_seq, append_id, project_key, count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
        .run(a.appId, a.sessionId, sub, a.turnId, a.attempt, a.appendSeq, a.appendId, a.projectKey, entries.length, now);
      const ins = this.db.prepare('INSERT INTO session_entries (app_id, session_id, subpath, turn_id, attempt, append_seq, idx, json) VALUES (?, ?, ?, ?, ?, ?, ?, ?)');
      entries.forEach((e, i) => ins.run(a.appId, a.sessionId, sub, a.turnId, a.attempt, a.appendSeq, i, JSON.stringify(e)));
      return 'inserted';
    });
  }

  async closeSession(k: { appId: string; sessionId: string; turnId: string; attempt: number }, expected: number): Promise<{ complete: boolean; missing: number[] }> {
    const rows = this.db
      .prepare('SELECT DISTINCT append_seq FROM session_appends WHERE app_id = ? AND session_id = ? AND turn_id = ? AND attempt = ?')
      .all(k.appId, k.sessionId, k.turnId, k.attempt) as Row[];
    const have = new Set(rows.map((r) => Number(r.append_seq)));
    const missing: number[] = [];
    for (let s = 1; s <= expected; s++) if (!have.has(s)) missing.push(s);
    return { complete: missing.length === 0, missing: missing.slice(0, 100) };
  }

  async hasSession(appId: string, sessionId: string): Promise<boolean> {
    return this.db.prepare('SELECT 1 FROM session_entries WHERE app_id = ? AND session_id = ? LIMIT 1').get(appId, sessionId) !== undefined;
  }

  async claimAttempt(r: { turnId: string; attempt: number; appId: string; taskId: string; at: number }): Promise<boolean> {
    const res = this.db
      .prepare("INSERT OR IGNORE INTO attempts (turn_id, attempt, app_id, task_id, outcome, started_at) VALUES (?, ?, ?, ?, 'running', ?)")
      .run(r.turnId, r.attempt, r.appId, r.taskId, r.at);
    return Number(res.changes) === 1;
  }

  async finishAttempt(turnId: string, attempt: number, outcome: AttemptOutcome, at: number): Promise<void> {
    this.db.prepare('UPDATE attempts SET outcome = ?, finished_at = ? WHERE turn_id = ? AND attempt = ?').run(outcome, at, turnId, attempt);
  }

  private attemptOf(r: Row): AttemptRecord {
    return {
      turnId: r.turn_id as string,
      attempt: Number(r.attempt),
      appId: r.app_id as string,
      taskId: r.task_id as string,
      outcome: r.outcome as AttemptOutcome,
      startedAt: Number(r.started_at),
      finishedAt: r.finished_at === null ? null : Number(r.finished_at),
    };
  }

  async getAttempt(turnId: string, attempt: number): Promise<AttemptRecord | null> {
    const r = this.db.prepare('SELECT * FROM attempts WHERE turn_id = ? AND attempt = ?').get(turnId, attempt) as Row | undefined;
    return r ? this.attemptOf(r) : null;
  }

  async attempts(turnId: string): Promise<AttemptRecord[]> {
    return (this.db.prepare('SELECT * FROM attempts WHERE turn_id = ? ORDER BY attempt').all(turnId) as Row[]).map((r) => this.attemptOf(r));
  }

  async addSpend(taskId: string, d: SpendDelta): Promise<Spend> {
    this.db
      .prepare('INSERT INTO spend (task_id, usd, tokens, tool_calls, active_ms) VALUES (?, ?, ?, ?, ?) ON CONFLICT(task_id) DO UPDATE SET usd = usd + excluded.usd, tokens = tokens + excluded.tokens, tool_calls = tool_calls + excluded.tool_calls, active_ms = active_ms + excluded.active_ms')
      .run(taskId, d.usd, d.tokens, d.toolCalls, d.activeMs);
    return this.spend(taskId);
  }

  async turnCost(sessionId: string, sessionTotalUsd: number): Promise<number> {
    const r = this.db.prepare('SELECT total_usd FROM session_cost WHERE session_id = ?').get(sessionId) as { total_usd: number } | undefined;
    const prev = r?.total_usd ?? 0;
    this.db.prepare('INSERT INTO session_cost (session_id, total_usd) VALUES (?, ?) ON CONFLICT(session_id) DO UPDATE SET total_usd = excluded.total_usd').run(sessionId, sessionTotalUsd);
    return sessionTotalUsd >= prev ? sessionTotalUsd - prev : sessionTotalUsd;
  }

  async grantLimit(taskId: string): Promise<Spend> {
    this.db.prepare('INSERT INTO spend (task_id, usd, tokens, grants) VALUES (?, 0, 0, 1) ON CONFLICT(task_id) DO UPDATE SET grants = grants + 1').run(taskId);
    return this.spend(taskId);
  }

  async spend(taskId: string): Promise<Spend> {
    const r = this.db.prepare('SELECT * FROM spend WHERE task_id = ?').get(taskId) as Row | undefined;
    return { usd: r ? Number(r.usd) : 0, tokens: r ? Number(r.tokens) : 0, toolCalls: r ? Number(r.tool_calls) : 0, activeMs: r ? Number(r.active_ms) : 0, grants: r ? Number(r.grants) : 0 };
  }

  async putFrozen(f: FrozenBuild): Promise<void> {
    this.db.prepare('INSERT OR REPLACE INTO frozen (app_id, version, json) VALUES (?, ?, ?)').run(f.appId, f.version, JSON.stringify(f));
  }

  async putPlan(p: PlanRecord): Promise<void> {
    this.db.prepare('INSERT OR REPLACE INTO plans (app_id, plan_hash, json) VALUES (?, ?, ?)').run(p.appId, p.planHash, JSON.stringify(p));
  }

  async getPlan(appId: string, planHash: string): Promise<PlanRecord | null> {
    const r = this.db.prepare('SELECT json FROM plans WHERE app_id = ? AND plan_hash = ?').get(appId, planHash) as Row | undefined;
    return r ? (JSON.parse(r.json as string) as PlanRecord) : null;
  }

  async getFrozen(appId: string, version: string): Promise<FrozenBuild | null> {
    const r = this.db.prepare('SELECT json FROM frozen WHERE app_id = ? AND version = ?').get(appId, version) as Row | undefined;
    return r ? (JSON.parse(r.json as string) as FrozenBuild) : null;
  }

  async putTrace(t: TurnTrace): Promise<void> {
    this.db.prepare('INSERT OR REPLACE INTO traces (turn_id, attempt, app_id, at, json) VALUES (?, ?, ?, ?, ?)').run(t.turnId, t.attempt, t.appId, t.startedAt, JSON.stringify(t));
  }

  async getTrace(turnId: string, attempt: number): Promise<TurnTrace | null> {
    const r = this.db.prepare('SELECT json FROM traces WHERE turn_id = ? AND attempt = ?').get(turnId, attempt) as Row | undefined;
    return r ? (JSON.parse(r.json as string) as TurnTrace) : null;
  }

  async traces(appId: string, limit = 50): Promise<TurnTrace[]> {
    return (this.db.prepare('SELECT json FROM traces WHERE app_id = ? ORDER BY at DESC LIMIT ?').all(appId, limit) as Row[]).map((r) => JSON.parse(r.json as string) as TurnTrace);
  }

  async addPendingAction(a: PendingAction): Promise<void> {
    this.db.prepare('INSERT OR IGNORE INTO pending_actions (id, app_id, created_at, json) VALUES (?, ?, ?, ?)').run(a.id, a.appId, a.createdAt, JSON.stringify(a));
  }

  async pendingActions(appId: string): Promise<PendingAction[]> {
    return (this.db.prepare('SELECT json FROM pending_actions WHERE app_id = ? ORDER BY created_at').all(appId) as Row[]).map((r) => JSON.parse(r.json as string) as PendingAction);
  }

  async getSandbox(appId: string): Promise<SandboxRecord | null> {
    const r = this.db.prepare('SELECT * FROM sandboxes WHERE app_id = ?').get(appId) as Row | undefined;
    return r ? { appId: r.app_id as string, sandboxId: r.sandbox_id as string, state: r.state as SandboxRecord['state'], lastUsedAt: Number(r.last_used_at), kitVersion: (r.kit_version as string | null) ?? null } : null;
  }

  async putSandbox(r: SandboxRecord): Promise<void> {
    this.db
      .prepare('INSERT INTO sandboxes (app_id, sandbox_id, state, last_used_at, kit_version) VALUES (?, ?, ?, ?, ?) ON CONFLICT(app_id) DO UPDATE SET sandbox_id = excluded.sandbox_id, state = excluded.state, last_used_at = excluded.last_used_at, kit_version = excluded.kit_version')
      .run(r.appId, r.sandboxId, r.state, r.lastUsedAt, r.kitVersion ?? null);
  }

  close(): void {
    this.db.close();
  }
}
