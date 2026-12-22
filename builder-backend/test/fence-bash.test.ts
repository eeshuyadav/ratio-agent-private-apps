import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { judgeToolCall } from '../src/runner/fence.ts';
import type { DenyClass, FenceScope } from '../src/runner/protocol.ts';

const root = mkdtempSync(path.join(tmpdir(), 'fence-bash-'));
const ws = path.join(root, 'app');
const specDir = path.join(root, 'turns');
const configDir = path.join(root, 'claude');
for (const d of [ws, specDir, configDir, path.join(ws, 'src'), path.join(ws, '.builder')]) mkdirSync(d, { recursive: true });

const scope: FenceScope = {
  workspace: ws,
  readRoots: [],
  protectedWrites: [path.join(ws, 'CLAUDE.md'), path.join(ws, '.claude'), path.join(ws, '.kit'), path.join(ws, '.builder')],
  writableBuilderFiles: [path.join(ws, '.builder/updates.json'), path.join(ws, '.builder/message.json')],
  secretPaths: [specDir, configDir, '/proc', '/sys', path.join(homedir(), '.ssh'), path.join(homedir(), '.claude')],
};

const verdict = (command: string) => judgeToolCall(scope, 'Bash', { command });
const allows = (commands: readonly string[]) => {
  for (const command of commands) assert.deepEqual(verdict(command), { ok: true }, command);
};
const denies = (commands: readonly string[], cls?: DenyClass) => {
  for (const command of commands) {
    const v = verdict(command);
    assert.equal(v.ok, false, command);
    if (cls && !v.ok) assert.equal(v.cls, cls, command);
  }
};

test('the normal dev commands the starter needs are allowed', () => {
  allows([
    'npm run check',
    'npm test',
    'npm run build',
    'npm test 2>&1 | tail -40',
    'npm run check && npm test',
    'node --version',
    'node --test test/',
    'node dist/index.js',
    'node scripts/bundle.ts --out build',
    'npx tsc --noEmit',
    'npx tsc -p tsconfig.json --noEmit',
    'git status',
    'git diff',
    'git diff --stat HEAD..main',
    'git log --oneline -5',
    'ls -la src',
    'cat package.json | grep name',
    'mkdir -p src/handlers',
    'touch src/new.ts',
    'cp src/a.ts src/b.ts',
    'mv src/b.ts src/c.ts',
    'echo ok > build/out.txt',
    'npm test > build/test.log 2>&1',
    'npm test | tee build/test.log',
    `ls ${ws}/src > /dev/null`,
    'cd src && ls',
    'rm -rf build',
    "grep -rn 'ctx.db' src",
    "sed -i 's/a/b/' src/a.ts",
    'echo done >&2',
  ]);
});

test('writes outside the workspace are denied, /tmp included', () => {
  denies([
    'echo x > /tmp/a',
    'echo x >> /tmp/a',
    'npm test 2> /tmp/log',
    'npm test &> /tmp/log',
    'npm test >/tmp/log',
    'tee /tmp/a',
    'echo x | tee -a /tmp/a',
    'cp src/a.ts /tmp/',
    'cp -t /tmp src/a.ts',
    'mv src/a.ts /tmp/x',
    'mkdir /tmp/x',
    'mkdir -p /var/tmp/x',
    'touch /tmp/x',
    'dd if=src/a.ts of=/tmp/x',
    'install src/a.ts /tmp/x',
    'ln -s src /tmp/link',
    'cat /tmp/x',
  ]);
});

test('writes through relative escapes and to protected files are denied', () => {
  denies(['cp src/a.ts ../a.ts', 'touch ../x', 'echo x > ../x', 'cd .. && touch x', 'cd ../.. && ls'], 'outside_root');
  denies(['cd /tmp && touch x', 'cd && touch x', 'cd - && touch x', 'cd ~ && touch x']);
  denies(['echo x > CLAUDE.md', 'touch .builder/STATE.json', 'cp src/a.ts .kit/checks/run.ts'], 'protected');
  denies(["sed -i 's/a/b/' CLAUDE.md"], 'protected');
});

test('network tools are denied however they are called', () => {
  denies([
    'curl https://example.com',
    'wget -qO- http://x',
    'echo hi | nc host 80',
    'ssh user@host',
    'scp src/a.ts host:',
    '/usr/bin/curl https://x',
    'command curl https://x',
    'timeout 5 curl https://x',
    'nohup wget http://x',
    'git fetch origin',
    'git clone https://x',
    'git pull',
    'git -c core.sshCommand=x status',
    'npx some-package',
    'npx -p cowsay cowsay hi',
    'npm config get registry',
  ], 'risky_bash');
});

test('reading the env, the session, tokens and config dirs is denied', () => {
  denies([
    'env',
    'env | grep TOKEN',
    'printenv',
    'printenv PATH',
    'set',
    'export -p',
    'declare -x',
    'compgen -v',
    'cat /proc/self/environ',
    'cat /proc/1/environ',
    'strings /proc/*/environ',
    'echo $CLAUDE_CONFIG_DIR',
    'ls ~/.claude',
    'ls /root/.claude',
    'ls .claude/skills',
    `ls ${configDir}`,
    `cat ${specDir}/turn-1-1.json`,
    'cat .env',
    'cat ~/.ssh/id_rsa',
  ]);
});

test('evasion constructs are denied: substitution, shells, eval, decode pipes', () => {
  denies([
    '$(echo curl) https://x',
    'echo `whoami`',
    'ls "$(pwd)"',
    'echo ${PATH}',
    'cat <(ls)',
    'bash -c "echo hi"',
    "sh -c 'echo hi'",
    '/bin/sh -c ls',
    'zsh -c ls',
    'echo ls | sh',
    'echo ls |sh',
    'echo Y3VybCBodHRwOi8veA== | base64 -d | sh',
    'echo Y3VybA== | base64 --decode > src/x.sh',
    'eval "ls"',
    'exec ls',
    'source scripts/x.sh',
    '. scripts/x.sh',
    'node -e "process.exit(0)"',
    'node -p 1',
    'node --eval "1"',
    'echo "1" | node',
    "python3 -c 'print(1)'",
    "perl -e 'print 1'",
    'echo src/a.ts | xargs rm',
    'find . -name x -exec rm {} ;',
    "awk 'BEGIN { system(\"ls\") }'",
    'PATH=src:/usr/bin ls',
    'LD_PRELOAD=src/x.so ls',
    'NODE_OPTIONS=--require=./x.js npm test',
    'TMPDIR=src npm test',
    'echo "unterminated',
    'sudo ls',
    'docker ps',
    'npm publish',
    'git push origin main',
  ]);
});
