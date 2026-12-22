import { KIT_VERSION_FILE, type Kit, packKit } from './kit.ts';
import type { BuilderSandbox } from './sandbox.ts';

export type KitHow = 'baked' | 'present' | 'uploaded';

export interface KitInstall {
  readonly dir: string;
  readonly how: KitHow;
}

const q = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

function linkScript(sbx: BuilderSandbox, id: string): string {
  const L = sbx.layout;
  const probes = L.kitStores.map((r) => `if [ -z "$D" ] && [ "$(cat ${q(`${r}/${id}/${KIT_VERSION_FILE}`)} 2>/dev/null)" = ${q(id)} ]; then D=${q(`${r}/${id}`)}; fi`);
  return [
    'D=""',
    ...probes,
    '[ -n "$D" ] || exit 3',
    `[ -L ${q(L.kitRoot)} ] || rm -rf ${q(L.kitRoot)}`,
    `ln -sfn "$D/kit" ${q(L.kitRoot)}`,
    'printf %s "$D"',
  ].join('\n');
}

export async function installKit(sbx: BuilderSandbox, kit: Kit): Promise<KitInstall> {
  const L = sbx.layout;
  const link = async () => sbx.exec(['sh', '-c', linkScript(sbx, kit.id)], { timeoutMs: 30_000, cwd: '/' });
  let r = await link();
  if (r.code === 0) {
    const dir = r.out.trim();
    return { dir, how: L.kitStores.length > 1 && dir.startsWith(`${L.kitStores[0]}/`) ? 'baked' : 'present' };
  }
  if (r.code !== 3) throw new Error(`kit link failed (${r.code}): ${r.err.slice(0, 200)}`);
  const target = L.kitStores[L.kitStores.length - 1];
  if (!target) throw new Error('the sandbox layout has no kit store');
  const archive = `${target}/.incoming-${kit.id}.tgz`;
  const tmp = `${target}/.tmp-${kit.id}`;
  await sbx.writeFile(archive, packKit(kit));
  const unpack = [`rm -rf ${q(tmp)}`, `mkdir -p ${q(tmp)}`, `tar -xzf ${q(archive)} -C ${q(tmp)}`, `{ chmod -R u+w ${q(`${target}/${kit.id}`)} 2>/dev/null; rm -rf ${q(`${target}/${kit.id}`)}; }`, `mv ${q(`${tmp}/${kit.id}`)} ${q(`${target}/${kit.id}`)}`, `find ${q(`${target}/${kit.id}`)} -type f -exec chmod a-w {} +`, `rm -rf ${q(tmp)} ${q(archive)}`].join(' && ');
  const u = await sbx.exec(['sh', '-c', unpack], { timeoutMs: 60_000, cwd: '/' });
  if (u.code !== 0) throw new Error(`kit upload failed (${u.code}): ${u.err.slice(0, 200)}`);
  r = await link();
  if (r.code !== 0) throw new Error(`kit link failed after upload (${r.code}): ${r.err.slice(0, 200)}`);
  return { dir: r.out.trim(), how: 'uploaded' };
}
