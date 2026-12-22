import type { BackendEvent } from './events.ts';
import type { ApprovalDecision } from './messages.ts';

export type Intent = 'app.build' | 'app.edit';

export interface Merchant {
  readonly storeId: string;
  readonly mid: string | null;
  readonly userId: string;
}

export type BuilderInput =
  | { readonly kind: 'new_request'; readonly text: string; readonly storeFacts: Readonly<Record<string, unknown>>; readonly isNewApp: boolean }
  | { readonly kind: 'answer'; readonly questionId: string; readonly optionIds: readonly string[]; readonly text: string | null; readonly resumed: boolean }
  | {
      readonly kind: 'approval';
      readonly cardKind: 'plan_card' | 'publish_card';
      readonly cardId: string;
      readonly hash: string;
      readonly decision: ApprovalDecision;
      readonly verified: true;
      readonly resumed: boolean;
    }
  | { readonly kind: 'cancel'; readonly reason: string | null }
  | { readonly kind: 'pause' }
  | { readonly kind: 'continue' };

export type TurnEvent = BuilderInput | BackendEvent;

export interface TurnInput {
  readonly taskId: string;
  readonly turnId: string;
  readonly appId: string;
  readonly merchant: Merchant;
  readonly intent: Intent;
  readonly publishedVersion: string | null;
  readonly event: TurnEvent;
}

export interface TurnContextFields {
  readonly taskId: string;
  readonly turnId: string;
  readonly appId: string;
  readonly merchant: Merchant;
  readonly intent: Intent;
  readonly publishedVersion: string | null;
}

export function toTurnInput(event: TurnEvent, ctx: TurnContextFields): TurnInput {
  return {
    taskId: ctx.taskId,
    turnId: ctx.turnId,
    appId: ctx.appId,
    merchant: { storeId: ctx.merchant.storeId, mid: ctx.merchant.mid, userId: ctx.merchant.userId },
    intent: ctx.intent,
    publishedVersion: ctx.publishedVersion,
    event,
  };
}
