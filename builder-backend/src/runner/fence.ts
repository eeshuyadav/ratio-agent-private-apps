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

const NET_TOOLS = ['curl', 'wget', 'nc', 'ncat', 'netcat', 'ssh', 'scp', 'sftp', 'rsync', 'telnet', 'ftp', 'socat', 'nmap', 'dig', 'nslookup'];
const CMD_WORDS = [...NET_TOOLS, 'sudo', 'su', 'printenv', 'mount', 'umount', 'docker', 'podman', 'nsenter', 'chroot'];
const BAD_SUBSTRINGS = ['/proc/', '/proc ', '.ssh', '.aws', 'ANTHROPIC_', 'CLAUDE_CODE_OAUTH', 'AUTH_TOKEN', 'CLAUDE_CONFIG_DIR', 'BUILDER_FAKE', '/etc/shadow', '/sys/'];
const SAFE_ABS_PREFIXES = ['/usr/', '/bin/', '/tmp/'];
const SAFE_ABS_EXACT = new Set(['/usr', '/bin', '/tmp', '/dev/null', '/dev/stdout', '/dev/stderr']);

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
  return new RegExp(`(^|[\\s;&|()\`$!{}<>])(?:${words.map((w) => w.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})(?=$|[\\s;&|()\`<>])`);
}

const CMD_RE = wordRe(CMD_WORDS);
const ENV_ALONE_RE = /(^|[;&|(`]|\$\()\s*(env|set|export\s+-p|declare\s+-x|compgen\s+-v)\s*($|[;&|)`])/;
const RM_ROOT_RE = /\brm\s+(-[^\s]+\s+)*(\/|\/\*|~|\$HOME)(\s|$)/;
const CHMOD_ROOT_RE = /\bchmod\s+(-[^\s]+\s+)*[0-7]*777\s+\/(\s|$)/;
const PUBLISH_RE = /\b(npm|pnpm|yarn)\s+publish\b|\bgit\s+push\b/;
const DOTENV_RE = /(^|[^A-Za-z0-9_])\.env($|[^A-Za-z0-9_-]|\.)/;
const ABS_RE = /(?:^|[\s=:'"(<>|;&,`])(\/[^\s'";|&<>()`,]*)/g;

function judgeBash(scope: FenceScope, roots: Roots, input: Record<string, unknown>): Verdict {
  const cmd = input.command;
  if (typeof cmd !== 'string' || cmd.trim() === '') return deny('bad_arg');
  if (input.run_in_background === true || input.dangerouslyDisableSandbox === true) return deny('risky_bash');
  if (input.allowed_domains !== undefined && !(Array.isArray(input.allowed_domains) && input.allowed_domains.length === 0)) return deny('risky_bash');
  if (input.timeout !== undefined && typeof input.timeout !== 'number') return deny('bad_arg');
  if (cmd.includes('\0')) return deny('risky_bash');
  if (CMD_RE.test(cmd) || ENV_ALONE_RE.test(cmd) || RM_ROOT_RE.test(cmd) || CHMOD_ROOT_RE.test(cmd) || PUBLISH_RE.test(cmd)) return deny('risky_bash');
  if (DOTENV_RE.test(cmd)) return deny('risky_bash');
  if (BAD_SUBSTRINGS.some((s) => cmd.includes(s))) return deny('risky_bash');
  if (/(^|[\s'"=:])~\//.test(cmd) || cmd.includes('$HOME') || cmd.includes('${HOME}')) return deny('risky_bash');
  if (scope.secretPaths.some((s) => s && cmd.includes(s)) || roots.secret.some((s) => cmd.includes(s))) return deny('risky_bash');
  for (const m of cmd.matchAll(ABS_RE)) {
    const p = m[1] as string;
    if (SAFE_ABS_EXACT.has(p)) continue;
    if (SAFE_ABS_PREFIXES.some((pre) => p.startsWith(pre))) continue;
    if (roots.ws.some((w) => within(path.resolve(p), w))) continue;
    if (roots.read.some((r) => within(path.resolve(p), r))) continue;
    return deny('risky_bash');
  }
  return ALLOW;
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
