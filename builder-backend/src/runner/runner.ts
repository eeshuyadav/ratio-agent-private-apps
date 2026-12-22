import { mkdirSync, readFileSync, unlinkSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { type Options, query as sdkQuery, type SDKMessage, type SDKUserMessage } from '@anthropic-ai/claude-agent-sdk';
import { fakeQuery } from './fakeQuery.ts';
import { HttpSessionStore } from './httpSessionStore.ts';
import { tmpDirFor } from './childEnv.ts';
import { buildOptions } from './options.ts';
import { stepForTool, THINKING } from './steps.ts';
import { prepareWorkspace } from './workspace.ts';
import { type Frame, mcpToolId, NUDGE_PROMPT, RUNNER_PROTOCOL, UNCAPPED_TOOLS, type RunnerErrorCode, type RunResult, type TurnSpec, type Usage, ZERO_USAGE } from './protocol.ts';

export type QueryFn = (params: { prompt: AsyncIterable<SDKUserMessage>; options: Options }) => AsyncIterable<SDKMessage>;

export interface RunDeps {
  readonly query?: QueryFn;
  readonly stdout?: (line: string) => void;
  readonly abort?: AbortController;
  readonly fetchImpl?: typeof fetch;
  readonly keepaliveMs?: number;
  readonly abortGraceMs?: number;
  readonly env?: NodeJS.ProcessEnv;
}

export interface RunOutcome {
  readonly exitCode: number;
  readonly terminal: Frame;
}

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);
const str = (v: unknown): v is string => typeof v === 'string' && v !== '';
const num = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v);
const strs = (v: unknown): boolean => Array.isArray(v) && v.every((x) => typeof x === 'string');

export function validateSpec(raw: unknown): TurnSpec {
  if (!isRec(raw) || raw.protocol !== RUNNER_PROTOCOL) throw new Error('protocol');
  for (const k of ['appId', 'taskId', 'turnId', 'cwd', 'configDir', 'specPath', 'prompt', 'model']) if (!str(raw[k])) throw new Error(k);
  if (typeof raw.systemAppend !== 'string') throw new Error('systemAppend');
  for (const k of ['attempt', 'maxTurns', 'maxBudgetUsd', 'maxToolCalls', 'deadlineAt']) if (!num(raw[k])) throw new Error(k);
  const llm = raw.llm;
  const session = raw.session;
  const mcp = raw.mcp;
  const fence = raw.fence;
  if (!isRec(llm) || !str(llm.baseUrl) || !str(llm.token)) throw new Error('llm');
  if (!isRec(session) || !str(session.url) || !str(session.token) || !str(session.sessionId) || typeof session.resume !== 'boolean' || !str(session.projectKey)) throw new Error('session');
  if (!isRec(mcp) || !str(mcp.url) || !str(mcp.token)) throw new Error('mcp');
  if (!isRec(fence) || !str(fence.workspace) || !strs(fence.readRoots) || !strs(fence.protectedWrites) || !strs(fence.writableBuilderFiles) || !strs(fence.secretPaths)) throw new Error('fence');
  if (raw.fake !== undefined && (!isRec(raw.fake) || !str(raw.fake.scriptPath))) throw new Error('fake');
  if (raw.kit !== undefined && (!isRec(raw.kit) || !str(raw.kit.root) || !str(raw.kit.version))) throw new Error('kit');
  if (raw.files !== undefined && (!Array.isArray(raw.files) || !raw.files.every((f) => isRec(f) && str(f.path) && typeof f.data === 'string'))) throw new Error('files');
  return raw as unknown as TurnSpec;
}

async function* oneUserMessage(text: string): AsyncIterable<SDKUserMessage> {
  yield { type: 'user', message: { role: 'user', content: text }, parent_tool_use_id: null } as SDKUserMessage;
}

