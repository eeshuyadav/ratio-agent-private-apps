import { lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import type { KitRef, TurnSpec } from './protocol.ts';

export class KitMismatch extends Error {}

function inside(p: string, root: string): boolean {
  const rel = path.relative(root, p);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function noLinks(ws: string, target: string): void {
  const segs = path.relative(ws, path.dirname(target)).split(path.sep).filter(Boolean);
  let cur = ws;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    try {
      if (!lstatSync(cur).isSymbolicLink()) continue;
    } catch {
      return;
    }
    rmSync(cur, { force: true });
    return;
  }
}

function syncFile(src: string, dst: string): boolean {
  const want = readFileSync(src);
  let have: Buffer | null = null;
  try {
    if (lstatSync(dst).isFile()) have = readFileSync(dst);
  } catch {}
  if (have?.equals(want)) return false;
  rmSync(dst, { force: true, recursive: true });
  mkdirSync(path.dirname(dst), { recursive: true });
  writeFileSync(dst, want);
  return true;
}

function files(dir: string, rel = ''): string[] {
  const out: string[] = [];
  let names: string[];
  try {
    names = readdirSync(path.join(dir, rel)).sort();
  } catch {
    return out;
  }
  for (const name of names) {
    const r = rel ? `${rel}/${name}` : name;
    const st = lstatSync(path.join(dir, r));
    if (st.isDirectory()) out.push(...files(dir, r));
    else out.push(r);
  }
  return out;
}

function syncTree(src: string, dst: string): number {
  let changed = 0;
  const want = new Set(files(src));
  for (const r of want) if (syncFile(path.join(src, r), path.join(dst, r))) changed++;
  for (const r of files(dst)) {
    if (want.has(r)) continue;
    rmSync(path.join(dst, r), { force: true, recursive: true });
    changed++;
  }
  return changed;
}

export function kitDirOf(kit: KitRef): string {
  const dir = path.dirname(realpathSync(kit.root));
  let found = '';
  try {
    found = readFileSync(path.join(dir, 'kit.version'), 'utf8').trim();
  } catch {}
  if (found !== kit.version) throw new KitMismatch(`kit ${kit.version} is not installed (found ${found || 'none'})`);
  return dir;
}

export function syncKit(kit: KitRef, workspace: string): number {
  const dir = kitDirOf(kit);
  noLinks(workspace, path.join(workspace, '.claude', 'skills', 'x'));
  return (syncFile(path.join(dir, 'CLAUDE.md'), path.join(workspace, 'CLAUDE.md')) ? 1 : 0) + syncTree(path.join(dir, 'skills'), path.join(workspace, '.claude', 'skills'));
}

export function prepareWorkspace(spec: TurnSpec): { written: number; kitChanged: number } {
  const ws = path.resolve(spec.cwd);
  let written = 0;
  if (spec.fake?.script) {
    mkdirSync(path.dirname(spec.fake.scriptPath), { recursive: true });
    writeFileSync(spec.fake.scriptPath, JSON.stringify(spec.fake.script));
  }
  for (const f of spec.files ?? []) {
    const target = path.resolve(ws, f.path);
    if (!inside(target, ws)) throw new Error(`spec file outside the workspace: ${f.path}`);
    noLinks(ws, target);
    mkdirSync(path.dirname(target), { recursive: true });
    rmSync(target, { force: true, recursive: true });
    writeFileSync(target, f.data);
    written++;
  }
  const kitChanged = spec.kit ? syncKit(spec.kit, ws) : 0;
  return { written, kitChanged };
}
