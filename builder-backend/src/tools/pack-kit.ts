import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadKit, packKit } from '../kit.ts';

const root = fileURLToPath(new URL('../..', import.meta.url));
const kitDir = process.env.BUILDER_KIT_DIR ?? path.join(root, '..', 'builder-kit');
const outDir = process.argv[2] ?? path.join(root, '..', 'data');
const kit = loadKit(kitDir);
mkdirSync(outDir, { recursive: true });
writeFileSync(path.join(outDir, 'builder-kit.tgz'), packKit(kit));
writeFileSync(path.join(outDir, 'builder-kit.version'), kit.id);
console.log(`builder kit ${kit.id} packed into ${path.join(outDir, 'builder-kit.tgz')}`);
