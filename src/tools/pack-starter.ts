import { execFileSync } from 'node:child_process';
import { paths } from '../config.ts';

const repo = process.env.STARTER_REPO ?? `${process.env.HOME}/Desktop/ratio-app-starter`;
execFileSync('git', ['-C', repo, 'archive', '--format=tar.gz', '-o', paths.starter, 'HEAD']);
console.log(`starter packed from ${repo} into ${paths.starter}`);