function sdkVersion(): string {
  try {
    const entry = fileURLToPath(import.meta.resolve('@anthropic-ai/claude-agent-sdk'));
    const pkg = JSON.parse(readFileSync(path.join(path.dirname(entry), 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

function usageOf(m: Rec): Usage {
  const u = isRec(m.usage) ? m.usage : {};
  const n = (v: unknown) => (num(v) ? v : 0);
  return {
    costUsd: n(m.total_cost_usd),
    inputTokens: n(u.input_tokens),
    outputTokens: n(u.output_tokens),
    cacheReadTokens: n(u.cache_read_input_tokens),
    cacheWriteTokens: n(u.cache_creation_input_tokens),
  };
}

const BUSY = /\b(429|529)\b|overloaded|rate.?limit/i;
const addUsage = (a: Usage, b: Usage): Usage => ({
  costUsd: a.costUsd + b.costUsd,
  inputTokens: a.inputTokens + b.inputTokens,
  outputTokens: a.outputTokens + b.outputTokens,
  cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
  cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
});

const short = (e: unknown): string => (e instanceof Error ? `${e.name}: ${e.message}` : String(e)).replace(/\s+/g, ' ').slice(0, 300);

export async function runTurn(spec: TurnSpec, deps: RunDeps = {}): Promise<RunOutcome> {
  const write = deps.stdout ?? ((line: string) => void process.stdout.write(`${line}\n`));
  let terminal: Frame | null = null;
  const emit = (f: Frame): void => {
    if (terminal) return;
    if (f.t === 'result' || f.t === 'error') terminal = f;
    write(JSON.stringify(f));
  };
  const abort = deps.abort ?? new AbortController();
  let stop: 'timeout' | 'aborted' | 'tool_cap' | null = abort.signal.aborted ? 'aborted' : null;
  let usage: Usage = ZERO_USAGE;
  let releaseGrace: () => void = () => undefined;
  const grace = new Promise<void>((resolve) => {
    releaseGrace = resolve;
  });
  const halt = (why: 'timeout' | 'aborted' | 'tool_cap'): void => {
    if (stop || terminal) return;
    stop = why;
    emit({ t: 'error', at: Date.now(), code: why, message: why === 'timeout' ? 'turn timed out' : why === 'tool_cap' ? 'tool call cap reached' : 'turn aborted', usage });
    if (!abort.signal.aborted) abort.abort(new Error(why));
    setTimeout(releaseGrace, deps.abortGraceMs ?? 5000).unref();
  };
  abort.signal.addEventListener('abort', () => halt('aborted'), { once: true });
  const watchdog = setTimeout(() => halt('timeout'), Math.max(0, spec.deadlineAt - Date.now()));
  const env = deps.env ?? process.env;
  const fake = Boolean(spec.fake || env.BUILDER_FAKE_SCRIPT);
  emit({ t: 'start', at: Date.now(), turnId: spec.turnId, attempt: spec.attempt, sdkVersion: sdkVersion(), fake });
  const keepalive = setInterval(() => emit({ t: 'keepalive', at: Date.now() }), deps.keepaliveMs ?? 15_000);
  keepalive.unref();
  for (const dir of [spec.configDir, tmpDirFor(spec)]) {
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {}
  }
  let loadFailed = false;
  const store = new HttpSessionStore(spec.session.url, spec.session.token, {
    turnAbort: abort.signal,
    deadlineAt: spec.deadlineAt,
    ...(deps.fetchImpl ? { fetchImpl: deps.fetchImpl } : {}),
    onEvent: (phase, detail) => {
      if (phase === 'load_failed') loadFailed = true;
      emit({ t: 'session', at: Date.now(), phase, ...(detail ? { detail } : {}) });
    },
  });
  const optionsFor = (resume: boolean) =>
    buildOptions(resume ? { ...spec, session: { ...spec.session, resume: true } } : spec, {
      abort,
      sessionStore: store,
      parentEnv: env,
      onDeny: (tool, cls) => emit({ t: 'fence', at: Date.now(), tool, cls }),
    });
  const queryFn: QueryFn = deps.query ?? (fake ? (p) => fakeQuery({ ...p, ...(spec.fake ? { scriptPath: spec.fake.scriptPath } : {}) }) : (p) => sdkQuery(p));
  const toolCalls: string[] = [];
  let capped = 0;
  let busy = false;
  const runQuery = async (prompt: string, options: Options): Promise<{ result: Rec | null; failure: unknown }> => {
    let resultMsg: Rec | null = null;
    let failure: unknown = null;
    const base = usage;
    try {
      for await (const raw of queryFn({ prompt: oneUserMessage(prompt), options })) {
        const m = raw as unknown as Rec;
        if (m.type === 'stream_event' && isRec(m.event)) {
          const ev = m.event;
          if (ev.type === 'content_block_delta' && isRec(ev.delta) && ev.delta.type === 'text_delta' && typeof ev.delta.text === 'string') emit({ t: 'delta', at: Date.now(), text: ev.delta.text });
          else if (ev.type === 'message_start') emit({ t: 'step', at: Date.now(), ...THINKING });
        } else if (m.type === 'assistant' && isRec(m.message) && Array.isArray(m.message.content)) {
          if (m.error === 'rate_limit' || m.error === 'overloaded') busy = true;
          for (const b of m.message.content as unknown[]) {
            if (isRec(b) && b.type === 'tool_use' && typeof b.name === 'string') {
              toolCalls.push(b.name);
              emit({ t: 'tool', at: Date.now(), name: b.name, id: typeof b.id === 'string' ? b.id : '' });
              emit({ t: 'step', at: Date.now(), ...stepForTool(b.name, b.input, spec.fence.workspace) });
              if (!UNCAPPED_TOOLS.includes(b.name) && ++capped > spec.maxToolCalls) halt('tool_cap');
            }
          }
        } else if (m.type === 'result') {
          resultMsg = m;
          usage = addUsage(base, usageOf(m));
        }
      }
    } catch (e) {
      failure = e;
      if (BUSY.test(short(e))) busy = true;
    }
    return { result: resultMsg, failure };
  };
  const consume = (async () => {
    const first = await runQuery(spec.prompt, optionsFor(spec.session.resume));
    const r = first.result as Rec | null;
    if (first.failure || !r || r.subtype !== 'success' || toolCalls.includes(mcpToolId('emit_message')) || stop) return { ...first, nudged: false };
    emit({ t: 'session', at: Date.now(), phase: 'nudge' });
    const second = await runQuery(NUDGE_PROMPT, optionsFor(true));
    return { ...second, nudged: true };
  })();
  const raced = await Promise.race([consume, grace.then(() => null)]);
  clearTimeout(watchdog);
  clearInterval(keepalive);
  if (stop || terminal || !raced) {
    return { exitCode: 1, terminal: terminal as unknown as Frame };
  }
  const resultMsg = raced.result;
  const failure = raced.failure;
  let sessionClose: RunResult['sessionClose'] = null;
  try {
    sessionClose = await store.close(spec.session.sessionId);
  } catch (e) {
    emit({ t: 'session', at: Date.now(), phase: 'close_failed', detail: short(e).slice(0, 120) });
  }
  const fail = (code: RunnerErrorCode, message: string): RunOutcome => {
    emit({ t: 'error', at: Date.now(), code, message, usage });
    return { exitCode: 1, terminal: terminal as unknown as Frame };
  };
  if (failure) return fail(loadFailed ? 'session_load' : busy ? 'model_busy' : 'sdk_error', short(failure));
  const r = resultMsg as Rec | null;
  if (!r) return fail('internal', 'the query ended without a result');
  const subtype = typeof r.subtype === 'string' ? r.subtype : 'unknown';
  if (subtype !== 'success' && busy) return fail('model_busy', 'the model is overloaded or rate limited');
  if (subtype === 'error_max_turns') return fail('max_turns', 'max turns reached');
  if (subtype === 'error_max_budget_usd') return fail('budget', 'budget reached');
  if (subtype !== 'success') return fail('sdk_error', `result ${subtype}`.slice(0, 120));
  if (raced.nudged && !toolCalls.includes(mcpToolId('emit_message'))) return fail('no_message', 'the turn ended twice without emit_message');
  const result: RunResult = {
    subtype,
    numTurns: num(r.num_turns) ? r.num_turns : 0,
    sessionId: typeof r.session_id === 'string' ? r.session_id : null,
    usage,
    toolCalls,
    sessionClose,
  };
  emit({ t: 'result', at: Date.now(), result });
  return { exitCode: 0, terminal: terminal as unknown as Frame };
}

function readSpec(file: string): TurnSpec {
  const text = readFileSync(file, 'utf8');
  try {
    unlinkSync(file);
  } catch {}
  return validateSpec(JSON.parse(text));
}

if (import.meta.main) {
  const file = process.argv[2];
  let spec: TurnSpec;
  try {
    if (!file) throw new Error('usage: node runner.ts <specPath>');
    spec = readSpec(file);
    prepareWorkspace(spec);
  } catch (e) {
    process.stdout.write(`${JSON.stringify({ t: 'error', at: Date.now(), code: 'spec_invalid', message: short(e).slice(0, 120) })}\n`);
    process.exit(2);
  }
  const abort = new AbortController();
  for (const sig of ['SIGTERM', 'SIGINT'] as const) process.on(sig, () => abort.abort(new Error('signal')));
  const out = await runTurn(spec, { abort });
  process.stdout.write('', () => process.exit(out.exitCode));
}
