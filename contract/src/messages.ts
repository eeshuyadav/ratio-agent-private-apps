import type { PlanScope } from './ids.ts';

export const LIMITS = {
  inputText: 4000,
  storeFactsBytes: 8 * 1024,
  short: 500,
  list: 20,
  optionsMin: 2,
  optionsMax: 5,
  optionLabel: 80,
  questionText: 1000,
  progressText: 200,
  testItemsMax: 50,
  testItemName: 120,
  screenshotsMax: 10,
  url: 2000,
  summary: 1000,
  planTitle: 120,
  acceptanceMax: 20,
  scopesMax: 20,
} as const;

export interface Option {
  readonly id: string;
  readonly label: string;
}

export interface Question {
  readonly kind: 'question';
  readonly questionId: string;
  readonly text: string;
  readonly options: readonly Option[];
  readonly allowFreeText: boolean;
  readonly multiSelect?: boolean;
  readonly why: string;
}

export interface AcceptanceItem {
  readonly id: string;
  readonly text: string;
}

export interface PlanCardContent {
  readonly title: string;
  readonly shopperSees: readonly string[];
  readonly merchantControls: readonly string[];
  readonly storeData: { readonly reads: readonly string[]; readonly changes: readonly string[] };
  readonly wontDo: readonly string[];
  readonly acceptance: readonly AcceptanceItem[];
  readonly scopes: readonly PlanScope[];
}

export interface PlanCard extends PlanCardContent {
  readonly kind: 'plan_card';
  readonly cardId: string;
  readonly planHash: string;
}

export interface Progress {
  readonly kind: 'progress';
  readonly text: string;
}

export interface Preview {
  readonly kind: 'preview';
  readonly url: string;
  readonly expiresAt: string;
}

export interface TestItem {
  readonly name: string;
  readonly type: 'screen' | 'flow';
  readonly result: 'pass' | 'fail';
  readonly screenshots: readonly string[];
  readonly note?: string;
}

export interface TestReport {
  readonly kind: 'test_report';
  readonly passed: boolean;
  readonly items: readonly TestItem[];
}

export interface PublishCard {
  readonly kind: 'publish_card';
  readonly cardId: string;
  readonly version: string;
  readonly versionHash: string;
  readonly goesLive: readonly string[];
  readonly canAccess: readonly string[];
}

export interface InstallReady {
  readonly kind: 'install_ready';
  readonly version: string;
  readonly installUrl?: string;
}

export interface Done {
  readonly kind: 'done';
  readonly summary: string;
  readonly changes: readonly string[];
  readonly version: string | null;
}

export const PROBLEM_CODES = ['out_of_scope', 'needs_info', 'build_failed', 'test_failed', 'platform_error', 'budget_exceeded', 'timeout', 'canceled', 'internal'] as const;
export type ProblemCode = (typeof PROBLEM_CODES)[number];

export interface Problem {
  readonly kind: 'problem';
  readonly code: ProblemCode;
  readonly what: string;
  readonly next: string;
  readonly retrying: boolean;
  readonly limit?: 'budget';
  readonly options?: readonly Option[];
}

export type BuilderOutput = Question | PlanCard | Progress | Preview | TestReport | PublishCard | InstallReady | Done | Problem;
export type OutputKind = BuilderOutput['kind'];

export const OUTPUT_KINDS: readonly OutputKind[] = ['question', 'plan_card', 'progress', 'preview', 'test_report', 'publish_card', 'install_ready', 'done', 'problem'];

export type TaskStateAfter = 'TASK_STATE_INPUT_REQUIRED' | 'TASK_STATE_WORKING' | 'TASK_STATE_COMPLETED' | 'TASK_STATE_FAILED' | 'unchanged';

export function taskStateAfter(o: BuilderOutput): TaskStateAfter {
  switch (o.kind) {
    case 'question':
    case 'plan_card':
    case 'publish_card':
      return 'TASK_STATE_INPUT_REQUIRED';
    case 'done':
      return 'TASK_STATE_COMPLETED';
    case 'problem':
      if (o.limit === 'budget') return 'TASK_STATE_INPUT_REQUIRED';
      return o.retrying ? 'TASK_STATE_WORKING' : 'TASK_STATE_FAILED';
    default:
      return 'unchanged';
  }
}

export interface NewRequest {
  readonly kind: 'new_request';
  readonly text: string;
  readonly storeFacts: Readonly<Record<string, unknown>>;
  readonly appId: string | null;
}

export interface Answer {
  readonly kind: 'answer';
  readonly questionId: string;
  readonly optionIds: readonly string[];
  readonly text: string | null;
}

export interface ApprovalSignature {
  readonly kid?: string;
  readonly signedAt: string;
  readonly value: string;
}

export type ApprovalDecision = 'approve' | 'reject';

export interface Approval {
  readonly kind: 'approval';
  readonly cardId: string;
  readonly hash: string;
  readonly decision: ApprovalDecision;
  readonly signature: ApprovalSignature;
}

export interface Cancel {
  readonly kind: 'cancel';
  readonly reason: string | null;
}

export type AryaInput = NewRequest | Answer | Approval | Cancel;
export type InputKind = AryaInput['kind'];

export const INPUT_KINDS: readonly InputKind[] = ['new_request', 'answer', 'approval', 'cancel'];
