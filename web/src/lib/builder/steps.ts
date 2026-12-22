export const STEP_KINDS = ["read", "edit", "run", "memory", "skill", "think", "tool"] as const;
export type StepKind = (typeof STEP_KINDS)[number];
export type Step = { seq: number; at: string; label: string; kind: StepKind };

export const MAX_STEPS = 40;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export function stepOf(result: unknown): Step | null {
  if (!isRec(result) || !isRec(result.statusUpdate)) return null;
  const meta = result.statusUpdate.metadata;
  const s = isRec(meta) && isRec(meta.builder) ? meta.builder.step : undefined;
  if (!isRec(s)) return null;
  if (!Number.isInteger(s.seq) || typeof s.at !== "string" || typeof s.label !== "string" || !s.label.trim() || s.label.length > 120) return null;
  if (!STEP_KINDS.includes(s.kind as StepKind)) return null;
  return { seq: s.seq as number, at: s.at, label: s.label, kind: s.kind as StepKind };
}

export function addStep(steps: readonly Step[], s: Step, max: number = MAX_STEPS): Step[] {
  const last = steps[steps.length - 1];
  if (last && (last.seq === s.seq || last.label === s.label)) return steps as Step[];
  const next = [...steps, s];
  return next.length > max ? next.slice(next.length - max) : next;
}
