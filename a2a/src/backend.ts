import { MEMORY_DIR, MEMORY_FILES as FILES, type BuilderInput, type StepInput, type TurnContextFields } from '../../contract/src/index.ts';
import type { BuilderOutput } from './types.ts';

export type { BuilderInput } from '../../contract/src/index.ts';

export const MEMORY_FILES = [`${MEMORY_DIR}/${FILES.state}`, `${MEMORY_DIR}/${FILES.plan}`, `${MEMORY_DIR}/${FILES.decisions}`] as const;
export type MemoryFile = (typeof MEMORY_FILES)[number];

export interface AppMemory {
  read(name: MemoryFile): Promise<string | null>;
  write(name: MemoryFile, content: string): Promise<void>;
}

export interface BuilderContext extends TurnContextFields {
  readonly memory: AppMemory;
  readonly signal: AbortSignal;
  emit(out: BuilderOutput, meta?: Readonly<Record<string, unknown>>): Promise<void>;
  progress?(step: StepInput): void;
}

export interface BuilderBackend {
  readonly name: string;
  handle(input: BuilderInput, ctx: BuilderContext): Promise<void>;
}
