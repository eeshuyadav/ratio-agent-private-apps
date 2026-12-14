import { randomBytes } from 'node:crypto';
import mysql from 'mysql2/promise';
import { cfg } from '../config.ts';
import type { Project } from '../db.ts';
import { getSecret, putSecret } from './credentials.ts';
import { BRIDGE_PORT, BRIDGE_SCRIPT, rotateTunnelToken, tunnelToken } from './dbTunnel.ts';
import type { SandboxHandle } from './sandbox/adapter.ts';

async function bridgeUp(sbx: SandboxHandle): Promise<boolean> {
  return (await sbx.run(`bash -c '</dev/tcp/127.0.0.1/${BRIDGE_PORT}' && echo up`)).out === 'up';
}

async function startBridge(projectId: string, sbx: SandboxHandle, rotate: boolean): Promise<void> {
  if (await bridgeUp(sbx)) return;
  if (!cfg.publicUrl) throw new Error('CP_PUBLIC_URL is required for the database tunnel');
  const token = rotate ? rotateTunnelToken(projectId) : tunnelToken(projectId);
  await sbx.write('/home/user/db-bridge.mjs', BRIDGE_SCRIPT);
  await sbx.runBackground('node /home/user/db-bridge.mjs > /home/user/db-bridge.log 2>&1', {
    envs: { TUNNEL_URL: `${cfg.publicUrl.replace(/^http/, 'ws')}/dbtunnel/${projectId}`, TUNNEL_TOKEN: token },
  });
  for (let i = 0; i < 20; i++) {
    if (await bridgeUp(sbx)) return;
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error(`database bridge did not start: ${(await sbx.run('tail -5 /home/user/db-bridge.log')).out}`);
}

const TEMPLATE_MYSQL = '/opt/mysql/bin';
const MYSQL = '/home/user/mysql/bin';
let mysqlBin = MYSQL;

async function detectMysql(sbx: SandboxHandle): Promise<boolean> {
  for (const dir of [TEMPLATE_MYSQL, MYSQL]) {
    if ((await sbx.run(`test -x ${dir}/mysqld && echo yes`)).out === 'yes') {
      mysqlBin = dir;
      return true;
    }
  }
  return false;
}

function password(projectId: string): string {
  let pw = getSecret(projectId, 'db_password');
  if (!pw) {
    pw = randomBytes(18).toString('base64url');
    putSecret(projectId, 'db_password', pw);
  }
  return pw;
}

async function startSandboxMysql(sbx: SandboxHandle): Promise<void> {
  const ping = async () => (await sbx.run(`${mysqlBin}/mysqladmin --socket=/tmp/mysql.sock -uroot ping`)).out.includes('alive');
  if (await ping()) return;
  await sbx.runBackground(
    `${mysqlBin}/mysqld --datadir=/home/user/mysql-data --socket=/tmp/mysql.sock --port=3306 --bind-address=127.0.0.1 --mysqlx=OFF --performance-schema=OFF --innodb-buffer-pool-size=64M --innodb-log-buffer-size=4M --max-connections=30 > /home/user/mysqld.log 2>&1`,
  );
  for (let i = 0; i < 180; i++) {
    if (await ping()) return;
    await new Promise((r) => setTimeout(r, 1000));
  }
  throw new Error(`mysqld did not start: ${(await sbx.run('tail -10 /home/user/mysqld.log')).out}`);
}

export async function provisionDevDb(project: Project, sbx: SandboxHandle): Promise<string> {
  const pw = password(project.id);
  if (cfg.devDbMode === 'external') {
    if (!cfg.devDbAdminUrl || !cfg.devDbPublicHost) throw new Error('DEV_DB_ADMIN_URL and DEV_DB_PUBLIC_HOST are required');
    const schema = `proj_${project.id.replace(/[^a-z0-9]/gi, '')}`;
    const conn = await mysql.createConnection(cfg.devDbAdminUrl);
    try {
      await conn.query(`CREATE DATABASE IF NOT EXISTS \`${schema}\``);
      await conn.query(`CREATE USER IF NOT EXISTS ?@'%' IDENTIFIED BY ?`, [schema, pw]);
      await conn.query(`ALTER USER ?@'%' WITH MAX_USER_CONNECTIONS 10`, [schema]);
      await conn.query(`GRANT ALL ON \`${schema}\`.* TO ?@'%'`, [schema]);
    } finally {
      await conn.end();
    }
    await startBridge(project.id, sbx, true);
    const check = await sbx.run(`node -e "const n=require('net');const s=n.connect(${BRIDGE_PORT},'127.0.0.1');s.once('data',d=>{console.log(d.length>10?'greeting':'short');process.exit(0)});setTimeout(()=>{console.log('timeout');process.exit(1)},15000)"`);
    if (check.out !== 'greeting') throw new Error(`database tunnel check failed: ${check.out || check.err}`);
    return `mysql://${schema}:${encodeURIComponent(pw)}@${cfg.devDbPublicHost}/${schema}`;
  }

  const installed = await detectMysql(sbx);
  if (!installed) {
    mysqlBin = MYSQL;
    const r = await sbx.run(
      [
        'cd /home/user',
        `curl -fsSL ${cfg.mysqlUrl} -o mysql.txz`,
        'mkdir -p mysql mysql-data && tar -xJf mysql.txz -C mysql --strip-components=1 && rm mysql.txz',
        'sudo DEBIAN_FRONTEND=noninteractive apt-get update -qq',
        '(sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libaio1 libnuma1 >/dev/null 2>&1 || sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq libaio1t64 libnuma1 >/dev/null)',
        `${MYSQL}/mysqld --initialize-insecure --datadir=/home/user/mysql-data > /home/user/mysql-init.log 2>&1`,
      ].join(' && '),
    );
    if (r.code) throw new Error(`mysql install failed: ${(r.err || r.out).slice(-400)}`);
  }
  await startSandboxMysql(sbx);
  const g = await sbx.run(
    `${mysqlBin}/mysql --socket=/tmp/mysql.sock -uroot -e "CREATE DATABASE IF NOT EXISTS app; CREATE USER IF NOT EXISTS 'app'@'%' IDENTIFIED BY '${pw}'; ALTER USER 'app'@'%' IDENTIFIED BY '${pw}'; GRANT ALL ON app.* TO 'app'@'%'; FLUSH PRIVILEGES;"`,
  );
  if (g.code) throw new Error(`mysql setup failed: ${g.err.slice(-300)}`);
  return `mysql://app:${encodeURIComponent(pw)}@127.0.0.1:3306/app`;
}

export async function resumeDevDb(projectId: string, sbx: SandboxHandle): Promise<void> {
  if (cfg.devDbMode === 'external') {
    await startBridge(projectId, sbx, false);
    return;
  }
  await detectMysql(sbx);
  await startSandboxMysql(sbx);
}

export const previewMerchantId = (project: Project) => project.merchant_id ?? `preview-${project.id}`;

export async function seedPreviewMerchant(project: Project, sbx: SandboxHandle): Promise<void> {
  const id = previewMerchantId(project);
  if (cfg.devDbMode === 'external') {
    if (!cfg.devDbAdminUrl) throw new Error('DEV_DB_ADMIN_URL is required');
    const schema = `proj_${project.id.replace(/[^a-z0-9]/gi, '')}`;
    const conn = await mysql.createConnection(cfg.devDbAdminUrl);
    try {
      await conn.query(`INSERT IGNORE INTO \`${schema}\`.merchants (id, is_active) VALUES (?, 1)`, [id]);
    } finally {
      await conn.end();
    }
    return;
  }
  const r = await sbx.run(`${mysqlBin}/mysql --socket=/tmp/mysql.sock -uroot -e "INSERT IGNORE INTO merchants (id, is_active) VALUES ('${id}', 1)" app`);
  if (r.code) throw new Error(`preview merchant seed failed: ${r.err.slice(-200)}`);
}
