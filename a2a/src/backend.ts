import type { BuilderOutput, Intent, Merchant } from './types.ts';

export type BuilderInput =
  | { readonly kind: 'new_request'; readonly text: string; readonly storeFacts: Readonly<Record<string, unknown>>; readonly isNewApp: boolean }
  | { readonly kind: 'answer'; readonly questionId: string; readonly optionIds: readonly string[]; readonly text: string | null; readonly resumed: boolean }
  | {
      readonly kind: 'approval';
      readonly cardKind: 'plan_card' | 'publish_card';
      readonly cardId: string;
      readonly hash: string;
      readonly decision: 'approve' | 'reject';
      readonly resumed: boolean;
    }
  | { readonly kind: 'cancel'; readonly reason: string | null }
  | { readonly kind: 'pause' };

export const MEMORY_FILES = ['.builder/STATE.json', 'PLAN.md', 'DECISIONS.md'] as const;
export type MemoryFile = (typeof MEMORY_FILES)[number];

export interface AppMemory {
  read(name: MemoryFile): Promise<string | null>;
  write(name: MemoryFile, content: string): Promise<void>;
}

export interface BuilderContext {
  readonly taskId: string;
  readonly appId: string;
  readonly merchant: Merchant;
  readonly intent: Intent;
  readonly publishedVersion: string | null;
  readonly memory: AppMemory;
  readonly signal: AbortSignal;
  emit(out: BuilderOutput): Promise<void>;
}

export interface BuilderBackend {
  readonly name: string;
  handle(input: BuilderInput, ctx: BuilderContext): Promise<void>;
}
