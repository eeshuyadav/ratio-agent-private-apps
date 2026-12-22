import path from 'node:path';
import { MCP_SERVER_NAME, SKILL_NAMES } from './protocol.ts';

export type StepKind = 'read' | 'edit' | 'run' | 'memory' | 'skill' | 'think' | 'tool';
export interface Step {
  readonly kind: StepKind;
  readonly label: string;
}
export type CommandClass = 'checks' | 'tests' | 'build' | 'other';

export const STEP_LABEL_MAX = 120;
const PATH_MAX = 80;
const SECRET_LIKE = /(sk-[A-Za-z0-9_-]{8,}|gh[pousr]_[A-Za-z0-9]{12,}|xox[abprs]-[A-Za-z0-9-]{8,}|AKIA[0-9A-Z]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{4,}|-----BEGIN|[A-Za-z0-9_=-]{32,}|(?=[A-Za-z0-9+/]{0,60}\d)(?=[A-Za-z0-9+/]{0,60}[A-Z])(?=[A-Za-z0-9+/]{0,60}[+/])[A-Za-z0-9+/]{40,}={0,2}|(?:secret|token|password|passwd|api[_-]?key|authorization)\s*[:=]\s*\S+|bearer\s+\S+)/i;
const SENSITIVE_NAME = /(^|\/)(\.env[^/]*|\.npmrc|\.netrc|\.git-credentials|id_[a-z0-9]+|[^/]*\.(pem|key|p12|pfx)|credentials[^/]*|secrets?[^/]*)$/i;

export const THINKING: Step = { kind: 'think', label: 'Thinking' };

const FALLBACK: Record<StepKind, string> = {
  read: 'Reading a file',
  edit: 'Editing a file',
  run: 'Running a command',
  memory: 'Saving memory',
  skill: 'Using a skill',
  think: 'Thinking',
  tool: 'Using a tool',
};

const clean = (s: string): string => s.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim();

export function looksSecret(s: string): boolean {
  return SECRET_LIKE.test(s);
}

export function safeLabel(kind: StepKind, label: string): string {
  const c = clean(label);
  if (!c || looksSecret(c)) return FALLBACK[kind];
  return [...c].length > STEP_LABEL_MAX ? `${[...c].slice(0, STEP_LABEL_MAX - 3).join('')}...` : c;
}

export function workspacePath(raw: unknown, workspace: string): string | null {
  if (typeof raw !== 'string' || raw === '' || raw.length > 4096) return null;
  const abs = path.resolve(workspace, raw);
  const rel = path.relative(workspace, abs);
  if (rel === '' || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  const posix = rel.split(path.sep).join('/');
  if (SENSITIVE_NAME.test(posix) || looksSecret(posix)) return null;
  return posix.length > PATH_MAX ? `.../${posix.slice(-(PATH_MAX - 4)).replace(/^[^/]*\//, '')}` : posix;
}

export function commandClass(raw: unknown): CommandClass {
  if (typeof raw !== 'string') return 'other';
  const c = raw.toLowerCase();
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?(check|checks|lint|typecheck)\b|\btsc\b|\beslint\b|\bbiome\b/.test(c)) return 'checks';
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?test\b|\bnode\s+--test\b|\bvitest\b|\bjest\b|\bplaywright\b/.test(c)) return 'tests';
  if (/\b(npm|pnpm|yarn)\s+(run\s+)?(build|pack|bundle)\b|\besbuild\b|\bvite\s+build\b/.test(c)) return 'build';
  return 'other';
}

const RUN_LABEL: Record<CommandClass, string> = { checks: 'Running checks', tests: 'Running tests', build: 'Building the app', other: 'Running a command' };

function rawStep(name: string, input: Record<string, unknown>, workspace: string): Step {
  const mcp = `mcp__${MCP_SERVER_NAME}__`;
  if (name.startsWith(mcp)) {
    switch (name.slice(mcp.length)) {
      case 'emit_message':
        return { kind: 'tool', label: 'Writing the reply' };
      case 'record_memory':
        return { kind: 'memory', label: 'Saving memory' };
      case 'request_provisioning':
        return { kind: 'tool', label: 'Asking the backend to provision' };
      case 'run_checks':
        return { kind: 'run', label: 'Running checks' };
      default:
        return { kind: 'tool', label: 'Using a tool' };
    }
  }
  switch (name) {
    case 'Read': {
      const p = workspacePath(input.file_path, workspace);
      if (p && /(^|\/)PLAN\.md$/.test(p)) return { kind: 'read', label: 'Reading the plan' };
      if (p?.startsWith('.builder/')) return { kind: 'read', label: 'Reading project notes' };
      return { kind: 'read', label: p ? `Reading ${p}` : 'Reading a reference file' };
    }
    case 'Write':
    case 'Edit': {
      const p = workspacePath(input.file_path, workspace);
      if (p?.startsWith('.builder/')) return { kind: 'memory', label: 'Updating project notes' };
      return { kind: 'edit', label: p ? `Editing ${p}` : 'Editing a file' };
    }
    case 'Glob':
    case 'Grep':
      return { kind: 'read', label: 'Searching the code' };
    case 'Bash':
      return { kind: 'run', label: RUN_LABEL[commandClass(input.command)] };
    case 'Skill': {
      const s = typeof input.skill === 'string' ? input.skill.replace(/^.*:/, '') : '';
      return { kind: 'skill', label: (SKILL_NAMES as readonly string[]).includes(s) ? `Using skill: ${s}` : 'Using a skill' };
    }
    case 'TodoWrite':
      return { kind: 'think', label: 'Planning the next steps' };
    default:
      return { kind: 'tool', label: 'Using a tool' };
  }
}

export function stepForTool(name: string, input: unknown, workspace: string): Step {
  const s = rawStep(name, typeof input === 'object' && input !== null && !Array.isArray(input) ? (input as Record<string, unknown>) : {}, workspace);
  return { kind: s.kind, label: safeLabel(s.kind, s.label) };
}
