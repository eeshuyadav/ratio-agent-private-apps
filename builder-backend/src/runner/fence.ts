import { realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import type { HookCallback, HookJSONOutput } from '@anthropic-ai/claude-agent-sdk';
import { type DenyClass, type FenceScope, MCP_SERVER_NAME, MCP_TOOLS, SKILL_NAMES } from './protocol.ts';

export type Verdict = { readonly ok: true } | { readonly ok: false; readonly cls: DenyClass };

export const DENY_REASON = 'This action is not available in the builder workspace. Use files inside the app workspace only.';

const ALLOW: Verdict = { ok: true };
const deny = (cls: DenyClass): Verdict => ({ ok: false, cls });

const KEYS: Readonly<Record<string, ReadonlySet<string>>> = {
  Read: new Set(['file_path', 'offset', 'limit', 'pages', 'allow_large']),
  Write: new Set(['file_path', 'content']),
  Edit: new Set(['file_path', 'old_string', 'new_string', 'replace_all']),
  Glob: new Set(['pattern', 'path']),
  Grep: new Set(['pattern', 'path', 'glob', 'output_mode', '-B', '-A', '-C', 'context', '-n', '-i', '-o', 'type', 'head_limit', 'offset', 'multiline']),
  Bash: new Set(['command', 'timeout', 'description', 'run_in_background', 'dangerouslyDisableSandbox', 'allowed_domains']),
  Skill: new Set(['skill', 'args']),
  TodoWrite: new Set(['todos']),
};

const MCP_ALLOWED = new Set(MCP_TOOLS.map((t) => `mcp__${MCP_SERVER_NAME}__${t}`));
const MAX_INPUT_BYTES = 64 * 1024;
const MAX_DEPTH = 32;
const MAX_PATH_STRING = 16 * 1024;

const NET_TOOLS = ['curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'rsync', 'telnet', 'ftp', 'socat', 'nmap', 'dig', 'nslookup', 'aria2c', 'openssl', 'lynx', 'w3m'];
const SHELLS = ['sh', 'bash', 'zsh', 'dash', 'ksh', 'mksh', 'fish', 'csh', 'tcsh', 'busybox'];
const CMD_WORDS = [...NET_TOOLS, ...SHELLS, 'sudo', 'su', 'doas', 'printenv', 'eval', 'mount', 'umount', 'docker', 'podman', 'nsenter', 'chroot', 'unshare'];
const DENY_CMDS = new Set([...CMD_WORDS, 'env', 'set', 'export', 'declare', 'typeset', 'compgen', 'exec', 'source', '.', 'xargs', 'crontab', 'pushd', 'popd']);
const WRAPPERS = new Set(['time', 'nice', 'nohup', 'timeout', 'command', 'builtin', 'stdbuf', 'ionice']);
const BAD_ASSIGN = /^(PATH|HOME|TMPDIR|LD_[A-Z_]+|DYLD_[A-Z_]+|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|SHELL|GIT_[A-Z_]+|NPM_CONFIG_[A-Z_]+|npm_config_[a-z_]+|CLAUDE_[A-Z_]+|ANTHROPIC_[A-Z_]+)=/;
const INLINE: Readonly<Record<string, RegExp>> = {
  node: /^(-[a-zA-Z]*[ep][a-zA-Z]*|--eval(=.*)?|--print(=.*)?)$/,
  nodejs: /^(-[a-zA-Z]*[ep][a-zA-Z]*|--eval(=.*)?|--print(=.*)?)$/,
  bun: /^(-e|--eval|-p|--print)$/,
  deno: /^(eval|repl)$/,
  python: /^-[a-zA-Z]*c$/,
  python3: /^-[a-zA-Z]*c$/,
  perl: /^-[a-zA-Z]*[eE]$/,
  ruby: /^-[a-zA-Z]*e$/,
  php: /^-[a-zA-Z]*r$/,
};
const NODE_NO_SCRIPT_OK = new Set(['--version', '-v', '--help', '-h', '--test']);
const GIT_DENY = new Set(['push', 'clone', 'fetch', 'pull', 'remote', 'submodule', 'ls-remote', 'config', 'daemon', 'send-email', 'request-pull', 'credential', 'archive', 'bundle', 'filter-branch']);
const NPM_DENY = new Set(['publish', 'unpublish', 'config', 'login', 'logout', 'adduser', 'token', 'whoami', 'owner', 'access', 'deprecate', 'dist-tag']);
const NPX_ALLOW = new Set(['tsc', 'tsx', 'vitest', 'biome', '@biomejs/biome', 'eslint', 'prettier', 'vite']);
const WRITE_ALL = new Set(['tee', 'mkdir', 'touch', 'rm', 'rmdir', 'truncate', 'shred', 'unlink']);
const WRITE_AFTER_FIRST = new Set(['chmod', 'chown', 'chgrp']);
const WRITE_LAST = new Set(['cp', 'mv', 'install', 'ln']);
const BAD_SUBSTRINGS = ['/proc/', '/proc ', '.ssh', '.aws', '.claude', 'ANTHROPIC_', 'CLAUDE_CODE_OAUTH', 'AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'BUILDER_FAKE', '/etc/shadow', '/sys/', 'environ'];
const SAFE_ABS_PREFIXES = ['/usr/', '/bin/'];
const SAFE_ABS_EXACT = new Set(['/usr', '/bin', '/dev/null', '/dev/stdout', '/dev/stderr']);
const DEV_SINKS = new Set(['/dev/null', '/dev/stdout', '/dev/stderr']);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

function expandHome(p: string): string {
  return p === '~' || p.startsWith('~/') ? path.join(homedir(), p.slice(1)) : p;
}

function realish(p: string): string {
  let cur = p;
  const tail: string[] = [];
  for (;;) {
    try {
      const r = realpathSync(cur);
      return tail.length ? path.join(r, ...tail.reverse()) : r;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return p;
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

function within(p: string, root: string, fold = false): boolean {
  const a = fold ? p.toLowerCase() : p;
  const b = fold ? root.toLowerCase() : root;
  return a === b || a.startsWith(b.endsWith(path.sep) ? b : b + path.sep);
}

interface Roots {
  readonly ws: readonly string[];
  readonly read: readonly string[];
  readonly protectedW: readonly string[];
  readonly writable: readonly string[];
  readonly secret: readonly string[];
}

function both(p: string): string[] {
  const abs = path.resolve(expandHome(p));
  const real = realish(abs);
  return real === abs ? [abs] : [abs, real];
}

function rootsOf(scope: FenceScope): Roots {
  const many = (xs: readonly string[]) => xs.flatMap(both);
  return {
    ws: both(scope.workspace),
    read: many(scope.readRoots),
    protectedW: many(scope.protectedWrites),
    writable: many(scope.writableBuilderFiles),
    secret: many(scope.secretPaths),
  };
}

type Normal = { readonly ok: true; readonly forms: readonly string[] } | { readonly ok: false; readonly cls: DenyClass };

function normalize(scope: FenceScope, raw: unknown): Normal {
  if (typeof raw !== 'string' || raw === '' || raw.length > MAX_PATH_STRING) return { ok: false, cls: 'bad_arg' };
  if (raw.includes('\0') || raw.startsWith('~')) return { ok: false, cls: 'outside_root' };
  if (raw.split(/[\\/]+/).includes('..')) return { ok: false, cls: 'outside_root' };
  const abs = path.isAbsolute(raw) ? path.resolve(raw) : path.resolve(scope.workspace, raw);
  const real = realish(abs);
  return { ok: true, forms: real === abs ? [abs] : [abs, real] };
}

function secretName(p: string, forWrite: boolean): boolean {
  const b = path.basename(p).toLowerCase();
  if (b === '.env') return true;
  if (b.startsWith('.env.')) return !(forWrite && b === '.env.example');
  if (b.endsWith('.pem') || b.endsWith('.key') || b.startsWith('id_rsa') || b.startsWith('id_ed25519')) return true;
  return b === '.npmrc' || b === '.netrc' || b === '.git-credentials';
}

function judgePath(scope: FenceScope, roots: Roots, raw: unknown, mode: 'read' | 'write'): Verdict {
  const n = normalize(scope, raw);
  if (!n.ok) return deny(n.cls);
  const forms = n.forms;
  if (forms.some((f) => roots.secret.some((s) => within(f, s, true)))) return deny('secret');
  if (forms.some((f) => secretName(f, mode === 'write'))) return deny('secret');
  if (mode === 'write') {
    if (!forms.every((f) => roots.ws.some((w) => within(f, w)))) return deny('outside_root');
    const exact = forms.some((f) => roots.writable.some((w) => f.toLowerCase() === w.toLowerCase()));
    if (!exact && forms.some((f) => roots.protectedW.some((pr) => within(f, pr, true)))) return deny('protected');
    return ALLOW;
  }
  const allowed = [...roots.ws, ...roots.read];
  if (!forms.every((f) => allowed.some((r) => within(f, r)))) return deny('outside_root');
  return ALLOW;
}

function depthOf(v: unknown, d = 0): number {
  if (d > MAX_DEPTH) return d;
  if (Array.isArray(v)) return v.reduce<number>((m, x) => Math.max(m, depthOf(x, d + 1)), d + 1);
  if (isObj(v)) return Object.values(v).reduce<number>((m, x) => Math.max(m, depthOf(x, d + 1)), d + 1);
  return d;
}

function tooLarge(v: unknown): boolean {
  let s: string;
  try {
    s = JSON.stringify(v) ?? '';
  } catch {
    return true;
  }
  return Buffer.byteLength(s, 'utf8') > MAX_INPUT_BYTES || depthOf(v) > MAX_DEPTH;
}

function judgeGlobPattern(p: unknown): Verdict {
  if (typeof p !== 'string' || p === '' || p.length > MAX_PATH_STRING) return deny('bad_arg');
  if (p.includes('\0') || p.startsWith('/') || p.startsWith('~') || p.startsWith('\\')) return deny('outside_root');
  if (p.split(/[\\/]+/).includes('..') || p.includes('..')) return deny('outside_root');
  if (/[{,(|]\s*[\\/]/.test(p) || /^[{(@!+*?]\(/.test(p) || /\[[^\]]*\//.test(p)) return deny('outside_root');
  return ALLOW;
}

function wordRe(words: readonly string[]): RegExp {
  return new RegExp(`(^|[\\s;&|()\`$!{}<>/])(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[\\s;&|()\`<>])`);
}

const CMD_RE = wordRe(CMD_WORDS);
const EXPANSION_RE = /\$[A-Za-z_{(\[0-9@*#?!$-]|`|[<>]\(/;
const DECODE_RE = /\bbase64\b[^|;&\n]*\s(-d|-D|--decode)\b|\bxxd\b[^|;&\n]*\s-r\b|\buudecode\b/;
const RM_ROOT_RE = /\brm\s+(-[^\s]+\s+)*(\/|\/\*|~|\$HOME)(\s|$)/;
const PUBLISH_RE = /\b(npm|pnpm|yarn)\s+publish\b|\bgit\s+push\b/;
const DOTENV_RE = /(^|[^A-Za-z0-9_])\.env($|[^A-Za-z0-9_-]|\.)/;
const ABS_RE = /(?:^|[\s=:'"(<>|;&,`])(\/[^\s'";|&<>()`,]*)/g;

type Tok = { readonly k: 'w' | 'op' | 'redir'; readonly v: string };

function lex(cmd: string): Tok[] | null {
  const out: Tok[] = [];
  let cur = '';
  let has = false;
  const push = () => {
    if (has) out.push({ k: 'w', v: cur });
    cur = '';
    has = false;
  };
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i] as string;
    if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) return null;
      cur += cmd.slice(i + 1, j);
      has = true;
      i = j;
    } else if (c === '"') {
      let j = i + 1;
      for (; j < cmd.length && cmd[j] !== '"'; j++) {
        if (cmd[j] === '\\' && j + 1 < cmd.length) j++;
        cur += cmd[j];
      }
      if (j >= cmd.length) return null;
      has = true;
      i = j;
    } else if (c === '\\') {
      if (i + 1 < cmd.length && cmd[i + 1] !== '\n') {
        cur += cmd[i + 1];
        has = true;
      }
      i++;
    } else if (c === ' ' || c === '\t') {
      push();
    } else if (c === '\n' || c === ';' || c === '(' || c === ')' || c === '{' || c === '}') {
      push();
      out.push({ k: 'op', v: c });
    } else if (c === '&' && cmd[i + 1] === '>') {
      push();
      let v = '&>';
      i++;
      while (cmd[i + 1] === '>') {
        v += '>';
        i++;
      }
      out.push({ k: 'redir', v });
    } else if (c === '&' || c === '|') {
      push();
      const two = cmd.slice(i, i + 2);
      if (two === '&&' || two === '||' || two === '|&') {
        out.push({ k: 'op', v: two });
        i++;
      } else out.push({ k: 'op', v: c });
    } else if (c === '>' || c === '<') {
      if (has && /^\d+$/.test(cur)) {
        cur = '';
        has = false;
      } else push();
      let v = c;
      while (cmd[i + 1] === '>' || cmd[i + 1] === '<' || cmd[i + 1] === '|' || cmd[i + 1] === '&') {
        v += cmd[i + 1];
        i++;
      }
      out.push({ k: 'redir', v });
    } else {
      cur += c;
      has = true;
    }
  }
  push();
  return out;
}

const RISKY = deny('risky_bash');
const positional = (args: readonly string[]): string[] => args.filter((a) => !a.startsWith('-'));

function judgeWrite(scope: FenceScope, roots: Roots, target: string): Verdict {
  if (DEV_SINKS.has(target)) return ALLOW;
  return judgePath(scope, roots, target, 'write');
}

function firstBad(vs: readonly Verdict[]): Verdict {
  return vs.find((v) => !v.ok) ?? ALLOW;
}

function judgeSimple(scope: FenceScope, roots: Roots, words: readonly string[]): Verdict {
  let i = 0;
  while (i < words.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(words[i] as string)) {
    if (BAD_ASSIGN.test(words[i] as string)) return RISKY;
    i++;
  }
  if (i >= words.length) return ALLOW;
  const name = path.basename(words[i] as string);
  const args = words.slice(i + 1);
  if (WRAPPERS.has(name)) {
    let j = 0;
    while (j < args.length && (args[j] as string).startsWith('-')) j++;
    if (name === 'timeout' && j < args.length && /^\d/.test(args[j] as string)) j++;
    return judgeSimple(scope, roots, args.slice(j));
  }
  if (DENY_CMDS.has(name)) return RISKY;
  const inline = INLINE[name];
  if (inline) {
    if (args.some((a) => inline.test(a))) return RISKY;
    const hasScript = positional(args).length > 0;
    if (!hasScript && !args.some((a) => NODE_NO_SCRIPT_OK.has(a) || a.startsWith('--test'))) return RISKY;
  }
  if (name === 'find' && args.some((a) => /^-(exec|execdir|ok|okdir|fprint|fprintf|fls)$/.test(a))) return RISKY;
  if (name === 'awk' || name === 'gawk' || name === 'mawk') {
    if (args.some((a) => /system\s*\(|\|\s*getline|print[^;]*[>|]/.test(a))) return RISKY;
  }
  if (name === 'git') {
    if (args.some((a) => a === '-c' || a.startsWith('--exec-path') || a.startsWith('--upload-pack') || a.startsWith('--receive-pack'))) return RISKY;
    const sub = positional(args)[0];
    if (sub && GIT_DENY.has(sub)) return RISKY;
  }
  if (name === 'npm' || name === 'pnpm' || name === 'yarn') {
    const sub = positional(args)[0];
    if (sub && NPM_DENY.has(sub)) return RISKY;
  }
  if (name === 'npx') {
    const at = args.findIndex((a) => !a.startsWith('-'));
    const own = at < 0 ? args : args.slice(0, at);
    if (own.some((a) => a === '-c' || a === '--call' || a === '-p' || a.startsWith('--package'))) return RISKY;
    const pkg = at < 0 ? undefined : args[at];
    if (!pkg || !NPX_ALLOW.has(pkg)) return RISKY;
  }
  if (name === 'cd') {
    const dest = positional(args);
    if (dest.length !== 1 || args.includes('-')) return RISKY;
    return judgePath(scope, roots, dest[0], 'read');
  }
  if (WRITE_ALL.has(name)) {
    const ops = name === 'truncate' ? args.filter((a, k) => !a.startsWith('-') && !/^(-s|--size)$/.test(args[k - 1] ?? '')) : positional(args);
    return firstBad(ops.map((t) => judgeWrite(scope, roots, t)));
  }
  if (WRITE_AFTER_FIRST.has(name)) return firstBad(positional(args).slice(1).map((t) => judgeWrite(scope, roots, t)));
  if (WRITE_LAST.has(name)) {
    const tIdx = args.findIndex((a) => a === '-t' || a === '--target-directory');
    const tEq = args.find((a) => a.startsWith('--target-directory='));
    const ops = positional(args.filter((_, k) => k !== tIdx + 1 || tIdx < 0));
    const target = tIdx >= 0 ? args[tIdx + 1] : tEq ? tEq.slice('--target-directory='.length) : ops.at(-1);
    if (!target) return RISKY;
    const sources = tIdx >= 0 || tEq ? ops : ops.slice(0, -1);
    return firstBad([judgeWrite(scope, roots, target), ...sources.map((src) => judgePath(scope, roots, src, 'read'))]);
  }
  if (name === 'dd') {
    return firstBad(
      args.flatMap((a) => (a.startsWith('of=') ? [judgeWrite(scope, roots, a.slice(3))] : a.startsWith('if=') ? [judgePath(scope, roots, a.slice(3), 'read')] : [])),
    );
  }
  if (name === 'sed' && args.some((a) => /^(-i|--in-place)/.test(a) || /^-[a-zA-Z]*i/.test(a))) {
    const files = positional(args);
    const scripted = args.some((a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'));
    return firstBad((scripted ? files : files.slice(1)).map((t) => judgeWrite(scope, roots, t)));
  }
  return ALLOW;
}

function judgeBash(scope: FenceScope, roots: Roots, input: Record<string, unknown>): Verdict {
  const cmd = input.command;
  if (typeof cmd !== 'string' || cmd.trim() === '') return deny('bad_arg');
  if (input.run_in_background === true || input.dangerouslyDisableSandbox === true) return RISKY;
  if (input.allowed_domains !== undefined && !(Array.isArray(input.allowed_domains) && input.allowed_domains.length === 0)) return RISKY;
  if (input.timeout !== undefined && typeof input.timeout !== 'number') return deny('bad_arg');
  if (cmd.includes('\0') || cmd.length > MAX_PATH_STRING) return RISKY;
  if (EXPANSION_RE.test(cmd) || DECODE_RE.test(cmd) || CMD_RE.test(cmd) || RM_ROOT_RE.test(cmd) || PUBLISH_RE.test(cmd)) return RISKY;
  if (DOTENV_RE.test(cmd)) return RISKY;
  if (BAD_SUBSTRINGS.some((s) => cmd.includes(s))) return RISKY;
  if (scope.secretPaths.some((s) => s && cmd.includes(s)) || roots.secret.some((s) => cmd.includes(s))) return RISKY;
  for (const m of cmd.matchAll(ABS_RE)) {
    const p = m[1] as string;
    if (SAFE_ABS_EXACT.has(p)) continue;
    if (SAFE_ABS_PREFIXES.some((pre) => p.startsWith(pre))) continue;
    if (roots.ws.some((w) => within(path.resolve(p), w))) continue;
    if (roots.read.some((r) => within(path.resolve(p), r))) continue;
    return RISKY;
  }
  const toks = lex(cmd);
  if (!toks) return RISKY;
  for (const t of toks) {
    if (t.k !== 'w') continue;
    if (t.v.startsWith('~')) return RISKY;
    if (t.v.split(/[\\/]+/).includes('..')) return deny('outside_root');
  }
  let words: string[] = [];
  const segments: string[][] = [];
  for (let k = 0; k < toks.length; k++) {
    const t = toks[k] as Tok;
    if (t.k === 'op') {
      segments.push(words);
      words = [];
      continue;
    }
    if (t.k === 'redir') {
      const next = toks[k + 1];
      if (!next || next.k !== 'w') return RISKY;
      k++;
      if (t.v.startsWith('<<')) continue;
      if (t.v.endsWith('&') && /^(\d+|-)$/.test(next.v)) continue;
      const v = t.v.includes('>') ? judgeWrite(scope, roots, next.v) : judgePath(scope, roots, next.v, 'read');
      if (!v.ok) return v;
      continue;
    }
    words.push(t.v);
  }
  segments.push(words);
  return firstBad(segments.map((seg) => judgeSimple(scope, roots, seg)));
}

export function judgeToolCall(scope: FenceScope, tool: unknown, input: unknown): Verdict {
  if (typeof tool !== 'string' || tool === '') return deny('unknown_tool');
  if (tool.startsWith('mcp__')) {
    if (!MCP_ALLOWED.has(tool)) return deny('unknown_tool');
    if (!isObj(input)) return deny('bad_arg');
    return tooLarge(input) ? deny('too_large') : ALLOW;
  }
  const keys = Object.prototype.hasOwnProperty.call(KEYS, tool) ? KEYS[tool] : undefined;
  if (!keys) return deny('unknown_tool');
  if (!isObj(input)) return deny('bad_arg');
  if (Object.keys(input).some((k) => !keys.has(k))) return deny('unknown_arg');
  const roots = rootsOf(scope);
  switch (tool) {
    case 'Read':
      return judgePath(scope, roots, input.file_path, 'read');
    case 'Write':
    case 'Edit':
      return judgePath(scope, roots, input.file_path, 'write');
    case 'Glob': {
      const v = input.path === undefined ? ALLOW : judgePath(scope, roots, input.path, 'read');
      return v.ok ? judgeGlobPattern(input.pattern) : v;
    }
    case 'Grep': {
      if (typeof input.pattern !== 'string' || input.pattern.length > MAX_PATH_STRING) return deny('bad_arg');
      const v = input.path === undefined ? ALLOW : judgePath(scope, roots, input.path, 'read');
      if (!v.ok) return v;
      return input.glob === undefined ? ALLOW : judgeGlobPattern(input.glob);
    }
    case 'Bash':
      return judgeBash(scope, roots, input);
    case 'Skill':
      return typeof input.skill === 'string' && (SKILL_NAMES as readonly string[]).includes(input.skill) ? ALLOW : deny('bad_arg');
    case 'TodoWrite':
      return Array.isArray(input.todos) && !tooLarge(input) ? ALLOW : deny('bad_arg');
    default:
      return deny('unknown_tool');
  }
}

function denyOutput(): HookJSONOutput {
  return { hookSpecificOutput: { hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: DENY_REASON } };
}

export function makeFenceHook(scope: FenceScope, onDeny?: (tool: string, cls: DenyClass) => void): HookCallback {
  return async (input) => {
    let tool = 'other';
    let verdict: Verdict;
    try {
      if (input.hook_event_name !== 'PreToolUse') return {};
      const name: unknown = input.tool_name;
      tool = typeof name === 'string' && /^[A-Za-z0-9_]{1,128}$/.test(name) ? name : 'other';
      verdict = judgeToolCall(scope, name, input.tool_input);
    } catch {
      verdict = deny('error');
    }
    if (verdict.ok) return {};
    try {
      onDeny?.(tool, verdict.cls);
    } catch {}
    return denyOutput();
  };
}
