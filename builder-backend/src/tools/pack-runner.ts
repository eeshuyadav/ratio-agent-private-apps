import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../..', import.meta.url));
const out = process.argv[2] ?? path.join(root, '..', 'data', 'builder-runner.tgz');
const pkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')) as { dependencies: Record<string, string> };
const sdk = pkg.dependencies['@anthropic-ai/claude-agent-sdk'] as string;
const stage = mkdtempSync(path.join(tmpdir(), 'builder-runner-'));
mkdirSync(path.join(stage, 'src/runner'), { recursive: true });
for (const f of readdirSync(path.join(root, 'src/runner'))) if (f.endsWith('.ts')) cpSync(path.join(root, 'src/runner', f), path.join(stage, 'src/runner', f));
writeFileSync(
  path.join(stage, 'package.json'),
  `${JSON.stringify(
    {
      name: 'ratio-builder-runner',
      private: true,
      type: 'module',
      dependencies: { ...pkg.dependencies, '@anthropic-ai/claude-agent-sdk-linux-x64': sdk },
    },
    null,
    2,
  )}\n`,
);
mkdirSync(path.dirname(out), { recursive: true });
execFileSync('tar', ['-czf', out, '-C', stage, '.'], { env: { ...process.env, COPYFILE_DISABLE: '1' } });
rmSync(stage, { recursive: true, force: true });
console.log(`builder runner packed into ${out} (sdk ${sdk})`);
