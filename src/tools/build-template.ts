import { existsSync } from 'node:fs';
import { defaultBuildLogger, Template, waitForPort } from 'e2b';
import { cfg, paths } from '../config.ts';

if (!cfg.e2bApiKey) throw new Error('E2B_API_KEY is not set');
if (!existsSync(paths.starter)) throw new Error('starter archive missing: run npm run starter:pack');

export const MYSQLD_FLAGS =
  '--datadir=/home/user/mysql-data --socket=/tmp/mysql.sock --port=3306 --bind-address=127.0.0.1 --mysqlx=OFF --performance-schema=OFF --innodb-buffer-pool-size=64M --innodb-log-buffer-size=4M --max-connections=30 --table-open-cache=200 --key-buffer-size=8M';

const template = Template({ fileContextPath: cfg.dataDir })
  .fromNodeImage('24')
  .aptInstall(['libaio1', 'libnuma1', 'xz-utils', 'git', 'curl', 'ca-certificates'])
  .runCmd(
    [
      `curl -fsSL ${cfg.mysqlUrl} -o /tmp/mysql.txz`,
      'mkdir -p /opt/mysql && tar -xJf /tmp/mysql.txz -C /opt/mysql --strip-components=1 && rm /tmp/mysql.txz',
      'corepack enable && corepack prepare pnpm@9.12.0 --activate',
    ],
    { user: 'root' },
  )
  .runCmd(
    [
      '/opt/mysql/bin/mysqld --initialize-insecure --datadir=/home/user/mysql-data',
      'git config --global init.defaultBranch main',
    ],
    { user: 'user' },
  )
  .copy('starter.tgz', '/home/user/starter.tgz', { user: 'user' })
  .runCmd(
    ['mkdir -p /home/user/app && tar -xzf /home/user/starter.tgz -C /home/user/app', 'cd /home/user/app && pnpm install --frozen-lockfile'],
    { user: 'user' },
  )
  .setStartCmd(`/opt/mysql/bin/mysqld ${MYSQLD_FLAGS}`, waitForPort(3306));

const alias = process.env.SANDBOX_TEMPLATE ?? 'ratio-starter';
const t = Date.now();
const info = await Template.build(template, {
  alias,
  cpuCount: cfg.sandboxCpu,
  memoryMB: cfg.sandboxMemoryMb,
  apiKey: cfg.e2bApiKey,
  onBuildLogs: defaultBuildLogger({ minLevel: 'info' }),
} as never);
console.log(JSON.stringify({ built: alias, templateId: (info as { templateId?: string }).templateId, seconds: Math.round((Date.now() - t) / 1000) }));
