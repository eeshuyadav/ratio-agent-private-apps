import type { BuilderSandbox } from './sandbox.ts';

export const FREEZE_SCRIPT = `import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
const [mode, src, dest] = process.argv.slice(2);
const TOP = new Set(['.builder', '.kit', '.claude', 'CLAUDE.md']);
const ANY = new Set(['node_modules', '.git']);
const sha = (b) => createHash('sha256').update(b).digest('hex');
const files = [];
const walk = (dir, rel) => {
  for (const name of fs.readdirSync(dir).sort()) {
    if (ANY.has(name) || (rel === '' && TOP.has(name)) || /^\\.env(\\..*)?$/.test(name) && name !== '.env.example') continue;
    const p = path.join(dir, name);
    const r = rel ? rel + '/' + name : name;
    const st = fs.lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) walk(p, r);
    else if (st.isFile()) files.push({ r, p, h: sha(fs.readFileSync(p)) });
  }
};
walk(src, '');
const bundleSha256 = sha(files.map((f) => f.r + '\\0' + f.h + '\\n').join(''));
const m = path.join(src, 'manifest.json');
const manifestSha256 = sha(fs.existsSync(m) ? fs.readFileSync(m) : '');
if (mode === 'freeze') {
  fs.rmSync(dest, { recursive: true, force: true });
  for (const f of files) {
    fs.mkdirSync(path.dirname(path.join(dest, f.r)), { recursive: true });
    fs.copyFileSync(f.p, path.join(dest, f.r));
  }
}
process.stdout.write(JSON.stringify({ bundleSha256, manifestSha256, files: files.length }));
`;

export interface TreeHash {
  readonly bundleSha256: string;
  readonly manifestSha256: string;
  readonly files: number;
}

async function run(sbx: BuilderSandbox, args: readonly string[]): Promise<TreeHash> {
  const script = `${sbx.layout.specDir}/freeze.mjs`;
  await sbx.writeFile(script, FREEZE_SCRIPT);
  const r = await sbx.exec([sbx.layout.node, script, ...args], { timeoutMs: 120_000 });
  if (r.code !== 0) throw new Error(`freeze failed: ${r.err.slice(-300)}`);
  const out = JSON.parse(r.out) as TreeHash;
  if (!/^[0-9a-f]{64}$/.test(out.bundleSha256) || !/^[0-9a-f]{64}$/.test(out.manifestSha256)) throw new Error('freeze returned a bad hash');
  return out;
}

export const frozenDir = (sbx: BuilderSandbox, version: string): string => `${sbx.layout.frozenRoot}/${version}`;

export function freezeWorkspace(sbx: BuilderSandbox, version: string): Promise<TreeHash> {
  return run(sbx, ['freeze', sbx.layout.workspace, frozenDir(sbx, version)]);
}

export function hashTree(sbx: BuilderSandbox, dir: string): Promise<TreeHash> {
  return run(sbx, ['hash', dir]);
}
