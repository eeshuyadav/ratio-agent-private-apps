import { createHash } from 'node:crypto';
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, normalize } from 'node:path';
import type { BuilderSandbox } from '../sandbox.ts';

export interface AssetConfig {
  readonly gatewayUrl: string;
  readonly dashboardOrigins: string;
  readonly widgetCdnBase: string;
  readonly nodeModulesFallback?: string;
  readonly trustedScriptsDir: string;
  readonly timeoutMs?: number;
}

export interface BuiltTree {
  readonly dir: string;
  readonly adminZip: string;
  readonly adminZipSha256: string;
  readonly widget: string | null;
  readonly manifest: { readonly slug: string; readonly name?: string; readonly webhooks?: Record<string, string> };
}

const PREPARE = `const fs=require('fs');const path=require('path');
const [src,dest,candidates,zip,widget]=process.argv.slice(1);
fs.rmSync(dest,{recursive:true,force:true});
fs.cpSync(src,dest,{recursive:true,filter:(p)=>!/(^|\\/)(node_modules|\\.git)(\\/|$)/.test(path.relative(src,p))});
const nm=JSON.parse(candidates).find((c)=>c&&fs.existsSync(path.join(c,'vite/bin/vite.js')));
if(!nm){process.stderr.write('no node_modules with vite');process.exit(3);}
fs.symlinkSync(nm,path.join(dest,'node_modules'),'dir');
fs.mkdirSync(path.join(dest,'scripts'),{recursive:true});
fs.writeFileSync(path.join(dest,'scripts/zip-admin.ts'),Buffer.from(zip,'base64'));
fs.writeFileSync(path.join(dest,'scripts/build-widget.ts'),Buffer.from(widget,'base64'));
process.stdout.write(JSON.stringify({nm,widget:fs.existsSync(path.join(dest,'widget/src/widget.ts'))}));`;

const EXPORT = `const fs=require('fs');const path=require('path');
const root=process.argv[1];const out=[];let total=0;
const walk=(d,rel)=>{for(const n of fs.readdirSync(d).sort()){if(n==='node_modules'||n==='.git')continue;const p=path.join(d,n);const r=rel?rel+'/'+n:n;const st=fs.lstatSync(p);
if(st.isSymbolicLink())continue;if(st.isDirectory())walk(p,r);else if(st.isFile()){total+=st.size;if(total>64*1024*1024){process.stderr.write('tree too large');process.exit(4);}out.push([r,fs.readFileSync(p).toString('base64')]);}}};
walk(root,'');process.stdout.write(JSON.stringify(out));`;

function fail(step: string, r: { code: number; out: string; err: string }): never {
  throw new Error(`${step} failed (exit ${r.code}): ${(r.err || r.out).slice(-800)}`);
}

export async function exportTree(sbx: BuilderSandbox, src: string, dest: string): Promise<number> {
  const r = await sbx.exec([sbx.layout.node, '-e', EXPORT, src], { timeoutMs: 120_000 });
  if (r.code !== 0) fail('export', r);
  const files = JSON.parse(r.out) as [string, string][];
  await rm(dest, { recursive: true, force: true });
  for (const [rel, b64] of files) {
    const n = normalize(rel);
    if (isAbsolute(n) || n.startsWith('..') || n.includes('\0')) throw new Error(`export refused an unsafe path: ${rel}`);
    const p = join(dest, n);
    await mkdir(dirname(p), { recursive: true });
    await writeFile(p, Buffer.from(b64, 'base64'));
  }
  return files.length;
}

export async function buildFrozen(sbx: BuilderSandbox, frozenPath: string, version: string, hostDir: string, c: AssetConfig): Promise<BuiltTree> {
  const L = sbx.layout;
  const work = `${L.frozenRoot}/${version}-publish`;
  const t = c.timeoutMs ?? 300_000;
  const zip = (await readFile(join(c.trustedScriptsDir, 'zip-admin.ts'))).toString('base64');
  const widget = (await readFile(join(c.trustedScriptsDir, 'build-widget.ts'))).toString('base64');
  const candidates = JSON.stringify([`${L.workspace}/node_modules`, c.nodeModulesFallback ?? '']);
  const prep = await sbx.exec([L.node, '-e', PREPARE, frozenPath, work, candidates, zip, widget], { timeoutMs: 120_000 });
  if (prep.code !== 0) fail('prepare build', prep);
  const p = JSON.parse(prep.out) as { nm: string; widget: boolean };
  const env = { VITE_GATEWAY_URL: c.gatewayUrl, VITE_DASHBOARD_ORIGINS: c.dashboardOrigins, WIDGET_CDN_BASE: c.widgetCdnBase, NODE_ENV: 'production' };
  const vite = await sbx.exec([L.node, `${work}/node_modules/vite/bin/vite.js`, 'build', 'admin', '--logLevel', 'warn'], { timeoutMs: t, cwd: work, env });
  if (vite.code !== 0) fail('admin build', vite);
  const z = await sbx.exec([L.node, 'scripts/zip-admin.ts'], { timeoutMs: t, cwd: work, env });
  if (z.code !== 0) fail('admin zip', z);
  if (p.widget) {
    const w = await sbx.exec([L.node, 'scripts/build-widget.ts'], { timeoutMs: t, cwd: work, env });
    if (w.code !== 0) fail('widget build', w);
    const cp = await sbx.exec([L.node, '-e', `require('fs').copyFileSync('widget/dist/widget.js','build/widget.js')`], { timeoutMs: 30_000, cwd: work });
    if (cp.code !== 0) fail('widget copy', cp);
  }
  await exportTree(sbx, work, hostDir);
  const adminZip = join(hostDir, 'build/admin.zip');
  const bytes = await readFile(adminZip);
  const manifest = JSON.parse(await readFile(join(hostDir, 'manifest.json'), 'utf8')) as BuiltTree['manifest'];
  return { dir: hostDir, adminZip, adminZipSha256: createHash('sha256').update(bytes).digest('hex'), widget: p.widget ? join(hostDir, 'build/widget.js') : null, manifest };
}
