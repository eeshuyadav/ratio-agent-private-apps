import { chmodSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { jwtExp } from '../src/auth.ts';

const repo = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
const out = process.env.DEV_PORTAL_SESSION_FILE ?? resolve(repo, 'data/dev-portal-session.json');
const base = (process.env.DEV_PORTAL_API ?? 'https://api-dev.ratio.store/sandbox/aes/api/v1').replace(/\/+$/, '');

function ask(q: string, hidden = false): Promise<string> {
  return new Promise((done) => {
    if (!hidden) {
      const rl = createInterface({ input: process.stdin, output: process.stdout });
      rl.question(q, (a) => {
        rl.close();
        done(a.trim());
      });
      return;
    }
    if (!process.stdin.isTTY) throw new Error('run this in an interactive terminal');
    process.stdout.write(q);
    const stdin = process.stdin;
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
    let value = '';
    const onData = (ch: string) => {
      if (ch === '\r' || ch === '\n') {
        stdin.setRawMode(false);
        stdin.pause();
        stdin.off('data', onData);
        process.stdout.write('\n');
        done(value);
      } else if (ch === '\u0003') {
        process.exit(130);
      } else if (ch === '\u007f') {
        value = value.slice(0, -1);
      } else {
        value += ch;
      }
    };
    stdin.on('data', onData);
  });
}

const ist = (s: number) => new Date((s + 19800) * 1000).toISOString().replace('T', ' ').slice(0, 16) + ' IST';

const email = process.env.DEV_PORTAL_EMAIL || (await ask('Developer portal email: '));
const password = await ask('Password (hidden): ', true);
const res = await fetch(`${base}/developers/signin`, {
  method: 'POST',
  headers: { 'content-type': 'application/json' },
  body: JSON.stringify({ email, password }),
});
const body = (await res.json().catch(() => null)) as Record<string, any> | null;
const data = (body?.data ?? body) as Record<string, any> | null;
const token: string | undefined = data?.accessToken;
if (!res.ok || !token) {
  console.error(`sign-in failed: HTTP ${res.status}${body?.message ? `, ${String(body.message).slice(0, 120)}` : ''}`);
  process.exit(1);
}
const exp = jwtExp(token);
const developerId: string | undefined = data?.developer?.id;
const agencyId: string | undefined = data?.developer?.agency?.id ?? data?.developer?.agencies?.[0]?.id;
mkdirSync(dirname(out), { recursive: true });
writeFileSync(out, JSON.stringify({ baseUrl: base, accessToken: token, exp, developerId, agencyId }), { mode: 0o600 });
chmodSync(out, 0o600);
const check = await fetch(`${base}/developers/profile`, { headers: { authorization: `Bearer ${token}`, ...(agencyId ? { 'x-agency-id': agencyId } : {}) } });
console.log(`saved session to ${out} (mode 600)`);
console.log(`expires: ${exp ? ist(exp) : 'unknown'}; developer id: ${developerId ?? 'unknown'}; agency: ${agencyId ?? 'none'}; profile check with bearer: HTTP ${check.status}`);
