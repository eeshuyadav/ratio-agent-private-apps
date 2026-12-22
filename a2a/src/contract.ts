import { ACCEPTANCE_ID, CONTRACT_VERSION, HASH_HEX, isSafeId, ISO_UTC, LIMITS, OUT_ID, PLAN_SCOPE, type PlanScope, planHash, PROBLEM_CODES, type ProblemCode, SEMVER, WIRE_ID } from '../../contract/src/index.ts';
import { fail } from './errors.ts';
import type { AcceptanceItem, Artifact, AryaInput, BuilderOutput, Message, Option, Part, TestItem } from './types.ts';

export { CONTRACT_VERSION };
export const TEXT_MAX = LIMITS.inputText;
const ID = WIRE_ID;
const SHORT: number = LIMITS.short;
const LIST: number = LIMITS.list;

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === 'object' && v !== null && !Array.isArray(v);

function onlyKeys(o: Rec, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) fail('invalid_request', { detail: `unknown field ${k} in ${where}` });
}

function id(v: unknown, name: string): string {
  if (typeof v !== 'string' || !ID.test(v)) fail('invalid_request', { detail: `${name} must be a printable id of 1 to 128 characters` });
  return v as string;
}

function safeId(v: unknown, name: string): string {
  if (!isSafeId(v)) fail('invalid_request', { detail: `${name} must be an id of A-Za-z0-9._:- up to 128 characters` });
  return v as string;
}

function text(v: unknown, name: string): string {
  if (typeof v !== 'string' || v.trim() === '') fail('invalid_request', { detail: `${name} must be a non-empty string` });
  if ((v as string).length > TEXT_MAX) fail('text_too_long', { detail: `${name} must be at most ${TEXT_MAX} characters` });
  return v as string;
}

export interface ProviderMeta {
  readonly storeId: string;
  readonly mid: string | null;
  readonly userId: string;
  readonly channel: string;
  readonly chatRef: string | null;
  readonly language: string | null;
}

export type ParsedInput = AryaInput | { readonly kind: 'text'; readonly text: string };

export interface ParsedSend {
  readonly messageId: string;
  readonly taskId: string | null;
  readonly contextId: string | null;
  readonly meta: ProviderMeta;
  readonly input: ParsedInput;
  readonly historyLength: number | undefined;
  readonly returnImmediately: boolean;
  readonly message: Message;
}

function parseMeta(v: unknown, key: string): ProviderMeta {
  if (!isRec(v)) fail('invalid_request', { detail: `message.metadata.${key} is required` });
  const outer = v as Rec;
  onlyKeys(outer, [key], 'message.metadata');
  const m = outer[key];
  if (!isRec(m)) fail('invalid_request', { detail: `message.metadata.${key} is required` });
  const meta = m as Rec;
  onlyKeys(meta, ['storeId', 'mid', 'actor', 'channel', 'chatRef', 'language', 'traceparent'], `message.metadata.${key}`);
  if (!isRec(meta.actor)) fail('invalid_request', { detail: 'actor is required' });
  const actor = meta.actor as Rec;
  onlyKeys(actor, ['userId'], 'actor');
  if (typeof meta.channel !== 'string' || !/^[a-z][a-z0-9_]{0,31}$/.test(meta.channel)) fail('invalid_request', { detail: 'channel is required' });
  return {
    storeId: safeId(meta.storeId, 'storeId'),
    mid: meta.mid === undefined ? null : safeId(meta.mid, 'mid'),
    userId: id(actor.userId, 'actor.userId'),
    channel: meta.channel as string,
    chatRef: meta.chatRef === undefined ? null : id(meta.chatRef, 'chatRef'),
    language: meta.language === undefined ? null : id(meta.language, 'language'),
  };
}

