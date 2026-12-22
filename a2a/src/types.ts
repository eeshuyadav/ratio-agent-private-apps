import type { Intent, Question } from '../../contract/src/index.ts';

export type TaskState =
  | 'TASK_STATE_SUBMITTED'
  | 'TASK_STATE_WORKING'
  | 'TASK_STATE_INPUT_REQUIRED'
  | 'TASK_STATE_COMPLETED'
  | 'TASK_STATE_FAILED'
  | 'TASK_STATE_CANCELED'
  | 'TASK_STATE_REJECTED';

export const TASK_STATES: readonly TaskState[] = [
  'TASK_STATE_SUBMITTED',
  'TASK_STATE_WORKING',
  'TASK_STATE_INPUT_REQUIRED',
  'TASK_STATE_COMPLETED',
  'TASK_STATE_FAILED',
  'TASK_STATE_CANCELED',
  'TASK_STATE_REJECTED',
];

export const TERMINAL: ReadonlySet<TaskState> = new Set(['TASK_STATE_COMPLETED', 'TASK_STATE_FAILED', 'TASK_STATE_CANCELED', 'TASK_STATE_REJECTED']);

export type Scope = 'app.build' | 'app.edit' | 'app.read';
export type { Intent } from '../../contract/src/index.ts';

export interface Principal {
  readonly clientId: string;
  readonly storeId: string;
  readonly userId: string | null;
  readonly mid: string | null;
  readonly scopes: readonly string[];
}

export type {
  Answer,
  Approval,
  ApprovalSignature,
  AryaInput,
  BuilderOutput,
  Cancel,
  Done,
  InstallReady,
  Merchant,
  NewRequest,
  Option,
  AcceptanceItem,
  PlanScope,
  ProblemCode,
  OutputKind,
  PlanCard,
  Preview,
  Problem,
  Progress,
  PublishCard,
  Question,
  TestItem,
  TestReport,
} from '../../contract/src/index.ts';
export type OpenItem =
  | { readonly kind: 'question'; readonly id: string; readonly question: Question }
  | { readonly kind: 'plan_card'; readonly id: string; readonly hash: string }
  | { readonly kind: 'publish_card'; readonly id: string; readonly hash: string; readonly version: string }
  | { readonly kind: 'continue'; readonly id: string };

export type WaitingFor = 'answer' | 'approval' | 'continue';

export const waitingFor = (open: OpenItem): WaitingFor => (open.kind === 'question' ? 'answer' : open.kind === 'continue' ? 'continue' : 'approval');

export interface Part {
  readonly text?: string;
  readonly data?: unknown;
  readonly url?: string;
  readonly raw?: string;
  readonly mediaType?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface Message {
  readonly messageId: string;
  readonly role: 'ROLE_USER' | 'ROLE_AGENT';
  readonly parts: readonly Part[];
  readonly taskId?: string;
  readonly contextId?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
}

export interface Artifact {
  readonly artifactId: string;
  readonly name: string;
  readonly parts: readonly Part[];
  readonly metadata: Readonly<Record<string, unknown>>;
}

export interface TaskRecord {
  readonly id: string;
  readonly appId: string;
  readonly clientId: string;
  readonly storeId: string;
  readonly mid: string | null;
  readonly userId: string;
  readonly intent: Intent;
  state: TaskState;
  open: OpenItem | null;
  paused: boolean;
  pausedAt: number | null;
  stateSince: number;
  statusMessage: Message | null;
  approvedPublish: { readonly cardId: string; readonly version: string } | null;
  readonly createdAt: number;
  updatedAt: number;
}

export interface AppRecord {
  readonly appId: string;
  readonly storeId: string;
  readonly mid: string | null;
  readonly createdAt: number;
  publishedVersion: string | null;
}

export type StreamEvent =
  | { readonly statusUpdate: { readonly taskId: string; readonly contextId: string; readonly status: Readonly<Record<string, unknown>>; readonly metadata?: Readonly<Record<string, unknown>> } }
  | { readonly artifactUpdate: { readonly taskId: string; readonly contextId: string; readonly artifact: Artifact; readonly append: false; readonly lastChunk: true } };
