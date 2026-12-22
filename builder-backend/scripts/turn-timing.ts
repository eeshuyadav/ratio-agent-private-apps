import type { FakeTurnContext } from '../src/backend.ts';
import type { FakeScript } from '../src/runner/protocol.ts';
import type { BuilderSandbox, SandboxProvider } from '../src/sandbox.ts';
import { emit, mem, QUESTION, world } from '../test/harness.ts';

const rtt = Number(process.argv.find((a) => a.startsWith('--rtt='))?.slice(6) ?? 0);
const turns = Number(process.argv.find((a) => a.startsWith('--turns='))?.slice(8) ?? 3);
const counts = { calls: 0 };

const delay = () => (rtt > 0 ? new Promise((r) => setTimeout(r, rtt)) : Promise.resolve());

function slow<T extends object>(target: T): T {
  return new Proxy(target, {
    get(t, k, recv) {
      const v = Reflect.get(t, k, recv);
      if (typeof v !== 'function') return v;
      return async (...args: unknown[]) => {
        counts.calls++;
        await delay();
        const out = await (v as (...a: unknown[]) => unknown).apply(t, args);
        return out && typeof out === 'object' && 'layout' in (out as object) ? slow(out as BuilderSandbox) : out;
      };
    },
  });
}

const script = (c: FakeTurnContext): FakeScript => ({
  steps: [{ op: 'text', text: `turn ${c.turnId}` }, mem({ state: { phase: 'discovery' } }), emit({ ...QUESTION, questionId: `q-${c.turnId.replace(/[^a-z0-9-]/gi, '')}` })],
});

const w = await world({ script, bakedKit: process.argv.includes('--baked'), sandboxes: (local) => slow(local as unknown as SandboxProvider) });
const rows: { turn: number; sandboxReadyMs: number; runnerReadyMs: number; totalMs: number; sandboxCalls: number }[] = [];
try {
  let taskId = '';
  for (let i = 0; i < turns; i++) {
    const before = counts.calls;
    const t0 = w.traces.length;
    taskId = i === 0 ? await w.send({ kind: 'new_request', text: 'Show returning shoppers a banner', storeFacts: {} }) : await w.send({ kind: 'answer', questionId: (w.outputs.at(-1) as { questionId: string }).questionId, optionIds: ['returning'] }, taskId);
    const tr = w.traces[t0];
    if (!tr) throw new Error(`turn ${i + 1} left no trace: ${JSON.stringify(w.outputs.at(-1))}`);
    const at = (k: string) => tr.events.find((e) => e.kind === k)?.ms ?? -1;
    rows.push({ turn: i + 1, sandboxReadyMs: at('sandbox'), runnerReadyMs: at('runner_start'), totalMs: tr.durationMs, sandboxCalls: counts.calls - before });
  }
} finally {
  await w.close();
}
console.log(JSON.stringify({ rtt, baked: process.argv.includes('--baked'), rows }));