function parseData(d: Rec): AryaInput {
  switch (d.kind) {
    case 'new_request': {
      onlyKeys(d, ['kind', 'text', 'storeFacts', 'appId'], 'new_request');
      if (d.storeFacts !== undefined && !isRec(d.storeFacts)) fail('invalid_request', { detail: 'storeFacts must be an object' });
      if (d.storeFacts !== undefined && JSON.stringify(d.storeFacts).length > LIMITS.storeFactsBytes) fail('invalid_request', { detail: 'storeFacts is over 8 KiB' });
      return { kind: 'new_request', text: text(d.text, 'text'), storeFacts: (d.storeFacts as Rec | undefined) ?? {}, appId: d.appId === undefined || d.appId === null ? null : id(d.appId, 'appId') };
    }
    case 'answer': {
      onlyKeys(d, ['kind', 'questionId', 'optionIds', 'text'], 'answer');
      const optionIds = d.optionIds ?? [];
      if (!Array.isArray(optionIds) || optionIds.length > 5) fail('invalid_request', { detail: 'optionIds must be a list of at most 5 ids' });
      return {
        kind: 'answer',
        questionId: id(d.questionId, 'questionId'),
        optionIds: (optionIds as unknown[]).map((o) => id(o, 'optionIds[]')),
        text: d.text === undefined || d.text === null ? null : text(d.text, 'text'),
      };
    }
    case 'approval': {
      onlyKeys(d, ['kind', 'cardId', 'hash', 'decision', 'signature'], 'approval');
      if (d.decision !== 'approve' && d.decision !== 'reject') fail('invalid_request', { detail: 'decision must be approve or reject' });
      if (!isRec(d.signature)) fail('approval_signature_required');
      const s = d.signature as Rec;
      onlyKeys(s, ['kid', 'signedAt', 'value'], 'signature');
      if (typeof s.value !== 'string' || !/^[A-Za-z0-9_-]{20,200}$/.test(s.value)) fail('approval_invalid', { detail: 'signature.value must be base64url' });
      if (typeof s.signedAt !== 'string' || Number.isNaN(Date.parse(s.signedAt))) fail('approval_invalid', { detail: 'signature.signedAt must be an ISO time' });
      return {
        kind: 'approval',
        cardId: id(d.cardId, 'cardId'),
        hash: id(d.hash, 'hash'),
        decision: d.decision as 'approve' | 'reject',
        signature: { ...(s.kid === undefined ? {} : { kid: id(s.kid, 'signature.kid') }), signedAt: s.signedAt as string, value: s.value as string },
      };
    }
    case 'cancel': {
      onlyKeys(d, ['kind', 'reason'], 'cancel');
      return { kind: 'cancel', reason: d.reason === undefined ? null : text(d.reason, 'reason') };
    }
    default:
      return fail('invalid_request', { detail: 'data.kind must be new_request, answer, approval or cancel' });
  }
}

function parsePart(v: unknown): ParsedInput {
  if (!isRec(v)) fail('invalid_request', { detail: 'a part must be an object' });
  const p = v as Rec;
  onlyKeys(p, ['text', 'data', 'url', 'raw', 'mediaType', 'metadata', 'filename'], 'part');
  const set = ['text', 'data', 'url', 'raw'].filter((k) => p[k] !== undefined && p[k] !== null);
  if (set.length !== 1) fail('invalid_request', { detail: 'a part must hold exactly one of text, data, url, raw' });
  if (set[0] === 'text') return { kind: 'text', text: text(p.text, 'text') };
  if (set[0] !== 'data' || !isRec(p.data)) fail('invalid_request', { detail: 'only text and data parts are accepted' });
  return parseData(p.data as Rec);
}

