import type { StepKind } from './steps.ts';

export const RUNNER_PROTOCOL = 1;

export const MCP_SERVER_NAME = 'builder';
export const MCP_TOOLS = ['emit_message', 'record_memory', 'request_provisioning', 'run_checks'] as const;
export type McpToolName = (typeof MCP_TOOLS)[number];
export const mcpToolId = (t: McpToolName): string => `mcp__${MCP_SERVER_NAME}__${t}`;

export const BUILTIN_TOOLS = ['Read', 'Write', 'Edit', 'Glob', 'Grep', 'Bash', 'Skill', 'TodoWrite'] as const;
export const DISALLOWED_TOOLS = ['WebFetch', 'WebSearch', 'Task', 'Agent', 'NotebookEdit', 'KillShell', 'BashOutput', 'ExitPlanMode'] as const;

export const SKILL_NAMES = ['intake', 'discovery', 'plan-writer', 'builder', 'reviewer', 'tester', 'publisher', 'change-request', 'debugger'] as const;

export const SKILL_TOOL_RULE = `Skills are tools, not files to read. Run a phase by calling the Skill tool with the skill name, for example Skill with skill: "builder". The skills are: ${SKILL_NAMES.join(', ')}. Never open a SKILL.md with Read, Bash, Grep or Glob.`;

export interface TurnSpec {
  readonly protocol: typeof RUNNER_PROTOCOL;
  readonly appId: string;
  readonly taskId: string;
  readonly turnId: string;
  readonly attempt: number;
  readonly cwd: string;
  readonly configDir: string;
  readonly specPath: string;
  readonly prompt: string;
  readonly systemAppend: string;
  readonly model: string;
  readonly maxTurns: number;
  readonly maxBudgetUsd: number;
  readonly maxToolCalls: number;
  readonly deadlineAt: number;
  readonly llm: { readonly baseUrl: string; readonly token: string };
  readonly session: { readonly url: string; readonly token: string; readonly sessionId: string; readonly resume: boolean; readonly projectKey: string };
  readonly mcp: { readonly url: string; readonly token: string };
  readonly fence: FenceScope;
  readonly fake?: { readonly scriptPath: string; readonly script?: FakeScript };
  readonly kit?: KitRef;
  readonly files?: readonly SpecFile[];
}

export interface KitRef {
  readonly root: string;
  readonly version: string;
}

export interface SpecFile {
  readonly path: string;
  readonly data: string;
}

export interface FenceScope {
  readonly workspace: string;
  readonly readRoots: readonly string[];
  readonly protectedWrites: readonly string[];
  readonly writableBuilderFiles: readonly string[];
  readonly secretPaths: readonly string[];
}

export type DenyClass =
  | 'unknown_tool'
  | 'bad_arg'
  | 'unknown_arg'
  | 'outside_root'
  | 'protected'
  | 'secret'
  | 'risky_bash'
  | 'too_large'
  | 'error';

export type Frame =
  | { readonly t: 'start'; readonly at: number; readonly turnId: string; readonly attempt: number; readonly sdkVersion: string; readonly fake: boolean }
  | { readonly t: 'delta'; readonly at: number; readonly text: string }
  | { readonly t: 'tool'; readonly at: number; readonly name: string; readonly id: string }
  | { readonly t: 'fence'; readonly at: number; readonly tool: string; readonly cls: DenyClass }
  | { readonly t: 'step'; readonly at: number; readonly kind: StepKind; readonly label: string }
  | { readonly t: 'session'; readonly at: number; readonly phase: string; readonly detail?: string }
  | { readonly t: 'keepalive'; readonly at: number }
  | { readonly t: 'ready'; readonly at: number; readonly runnerId: string; readonly turns: number }
  | { readonly t: 'result'; readonly at: number; readonly result: RunResult }
  | { readonly t: 'error'; readonly at: number; readonly code: RunnerErrorCode; readonly message: string; readonly usage?: Usage };

export interface Usage {
  readonly costUsd: number;
  readonly inputTokens: number;
  readonly outputTokens: number;
  readonly cacheReadTokens: number;
  readonly cacheWriteTokens: number;
}

export interface RunResult {
  readonly subtype: string;
  readonly numTurns: number;
  readonly sessionId: string | null;
  readonly usage: Usage;
  readonly toolCalls: readonly string[];
  readonly sessionClose: { readonly complete: boolean; readonly missing: readonly number[] } | null;
}

export type RunnerErrorCode = 'spec_invalid' | 'aborted' | 'timeout' | 'max_turns' | 'budget' | 'tool_cap' | 'model_busy' | 'no_message' | 'sdk_error' | 'session_load' | 'internal';

export const NUDGE_PROMPT = 'You ended the turn without calling mcp__builder__emit_message. Call mcp__builder__emit_message now with exactly one message, and your memory updates in its memory field if you have any, then stop.';
export const UNCAPPED_TOOLS: readonly string[] = [mcpToolId('emit_message'), mcpToolId('record_memory')];

export const ZERO_USAGE: Usage = { costUsd: 0, inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 };

export const SESSION_ROUTES = { load: 'load', append: 'append', close: 'close' } as const;

export interface AppendBody {
  readonly key: { readonly projectKey: string; readonly sessionId: string; readonly subpath?: string };
  readonly entries: readonly Record<string, unknown>[];
  readonly appendId: string;
  readonly appendSeq: number;
}

export interface CloseBody {
  readonly sessionId: string;
  readonly expectedAppends: number;
}

export interface LoadBody {
  readonly key: { readonly projectKey: string; readonly sessionId: string; readonly subpath?: string };
}

export type FakeStep =
  | { readonly op: 'text'; readonly text: string }
  | { readonly op: 'tool'; readonly name: McpToolName; readonly input: Record<string, unknown>; readonly expectError?: boolean }
  | { readonly op: 'builtin'; readonly name: string; readonly input: Record<string, unknown>; readonly apply?: boolean }
  | { readonly op: 'sleep'; readonly ms: number }
  | { readonly op: 'append'; readonly entries: readonly Record<string, unknown>[] }
  | { readonly op: 'cost'; readonly usd: number; readonly inputTokens?: number; readonly outputTokens?: number }
  | { readonly op: 'crash'; readonly exitCode: number }
  | { readonly op: 'result'; readonly subtype: string }
  | { readonly op: 'busy' };

export interface FakeScript {
  readonly steps: readonly FakeStep[];
  readonly nudge?: readonly FakeStep[];
}
