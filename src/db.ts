import { DatabaseSync } from 'node:sqlite';
import { paths } from './config.ts';

export const db = new DatabaseSync(paths.db);

db.exec(`
PRAGMA journal_mode = WAL;
CREATE TABLE IF NOT EXISTS projects (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  slug TEXT NOT NULL,
  merchant_id TEXT,
  status TEXT NOT NULL DEFAULT 'draft',
  activity TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT,
  sandbox_id TEXT,
  sandbox_state TEXT NOT NULL DEFAULT 'none',
  preview_host TEXT,
  app_id TEXT,
  app_registered INTEGER NOT NULL DEFAULT 0,
  bundle_version INTEGER NOT NULL DEFAULT 0,
  last_activity_at INTEGER NOT NULL,
  paused_at INTEGER,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS secrets (
  project_id TEXT NOT NULL,
  name TEXT NOT NULL,
  value_enc TEXT NOT NULL,
  PRIMARY KEY (project_id, name)
);
CREATE TABLE IF NOT EXISTS session_tokens (
  token_hash TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  model TEXT,
  input_tokens INTEGER NOT NULL,
  output_tokens INTEGER NOT NULL,
  cost_usd REAL NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  detail TEXT,
  ms INTEGER,
  created_at INTEGER NOT NULL
);
`);

db.exec(`
CREATE TABLE IF NOT EXISTS releases (
  project_id TEXT NOT NULL,
  n INTEGER NOT NULL,
  target TEXT NOT NULL,
  bundle_version INTEGER NOT NULL,
  zip_bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_id, n)
);
`);

export type Release = {
  project_id: string;
  n: number;
  target: string;
  bundle_version: number;
  zip_bytes: number;
  status: string;
  created_at: number;
};

export function listReleases(projectId: string): Release[] {
  return db.prepare('SELECT * FROM releases WHERE project_id = ? ORDER BY n DESC').all(projectId) as Release[];
}

const cols = (db.prepare('PRAGMA table_info(projects)').all() as { name: string }[]).map((c) => c.name);
if (!cols.includes('bundle_head')) db.exec('ALTER TABLE projects ADD COLUMN bundle_head TEXT');

export type Project = {
  id: string;
  name: string;
  slug: string;
  merchant_id: string | null;
  status: string;
  activity: string;
  last_error: string | null;
  sandbox_id: string | null;
  sandbox_state: string;
  preview_host: string | null;
  app_id: string | null;
  app_registered: number;
  bundle_version: number;
  bundle_head: string | null;
  last_activity_at: number;
  paused_at: number | null;
  created_at: number;
};

export function getProject(id: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE id = ?').get(id) as Project | undefined;
}

export function getProjectBySlug(slug: string): Project | undefined {
  return db.prepare('SELECT * FROM projects WHERE slug = ?').get(slug) as Project | undefined;
}

export function listProjects(): Project[] {
  return db.prepare('SELECT * FROM projects ORDER BY created_at DESC').all() as Project[];
}

export function updateProject(id: string, fields: Partial<Project>): void {
  const keys = Object.keys(fields);
  if (!keys.length) return;
  const sql = `UPDATE projects SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`;
  db.prepare(sql).run(...keys.map((k) => (fields as Record<string, unknown>)[k] as never), id);
}

export function addMessage(projectId: string, role: string, content: string): void {
  db.prepare('INSERT INTO messages (project_id, role, content, created_at) VALUES (?, ?, ?, ?)').run(
    projectId,
    role,
    content,
    Date.now(),
  );
}

export function addEvent(projectId: string, kind: string, detail?: unknown, ms?: number): void {
  db.prepare('INSERT INTO events (project_id, kind, detail, ms, created_at) VALUES (?, ?, ?, ?, ?)').run(
    projectId,
    kind,
    detail === undefined ? null : JSON.stringify(detail),
    ms ?? null,
    Date.now(),
  );
}
