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
export type Intent = 'app.build' | 'app.edit';

export interface Principal {
  readonly clientId: string;
  readonly storeId: string;
  readonly userId: string;
  readonly mid: string | null;
  readonly scopes: readonly string[];
}

export interface Merchant {
  readonly storeId: string;
  readonly mid: string | null;
  readonly userId: string;
}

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

export interface PlanCard {
  readonly kind: 'plan_card';
  readonly cardId: string;
  readonly planHash: string;
  readonly shopperSees: readonly string[];
  readonly merchantControls: readonly string[];
  readonly storeData: { readonly reads: readonly string[]; readonly changes: readonly string[] };
  readonly wontDo: readonly string[];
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

export interface Problem {
  readonly kind: 'problem';
  readonly what: string;
  readonly next: string;
  readonly retrying: boolean;
}

export type BuilderOutput = Question | PlanCard | Progress | Preview | TestReport | PublishCard | InstallReady | Done | Problem;
export type OutputKind = BuilderOutput['kind'];

export type OpenItem =
  | { readonly kind: 'question'; readonly id: string; readonly question: Question }
  | { readonly kind: 'plan_card'; readonly id: string; readonly hash: string }
  | { readonly kind: 'publish_card'; readonly id: string; readonly hash: string; readonly version: string };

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

export interface Approval {
  readonly kind: 'approval';
  readonly cardId: string;
  readonly hash: string;
  readonly decision: 'approve' | 'reject';
  readonly signature: ApprovalSignature;
}

export interface Cancel {
  readonly kind: 'cancel';
  readonly reason: string | null;
}

export type AryaInput = NewRequest | Answer | Approval | Cancel;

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