export function parseSend(params: unknown, metadataKey: string): ParsedSend {
  if (!isRec(params)) fail('invalid_request', { detail: 'params must be an object' });
  const prm = params as Rec;
  onlyKeys(prm, ['message', 'configuration', 'metadata', 'tenant'], 'params');
  let historyLength: number | undefined;
  let returnImmediately = false;
  if (prm.configuration !== undefined) {
    if (!isRec(prm.configuration)) fail('invalid_request', { detail: 'configuration must be an object' });
    const c = prm.configuration as Rec;
    onlyKeys(c, ['historyLength', 'returnImmediately', 'acceptedOutputModes', 'taskPushNotificationConfig'], 'configuration');
    if (c.taskPushNotificationConfig !== undefined) fail('push_unsupported');
    if (c.historyLength !== undefined && (!Number.isInteger(c.historyLength) || (c.historyLength as number) < 0)) fail('invalid_request', { detail: 'historyLength must be a non-negative integer' });
    if (c.returnImmediately !== undefined && typeof c.returnImmediately !== 'boolean') fail('invalid_request', { detail: 'returnImmediately must be a boolean' });
    historyLength = c.historyLength as number | undefined;
    returnImmediately = c.returnImmediately === true;
  }
  if (!isRec(prm.message)) fail('invalid_request', { detail: 'message is required' });
  const m = prm.message as Rec;
  onlyKeys(m, ['messageId', 'role', 'parts', 'taskId', 'contextId', 'metadata', 'extensions', 'referenceTaskIds'], 'message');
  const messageId = id(m.messageId, 'messageId');
  if (m.role !== 'ROLE_USER') fail('invalid_request', { detail: 'role must be ROLE_USER' });
  if (!Array.isArray(m.parts) || m.parts.length !== 1) fail('invalid_request', { detail: 'message must have exactly one part' });
  const meta = parseMeta(m.metadata, metadataKey);
  const input = parsePart((m.parts as unknown[])[0]);
  const taskId = m.taskId === undefined ? null : id(m.taskId, 'taskId');
  const contextId = m.contextId === undefined ? null : id(m.contextId, 'contextId');
  const message: Message = {
    messageId,
    role: 'ROLE_USER',
    parts: m.parts as Part[],
    ...(taskId ? { taskId } : {}),
    ...(contextId ? { contextId } : {}),
    metadata: m.metadata as Rec,
  };
  return { messageId, taskId, contextId, meta, input, historyLength, returnImmediately, message };
}

function short(v: unknown, name: string, max: number = SHORT): string {
  if (typeof v !== 'string' || v.trim() === '' || v.length > max) throw new Error(`${name} must be 1 to ${max} characters`);
  return v;
}

function list(v: unknown, name: string, min = 0): string[] {
  if (!Array.isArray(v) || v.length < min || v.length > LIST) throw new Error(`${name} must be a list of ${min} to ${LIST} items`);
  return v.map((x, i) => short(x, `${name}[${i}]`));
}

function outId(v: unknown, name: string): string {
  if (typeof v !== 'string' || !OUT_ID.test(v)) throw new Error(`${name} must be a plain id`);
  return v;
}

function hashOf(v: unknown, name: string): string {
  if (typeof v !== 'string' || !HASH_HEX.test(v)) throw new Error(`${name} must be a lowercase hex sha256`);
  return v;
}

function semver(v: unknown, name: string): string {
  if (typeof v !== 'string' || !SEMVER.test(v)) throw new Error(`${name} must be a version like 1.2.0`);
  return v;
}

function isoTime(v: unknown, name: string): string {
  if (typeof v !== 'string' || !ISO_UTC.test(v) || Number.isNaN(Date.parse(v))) throw new Error(`${name} must be an ISO UTC time`);
  return v;
}

function httpsOrLocal(v: unknown, name: string): string {
  const s = short(v, name, LIMITS.url);
  const u = URL.canParse(s) ? new URL(s) : null;
  if (!u || (u.protocol !== 'https:' && !(u.protocol === 'http:' && (u.hostname === '127.0.0.1' || u.hostname === 'localhost')))) throw new Error(`${name} must be an https URL`);
  return s;
}

function options(v: unknown, where: string): Option[] {
  if (!Array.isArray(v) || v.length < LIMITS.optionsMin || v.length > LIMITS.optionsMax) throw new Error(`${where} needs ${LIMITS.optionsMin} to ${LIMITS.optionsMax} options`);
  const seen = new Set<string>();
  return (v as unknown[]).map((x, i) => {
    if (!isRec(x)) throw new Error(`${where}[${i}] must be an object`);
    strictKeys(x, ['id', 'label'], `${where}[${i}]`);
    const oid = outId(x.id, `${where}[${i}].id`);
    if (seen.has(oid)) throw new Error('option ids must be unique');
    seen.add(oid);
    return { id: oid, label: short(x.label, `${where}[${i}].label`, LIMITS.optionLabel) };
  });
}

