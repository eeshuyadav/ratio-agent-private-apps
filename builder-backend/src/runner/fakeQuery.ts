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

interface FakeCtx {
  readonly options: Options | undefined;
  readonly sessionId: string;
  readonly cwd: string;
  readonly projectKey: string;
  readonly partial: boolean;
  readonly budget: number;
  readonly usage: { input_tokens: number; output_tokens: number; cache_read_input_tokens: number; cache_creation_input_tokens: number };
  cost: number;
  turns: number;
  client: Client | null;
}

function ctxFor(options: Options | undefined): FakeCtx {
  return {
    options,
    sessionId: options?.sessionId ?? options?.resume ?? randomUUID(),
    cwd: options?.cwd ?? process.cwd(),
    projectKey: process.env.BUILDER_FAKE_PROJECT_KEY ?? 'fake',
    partial: options?.includePartialMessages === true,
    budget: options?.maxBudgetUsd ?? Number.POSITIVE_INFINITY,
    usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    cost: 0,
    turns: 0,
    client: null,
  };
}

function resultOf(c: FakeCtx, subtype: string): SDKMessage {
  return msg({
    type: 'result',
    subtype,
    is_error: subtype !== 'success',
    duration_ms: 0,
    duration_api_ms: 0,
    num_turns: c.turns,
    stop_reason: null,
    total_cost_usd: c.cost,
    usage: { ...c.usage },
    modelUsage: {},
    permission_denials: [],
    errors: [],
    ...(subtype === 'success' ? { result: '' } : {}),
    session_id: c.sessionId,
    uuid: randomUUID(),
  });
}

async function mcpClient(c: FakeCtx): Promise<Client> {
  if (c.client) return c.client;
  const cfg = c.options?.mcpServers?.[MCP_SERVER_NAME] as McpHttpServerConfig | undefined;
  if (!cfg || cfg.type !== 'http') throw new Error('fake query needs an http mcp server');
  const client = new Client({ name: 'builder-fake-query', version: '0.1.0' });
  await client.connect(new StreamableHTTPClientTransport(new URL(cfg.url), { requestInit: { headers: cfg.headers ?? {} } }));
  c.client = client;
  return client;
}

function* opening(c: FakeCtx): Generator<SDKMessage> {
  const o = c.options;
  yield msg({ type: 'system', subtype: 'init', session_id: c.sessionId, cwd: c.cwd, model: o?.model ?? 'fake', tools: o?.allowedTools ?? [], mcp_servers: [], permissionMode: o?.permissionMode ?? 'default', apiKeySource: 'none', claude_code_version: 'fake', slash_commands: [], output_style: 'default', uuid: randomUUID() });
}

async function* loadSession(c: FakeCtx): AsyncGenerator<SDKMessage> {
  const o = c.options;
  if (o?.resume && o.sessionStore) {
    const loaded = await o.sessionStore.load({ projectKey: c.projectKey, sessionId: c.sessionId });
    yield msg({ type: 'system', subtype: 'fake_session_loaded', entries: loaded?.length ?? 0, session_id: c.sessionId, uuid: randomUUID() });
  }
}

