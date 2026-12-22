import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { paths } from '../config.ts';

const repo = fileURLToPath(new URL('../..', import.meta.url));
const ref = process.env.STARTER_REF ?? 'HEAD';
execFileSync('git', ['-C', repo, 'archive', '--format=tar.gz', '-o', paths.privateStarter, `${ref}:starter`]);
console.log(`private starter packed from ${ref}:starter into ${paths.privateStarter}`);
