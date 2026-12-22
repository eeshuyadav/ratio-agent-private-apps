import type { Options, SessionStore } from '@anthropic-ai/claude-agent-sdk';
import { buildChildEnv } from './childEnv.ts';
import { makeFenceHook } from './fence.ts';
import { BUILTIN_TOOLS, type DenyClass, DISALLOWED_TOOLS, MCP_SERVER_NAME, MCP_TOOLS, mcpToolId, SKILL_NAMES, SKILL_TOOL_RULE, type TurnSpec } from './protocol.ts';

export interface OptionDeps {
  readonly abort: AbortController;
  readonly sessionStore: SessionStore;
  readonly onDeny: (tool: string, cls: DenyClass) => void;
  readonly stderr?: (s: string) => void;
  readonly parentEnv?: NodeJS.ProcessEnv;
}

export const BASE_TOOLS: readonly string[] = [...BUILTIN_TOOLS];
export const ALLOWED_TOOLS: readonly string[] = [...BASE_TOOLS, ...MCP_TOOLS.map(mcpToolId)];

export function systemAppendFor(spec: TurnSpec): string {
  return spec.systemAppend.includes(SKILL_TOOL_RULE) ? spec.systemAppend : `${spec.systemAppend}\n${SKILL_TOOL_RULE}`;
}

export function buildOptions(spec: TurnSpec, deps: OptionDeps): Options {
  return {
    cwd: spec.cwd,
    abortController: deps.abort,
    settingSources: ['project'],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: systemAppendFor(spec), excludeDynamicSections: true },
    skills: [...SKILL_NAMES],
    tools: [...BASE_TOOLS],
    allowedTools: [...ALLOWED_TOOLS],
    disallowedTools: [...DISALLOWED_TOOLS],
    permissionMode: 'dontAsk',
    mcpServers: {
      [MCP_SERVER_NAME]: { type: 'http', url: spec.mcp.url, headers: { Authorization: `Bearer ${spec.mcp.token}` } },
    },
    strictMcpConfig: true,
    maxTurns: spec.maxTurns,
    maxBudgetUsd: spec.maxBudgetUsd,
    model: spec.model,
    includePartialMessages: true,
    env: buildChildEnv(deps.parentEnv ?? process.env, spec),
    sessionStore: deps.sessionStore,
    loadTimeoutMs: 15_000,
    ...(spec.session.resume ? { resume: spec.session.sessionId } : { sessionId: spec.session.sessionId }),
    hooks: { PreToolUse: [{ hooks: [makeFenceHook(spec.fence, deps.onDeny)] }] },
    ...(deps.stderr ? { stderr: deps.stderr } : {}),
  };
}