async function* runSteps(c: FakeCtx, steps: readonly FakeStep[], signal: AbortSignal | undefined): AsyncGenerator<SDKMessage> {
  const options = c.options;
  const sessionId = c.sessionId;
  for (const step of steps) {
    if (signal?.aborted) throw new FakeAbortError();
    switch (step.op) {
      case 'text': {
        c.turns++;
        if (c.partial) yield msg({ type: 'stream_event', event: { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: step.text } }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
        yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: step.text }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
        break;
      }
      case 'tool':
      case 'builtin': {
        c.turns++;
        const name = step.op === 'tool' ? `mcp__${MCP_SERVER_NAME}__${step.name}` : step.name;
        const id = `toolu_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
        yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id, name, input: step.input }] }, parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
        const allowed = await runPreToolUse(options, sessionId, c.cwd, name, step.input, id);
        let content: string;
        let isError = false;
        if (!allowed) {
          content = 'denied by hook';
          isError = true;
        } else if (step.op === 'builtin') {
          content = 'allowed';
          if (step.apply && step.name === 'Write' && typeof step.input.file_path === 'string' && typeof step.input.content === 'string') {
            const target = isAbsolute(step.input.file_path) ? step.input.file_path : join(c.cwd, step.input.file_path);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, step.input.content);
          }
        } else {
          const client = await mcpClient(c);
          const r = (await client.callTool({ name: step.name, arguments: step.input })) as { content?: { type: string; text?: string }[]; isError?: boolean };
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
        if (options?.sessionStore) await options.sessionStore.append({ projectKey: c.projectKey, sessionId }, step.entries.map((e) => ({ type: 'user', ...e })) as never);
        break;
      case 'cost':
        c.cost += step.usd;
        c.usage.input_tokens += step.inputTokens ?? 0;
        c.usage.output_tokens += step.outputTokens ?? 0;
        if (c.cost > c.budget) {
          yield resultOf(c, 'error_max_budget_usd');
          return;
        }
        break;
      case 'crash':
        process.exit(step.exitCode);
        break;
      case 'result':
        yield resultOf(c, step.subtype);
        return;
      case 'busy':
        yield msg({ type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'API Error: 529 overloaded' }] }, error: 'overloaded', parent_tool_use_id: null, session_id: sessionId, uuid: randomUUID() });
        yield resultOf(c, 'error_during_execution');
        return;
    }
  }
  yield resultOf(c, 'success');
}

const textOf = (m: SDKUserMessage): string => {
  const content = (m as { message?: { content?: unknown } }).message?.content;
  return typeof content === 'string' ? content : '';
};

export async function* fakeQuery(params: FakeQueryParams): AsyncGenerator<SDKMessage, void> {
  const script = loadScript(params.scriptPath);
  let promptText = typeof params.prompt === 'string' ? params.prompt : '';
  if (typeof params.prompt !== 'string') {
    for await (const m of params.prompt) {
      promptText = textOf(m);
      break;
    }
  }
  const steps: readonly FakeStep[] = promptText === NUDGE_PROMPT ? (script.nudge ?? []) : script.steps;
  const c = ctxFor(params.options);
  try {
    yield* opening(c);
    yield* loadSession(c);
    yield* runSteps(c, steps, params.options?.abortController?.signal);
  } finally {
    if (c.client) await c.client.close().catch(() => undefined);
  }
}

export interface FakeStreamingQuery extends AsyncGenerator<SDKMessage, void> {
  interrupt(): Promise<void>;
  setModel(model?: string): Promise<void>;
}

export function fakeStreamingQuery(params: { readonly prompt: AsyncIterable<SDKUserMessage>; readonly options?: Options; readonly scriptPath: () => string | undefined }): FakeStreamingQuery {
  const c = ctxFor(params.options);
  let turnAbort = new AbortController();
  async function* run(): AsyncGenerator<SDKMessage, void> {
    try {
      yield* opening(c);
      yield* loadSession(c);
      for await (const m of params.prompt) {
        const text = textOf(m);
        const script = loadScript(params.scriptPath());
        const steps = text === NUDGE_PROMPT ? (script.nudge ?? []) : script.steps;
        turnAbort = new AbortController();
        const signal = AbortSignal.any([turnAbort.signal, ...(params.options?.abortController ? [params.options.abortController.signal] : [])]);
        c.turns = 0;
        c.usage.input_tokens = 0;
        c.usage.output_tokens = 0;
        try {
          yield* runSteps(c, steps, signal);
        } catch (e) {
          if (!(e instanceof FakeAbortError) || params.options?.abortController?.signal.aborted) throw e;
          yield resultOf(c, 'error_during_execution');
        }
      }
    } finally {
      if (c.client) await c.client.close().catch(() => undefined);
    }
  }
  const gen = run() as FakeStreamingQuery;
  gen.interrupt = async () => turnAbort.abort();
  gen.setModel = async () => undefined;
  return gen;
}