function acceptance(v: unknown): AcceptanceItem[] {
  if (!Array.isArray(v) || v.length < 1 || v.length > LIMITS.acceptanceMax) throw new Error(`acceptance must be a list of 1 to ${LIMITS.acceptanceMax} items`);
  const seen = new Set<string>();
  return (v as unknown[]).map((x, i) => {
    if (!isRec(x)) throw new Error(`acceptance[${i}] must be an object`);
    strictKeys(x, ['id', 'text'], `acceptance[${i}]`);
    if (typeof x.id !== 'string' || !ACCEPTANCE_ID.test(x.id)) throw new Error(`acceptance[${i}].id must look like AC1`);
    if (seen.has(x.id)) throw new Error('acceptance ids must be unique');
    seen.add(x.id);
    return { id: x.id, text: short(x.text, `acceptance[${i}].text`) };
  });
}

function scopes(v: unknown): PlanScope[] {
  if (!Array.isArray(v) || v.length > LIMITS.scopesMax) throw new Error(`scopes must be a list of at most ${LIMITS.scopesMax} items`);
  const out = (v as unknown[]).map((x, i) => {
    if (typeof x !== 'string' || !PLAN_SCOPE.test(x)) throw new Error(`scopes[${i}] must look like read_orders or write_discounts`);
    return x as PlanScope;
  });
  if (new Set(out).size !== out.length) throw new Error('scopes must be unique');
  return out;
}

const OUTPUT_KEYS: Record<string, readonly string[]> = {
  question: ['kind', 'questionId', 'text', 'options', 'allowFreeText', 'multiSelect', 'why'],
  plan_card: ['kind', 'cardId', 'planHash', 'title', 'shopperSees', 'merchantControls', 'storeData', 'wontDo', 'acceptance', 'scopes'],
  progress: ['kind', 'text'],
  preview: ['kind', 'url', 'expiresAt'],
  test_report: ['kind', 'passed', 'items'],
  publish_card: ['kind', 'cardId', 'version', 'versionHash', 'goesLive', 'canAccess'],
  install_ready: ['kind', 'version', 'installUrl'],
  done: ['kind', 'summary', 'changes', 'version'],
  problem: ['kind', 'code', 'what', 'next', 'retrying', 'limit', 'options'],
};

function strictKeys(o: Rec, allowed: readonly string[], where: string): void {
  for (const k of Object.keys(o)) if (!allowed.includes(k)) throw new Error(`unknown field ${k} in ${where}`);
}

