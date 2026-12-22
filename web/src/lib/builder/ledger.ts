/* eslint-disable @typescript-eslint/no-explicit-any */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface SeenCard {
  readonly kind: "plan_card" | "publish_card";
  readonly cardId: string;
  readonly hash: string;
}

export function cardOf(output: unknown): SeenCard | null {
  if (typeof output !== "object" || output === null) return null;
  const o = output as Record<string, unknown>;
  if (o.kind === "plan_card" && typeof o.cardId === "string" && typeof o.planHash === "string") return { kind: "plan_card", cardId: o.cardId, hash: o.planHash };
  if (o.kind === "publish_card" && typeof o.cardId === "string" && typeof o.versionHash === "string") return { kind: "publish_card", cardId: o.cardId, hash: o.versionHash };
  return null;
}

export function outputsOf(result: unknown): unknown[] {
  if (typeof result !== "object" || result === null) return [];
  const r = result as Record<string, any>;
  const artifacts: any[] = r.artifactUpdate ? [r.artifactUpdate.artifact] : Array.isArray(r.task?.artifacts) ? r.task.artifacts : Array.isArray(r.artifacts) ? r.artifacts : [];
  return artifacts.map((a) => a?.parts?.[0]?.data).filter((d) => d !== undefined);
}

export class CardLedger {
  private readonly cards = new Map<string, SeenCard>();
  private readonly seqs = new Map<string, number>();

  seen(taskId: string, seq: number): void {
    if (seq > (this.seqs.get(taskId) ?? 0)) this.seqs.set(taskId, seq);
  }

  lastSeq(taskId: string): number {
    return this.seqs.get(taskId) ?? 0;
  }

  observe(taskId: string, output: unknown): void {
    const c = cardOf(output);
    if (c) this.cards.set(taskId, c);
  }

  latest(taskId: string): SeenCard | undefined {
    return this.cards.get(taskId);
  }
}

export interface LocalTurn {
  readonly afterSeq: number;
  readonly text: string;
  readonly at: number;
}

export interface LocalTask {
  readonly taskId: string;
  readonly appId: string;
  readonly title: string;
  readonly createdAt: number;
  readonly turns: LocalTurn[];
}

export class TaskBook {
  private readonly file: string;
  private data: Record<string, LocalTask> | null = null;

  constructor(file: string = process.env.BUILDER_TASKS_FILE ?? join(process.cwd(), "..", "data", "builder-web", "builder-tasks.json")) {
    this.file = file;
  }

  private load(): Record<string, LocalTask> {
    if (!this.data) this.data = existsSync(/*turbopackIgnore: true*/ this.file) ? (JSON.parse(readFileSync(/*turbopackIgnore: true*/ this.file, "utf8")) as Record<string, LocalTask>) : {};
    return this.data;
  }

  private save(): void {
    mkdirSync(/*turbopackIgnore: true*/ dirname(this.file), { recursive: true });
    const tmp = `${this.file}.tmp`;
    writeFileSync(/*turbopackIgnore: true*/ tmp, JSON.stringify(this.data, null, 1), { mode: 0o600 });
    renameSync(/*turbopackIgnore: true*/ tmp, /*turbopackIgnore: true*/ this.file);
  }

  get(taskId: string): LocalTask | undefined {
    return this.load()[taskId];
  }

  all(): LocalTask[] {
    return Object.values(this.load());
  }

  add(t: Omit<LocalTask, "turns" | "createdAt">, firstTurn: string, now: number = Date.now()): void {
    const d = this.load();
    d[t.taskId] = { ...t, createdAt: now, turns: [{ afterSeq: 0, text: firstTurn, at: now }] };
    this.save();
  }

  turn(taskId: string, afterSeq: number, text: string, now: number = Date.now()): void {
    const t = this.load()[taskId];
    if (!t) return;
    t.turns.push({ afterSeq, text, at: now });
    this.save();
  }
}
