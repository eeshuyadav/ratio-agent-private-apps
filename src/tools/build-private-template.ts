import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { defaultBuildLogger, Template } from 'e2b';
import { cfg, paths } from '../config.ts';

if (!cfg.e2bApiKey) throw new Error('E2B_API_KEY is not set');
if (!existsSync(paths.privateStarter)) throw new Error('private starter archive missing: run npm run starter:pack:private');
const runnerArchive = join(cfg.dataDir, 'builder-runner.tgz');
if (!existsSync(runnerArchive)) throw new Error('builder runner archive missing: run npm run runner:pack');
const kitArchive = join(cfg.dataDir, 'builder-kit.tgz');
const kitVersionFile = join(cfg.dataDir, 'builder-kit.version');
if (!existsSync(kitArchive) || !existsSync(kitVersionFile)) throw new Error('builder kit archive missing: run npm run kit:pack');
const kitVersion = readFileSync(kitVersionFile, 'utf8').trim();
if (!/^[a-f0-9]{16}$/.test(kitVersion)) throw new Error('builder kit version file is malformed: run npm run kit:pack');

const template = Template({ fileContextPath: cfg.dataDir })
  .fromNodeImage('24')
  .aptInstall(['git', 'curl', 'ca-certificates'])
  .runCmd(['git config --global init.defaultBranch main'], { user: 'user' })
  .copy('private-starter.tgz', '/home/user/starter.tgz', { user: 'user' })
  .runCmd(
    ['mkdir -p /home/user/app && tar -xzf /home/user/starter.tgz -C /home/user/app', 'cd /home/user/app && npm ci --no-audit --no-fund && npm run check'],
    { user: 'user' },
  )
  .copy('builder-runner.tgz', '/tmp/builder-runner.tgz', { user: 'root' })
  .runCmd(
    [
      'mkdir -p /opt/builder-runner && tar -xzf /tmp/builder-runner.tgz -C /opt/builder-runner',
      'cd /opt/builder-runner && npm install --omit=dev --no-audit --no-fund',
      'test "$(uname -m)" = x86_64 && /opt/builder-runner/node_modules/@anthropic-ai/claude-agent-sdk-linux-x64/claude --version',
      'chown -R root:root /opt/builder-runner && chmod -R a+rX,go-w /opt/builder-runner',
    ],
    { user: 'root' },
  )
  .copy('builder-kit.tgz', '/tmp/builder-kit.tgz', { user: 'root' })
  .runCmd(
    [
      'mkdir -p /opt/builder-kit && tar -xzf /tmp/builder-kit.tgz -C /opt/builder-kit && rm /tmp/builder-kit.tgz',
      `test "$(cat /opt/builder-kit/${kitVersion}/kit.version)" = ${kitVersion}`,
      'chown -R root:root /opt/builder-kit && chmod -R a+rX,go-w /opt/builder-kit',
    ],
    { user: 'root' },
  );

const alias = process.env.SANDBOX_TEMPLATE_PRIVATE ?? 'ratio-private-app';
const t = Date.now();
const info = await Template.build(template, {
  alias,
  cpuCount: cfg.sandboxCpu,
  memoryMB: cfg.sandboxMemoryMb,
  apiKey: cfg.e2bApiKey,
  onBuildLogs: defaultBuildLogger({ minLevel: 'info' }),
} as never);
console.log(JSON.stringify({ built: alias, kitVersion, templateId: (info as { templateId?: string }).templateId, seconds: Math.round((Date.now() - t) / 1000) }));