export function validateOutput(raw: unknown): BuilderOutput {
  if (!isRec(raw)) throw new Error('output must be an object');
  const o = raw;
  const allowed = typeof o.kind === 'string' ? OUTPUT_KEYS[o.kind] : undefined;
  if (!allowed) throw new Error('unknown output kind');
  strictKeys(o, allowed, String(o.kind));
  switch (o.kind) {
    case 'question': {
      const options_ = options(o.options, 'options');
      if (typeof o.allowFreeText !== 'boolean') throw new Error('allowFreeText must be a boolean');
      if (o.multiSelect !== undefined && typeof o.multiSelect !== 'boolean') throw new Error('multiSelect must be a boolean');
      return { kind: 'question', questionId: outId(o.questionId, 'questionId'), text: short(o.text, 'text', LIMITS.questionText), options: options_, allowFreeText: o.allowFreeText, ...(o.multiSelect === true ? { multiSelect: true } : {}), why: short(o.why, 'why') };
    }
    case 'plan_card': {
      if (!isRec(o.storeData)) throw new Error('storeData must be an object');
      strictKeys(o.storeData, ['reads', 'changes'], 'storeData');
      const content = {
        title: short(o.title, 'title', LIMITS.planTitle),
        shopperSees: list(o.shopperSees, 'shopperSees', 1),
        merchantControls: list(o.merchantControls, 'merchantControls'),
        storeData: { reads: list(o.storeData.reads, 'storeData.reads'), changes: list(o.storeData.changes, 'storeData.changes') },
        wontDo: list(o.wontDo, 'wontDo', 1),
        acceptance: acceptance(o.acceptance),
        scopes: scopes(o.scopes),
      };
      const claimed = hashOf(o.planHash, 'planHash');
      if (claimed !== planHash(content)) throw new Error('planHash is not the hash of this plan card');
      return { kind: 'plan_card', cardId: outId(o.cardId, 'cardId'), planHash: claimed, ...content };
    }
    case 'progress':
      return { kind: 'progress', text: short(o.text, 'text', LIMITS.progressText) };
    case 'preview':
      return { kind: 'preview', url: httpsOrLocal(o.url, 'url'), expiresAt: isoTime(o.expiresAt, 'expiresAt') };
    case 'test_report': {
      if (typeof o.passed !== 'boolean' || !Array.isArray(o.items) || o.items.length < 1 || o.items.length > LIMITS.testItemsMax) throw new Error(`test_report needs passed and 1 to ${LIMITS.testItemsMax} items`);
      const items: TestItem[] = (o.items as unknown[]).map((x, i) => {
        if (!isRec(x)) throw new Error(`items[${i}] must be an object`);
        strictKeys(x, ['name', 'type', 'result', 'screenshots', 'note'], `items[${i}]`);
        if (x.type !== 'screen' && x.type !== 'flow') throw new Error(`items[${i}].type must be screen or flow`);
        if (x.result !== 'pass' && x.result !== 'fail') throw new Error(`items[${i}].result must be pass or fail`);
        if (!Array.isArray(x.screenshots)) throw new Error(`items[${i}].screenshots must be a list`);
        if (x.screenshots.length > LIMITS.screenshotsMax) throw new Error(`items[${i}] has too many screenshots`);
        return { name: short(x.name, `items[${i}].name`, LIMITS.testItemName), type: x.type, result: x.result, screenshots: x.screenshots.map((s, j) => httpsOrLocal(s, `items[${i}].screenshots[${j}]`)), ...(x.note === undefined ? {} : { note: short(x.note, `items[${i}].note`) }) };
      });
      if (o.passed && items.some((i) => i.result !== 'pass')) throw new Error('a passed test_report cannot hold a failing item');
      return { kind: 'test_report', passed: o.passed, items };
    }
    case 'publish_card':
      return {
        kind: 'publish_card',
        cardId: outId(o.cardId, 'cardId'),
        version: semver(o.version, 'version'),
        versionHash: hashOf(o.versionHash, 'versionHash'),
        goesLive: list(o.goesLive, 'goesLive', 1),
        canAccess: list(o.canAccess, 'canAccess'),
      };
    case 'install_ready':
      return { kind: 'install_ready', version: semver(o.version, 'version'), ...(o.installUrl === undefined ? {} : { installUrl: httpsOrLocal(o.installUrl, 'installUrl') }) };
    case 'done':
      if (!('version' in o)) throw new Error('done needs version, null when nothing was published');
      return { kind: 'done', summary: short(o.summary, 'summary', LIMITS.summary), changes: list(o.changes, 'changes'), version: o.version === null ? null : semver(o.version, 'version') };
    case 'problem':
      if (typeof o.retrying !== 'boolean') throw new Error('retrying must be a boolean');
      if (!PROBLEM_CODES.includes(o.code as ProblemCode)) throw new Error(`code must be one of ${PROBLEM_CODES.join(', ')}`);
      if (o.limit !== undefined && o.limit !== 'budget') throw new Error('limit must be budget');
      if (o.limit === 'budget' && o.retrying) throw new Error('a budget limit pauses the task, so retrying must be false');
      if (o.limit === 'budget' && o.code !== 'budget_exceeded') throw new Error('a budget limit needs code budget_exceeded');
      return {
        kind: 'problem',
        code: o.code as ProblemCode,
        what: short(o.what, 'what'),
        next: short(o.next, 'next'),
        retrying: o.retrying,
        ...(o.limit === 'budget' ? { limit: 'budget' as const } : {}),
        ...(o.options === undefined ? {} : { options: options(o.options, 'options') }),
      };
    default:
      throw new Error('unknown output kind');
  }
}

export function artifactIdFor(o: BuilderOutput): string {
  switch (o.kind) {
    case 'question':
      return `question-${o.questionId}`;
    case 'plan_card':
      return `plan-${o.cardId}`;
    case 'publish_card':
      return `publish-${o.cardId}`;
    case 'test_report':
      return 'test-report';
    case 'install_ready':
      return 'install-ready';
    default:
      return o.kind;
  }
}

export const dataPart = (o: BuilderOutput): Part => ({ data: o, mediaType: 'application/json' });

export function artifactOf(o: BuilderOutput): Artifact {
  return { artifactId: artifactIdFor(o), name: o.kind, parts: [dataPart(o)], metadata: { kind: o.kind } };
}
