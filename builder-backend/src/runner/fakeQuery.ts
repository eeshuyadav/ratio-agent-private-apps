import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join } from 'node:path';
import type { HookJSONOutput, McpHttpServerConfig, Options, SDKMessage, SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { type FakeScript, type FakeStep, MCP_SERVER_NAME, NUDGE_PROMPT } from './protocol.ts';

export interface FakeQueryParams {
  readonly prompt: AsyncIterable<SDKUserMessage> | string;
  readonly options?: Options;
  readonly scriptPath?: string;
}

const msg = (m: Record<string, unknown>): SDKMessage => m as unknown as SDKMessage;

export class FakeAbortError extends Error {
  constructor() {
    super('fake query aborted');
    this.name = 'AbortError';
  }
}

function loadScript(p: string | undefined): FakeScript {
  const file = p ?? process.env.BUILDER_FAKE_SCRIPT;
  if (!file) throw new Error('fake query needs BUILDER_FAKE_SCRIPT');
  const s = JSON.parse(readFileSync(file, 'utf8')) as FakeScript;
  if (!s || !Array.isArray(s.steps)) throw new Error('fake script needs steps');
  return s;
}

function wait(ms: number, signal: AbortSignal | undefined): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new FakeAbortError());
    const t = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(t);
      reject(new FakeAbortError());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

async function runPreToolUse(options: Options | undefined, sessionId: string, cwd: string, name: string, input: Record<string, unknown>, id: string): Promise<boolean> {
  for (const matcher of options?.hooks?.PreToolUse ?? []) {
    if (matcher.matcher && !new RegExp(`^(?:${matcher.matcher})$`).test(name)) continue;
    for (const hook of matcher.hooks) {
      const out: HookJSONOutput = await hook(
        { hook_event_name: 'PreToolUse', session_id: sessionId, transcript_path: '', cwd, tool_name: name, tool_input: input, tool_use_id: id },
        id,
        { signal: options?.abortController?.signal ?? new AbortController().signal },
      );
      const specific = (out as { hookSpecificOutput?: { permissionDecision?: string } }).hookSpecificOutput;
      if (specific?.permissionDecision === 'deny') return false;
    }
  }
  return true;
}

export async function* fakeQuery(params: FakeQueryParams): AsyncGenerator<SDKMessage, void> {
  const options = params.options;
  const signal = options?.abortController?.signal;
  const script = loadScript(params.scriptPath);
  let promptText = typeof params.prompt === 'string' ? params.prompt : '';
  if (typeof params.prompt !== 'string') {
    for await (const m of params.prompt) {
      const c = (m as { message?: { content?: unknown } }).message?.content;
      promptText = typeof c === 'string' ? c : '';
      break;
    }
  }
  const steps: readonly FakeStep[] = promptText === NUDGE_PROMPT ? (script.nudge ?? []) : script.steps;
  const sessionId = options?.sessionId ?? options?.resume ?? randomUUID();
  const cwd = options?.cwd ?? process.cwd();
  const projectKey = process.env.BUILDER_FAKE_PROJECT_KEY ?? 'fake';
  const partial = options?.includePartialMessages === true;
  const budget = options?.maxBudgetUsd ?? Number.POSITIVE_INFINITY;
  const usage = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
  let cost = 0;
  let turns = 0;
  let client: Client | null = null;
  const result = (subtype: string): SDKMessage =>
    msg({
      type: 'result',
      subtype,
      is_error: subtype !== 'success',
      duration_ms: 0,
      duration_api_ms: 0,
      num_turns: turns,
      stop_reason: null,
      total_cost_usd: cost,
      usage: { ...usage },
      modelUsage: {},
      permission_denials: [],
      errors: [],
      ...(subtype === 'success' ? { result: '' } : {}),
      session_id: sessionId,
      uuid: randomUUID(),
    });

  const mcp = async (): Promise<Client> => {
    if (client) return client;
    const cfg = options?.mcpServers?.[MCP_SERVER_NAME] as McpHttpServerConfig | undefined;
    if (!cfg || cfg.type !== 'http') throw new Error('fake query needs an http mcp server');
    const c = new Client({ name: 'builder-fake-query', version: '0.1.0' });
    await c.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } }));
    client = c;
    return c;
  };

  try {
    yield msg({ type: 'system', subtype: 'init', session_id: sessionId, cwd, model: options?.model ?? 'fake', tools: options?.allowedTools ?? [], mcp_servers: [], permissionMode: options?.permissionMode ?? 'default', apiKeySource: 'none', claude_code_version: 'fake', slash_commands: [], output_style: 'default', uuid: randomUUID() });
    if (options?.resume && options.sessionStore) {
      const loaded = await options.sessionStore.load({ projectKey, sessionId });
      yield msg({ type: 'system', subtype: 'fake_session_loaded', entries: loaded?.length ?? 0, session_id: sessionId, uuid: randomUUID() });
    }
    for (const step of steps) {
      if (signal?.aborted) throw new FakeAbortError();
      switch (step.op) {
        case 'text': {
          turns++;
          if (partial) yield msg({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
          yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: step.text }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
          break;
        }
        case 'tool':
        case 'builtin': {
          turns++;
          const name = step.op === 'tool' ? `mcp__${MCP_SERVER_NAME}__${step.name}` : step.name;
          const id = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
          yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: step.input }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
          const allowed = await runPreToolUse(options, sessionId, cwd, name, step.input, id);
          let content: string;
          let isError = false;
          if (!allowed) {
            content = 'denied by hook';
            isError = true;
          } else if (step.op === 'builtin') {
            content = 'allowed';
            if (step.apply && step.name === 'Write' && typeof step.input.file_path === 'string' && typeof step.input.content === 'string') {
              const target = isAbsolute(step.input.file_path) ? step.input.file_path : join(cwd, step.input.file_path);
              await mkdir(dirname(target), { recursive: true });
              await writeFile(target, step.input.content);
            }
          } else {
            const c = await mcp();
            const r = (await c.callTool({ name: step.name, arguments: step.input })) as { content?: { type: string; text?: string }[]; isError?: boolean };
            content = (r.content ?? []).map((x) => x.text ?? '').join('\n');
            isError = r.isError === true;
          }
          yield msg({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: id, content, is_error: isError }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
          break;
        }
        case 'sleep':
          await wait(step.ms, signal);
          break;
        case 'append':
          if (options?.sessionStore) await options.sessionStore.append({ projectKey, sessionId }, step.entries.map((e) => ({ type: 'user', ...e })) as never);
          break;
        case 'cost':
          cost += step.usd;
          usage.input_tokens += step.inputTokens ?? 0;
          usage.output_tokens += step.outputTokens ?? 0;
          if (cost > budget) {
            yield result('error_max_budget_usd');
            return;
          }
          break;
        case 'crash':
          process.exit(step.exitCode);
          break;
        case 'result':
          yield result(step.subtype);
          return;
        case 'busy':
          yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 529 overloaded' }] }, error: 'overloaded', parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
          yield result('error_during_execution');
          return;
      }
    }
    yield result('success');
  } finally {
    const c = client as Client | null;
    if (c) await c.close().catch(() => undefined);
  }
}
