import { renderChangelog, renderDecision } from './entries.ts';
import type { AppState, ChangelogEntry, Decision } from './schema.ts';
import { redactSecrets } from './secrets.ts';

export const DEFAULT_BUDGET_CHARS = 12_000;

export type MemorySnapshot = {
  state: AppState;
  plan: string | null;
  prd: string | null;
  decisions: Decision[];
  changelog: ChangelogEntry[];
  conversation: string | null;
  draftFiles: string[];
  releases: number[];
};

export type TrimRecord = { section: 'changelog' | 'draftFiles' | 'conversation' | 'decisions' | 'prd' | 'plan' | 'block'; kept: number; total: number; unit: 'entries' | 'files' | 'chars' };

export type PromptBlock = { markdown: string; chars: number; budget: number; trimmed: TrimRecord[]; hardCut: boolean };

type Limits = { changelog: number; files: number; conversation: number; decisions: number; prd: number };

const STEPS: Array<Partial<Limits>> = [
  { changelog: 10 },
  { files: 40 },
  { conversation: 2000 },
  { decisions: 10 },
  { changelog: 3 },
  { prd: 2000 },
  { conversation: 600 },
  { files: 10 },
  { prd: 0 },
  { conversation: 0 },
  { decisions: 5 },
  { changelog: 1 },
  { files: 0 },
  { decisions: 3 },
  { changelog: 0 },
  { decisions: 1 },
];

const tail = (s: string, n: number) => (s.length <= n ? s : `[earlier part trimmed]\n...${s.slice(s.length - n)}`);
const head = (s: string, n: number) => (s.length <= n ? s : `${s.slice(0, n)}...\n[rest trimmed]`);

function render(m: MemorySnapshot, l: Limits): string {
  const s = m.state;
  const out: string[] = [];
  out.push(`<app_memory app="${s.appId}" kit="${s.kitVersion}">`);
  out.push(`## App memory: ${s.appId}`);
  out.push(
    'You wrote this for yourself in earlier turns. It is the source of truth for this app. ' +
      'Do not ask the merchant again for anything already answered under Decisions. ' +
      `Build with kit ${s.kitVersion} unless a decision says otherwise. Full files are in .builder/.`,
  );
  out.push('### State', '```json', JSON.stringify(s, null, 2), '```');
  if (s.openQuestion) {
    const opts = s.openQuestion.options.length ? ` Options: ${s.openQuestion.options.map((o) => `${o.id} (${o.label})`).join(' | ')}` : '';
    out.push('### Waiting on the merchant', `${s.openQuestion.id}: ${s.openQuestion.text}${opts}`);
  }
  out.push('### Approved plan (merchant words)', m.plan?.trim() || '(no plan approved yet)');

  const dKept = m.decisions.slice(Math.max(0, m.decisions.length - l.decisions));
  out.push(`### Decisions (${dKept.length} of ${m.decisions.length}, newest last)`);
  if (dKept.length < m.decisions.length) {
    const omitted = m.decisions.slice(0, m.decisions.length - dKept.length);
    out.push(`Older decisions omitted here: ${omitted[0].id} to ${omitted.at(-1)?.id}. Read .builder/DECISIONS.md before changing anything they cover.`);
  }
  out.push(dKept.length ? dKept.map(renderDecision).join('\n\n') : '(none yet)');

  const cKept = m.changelog.slice(Math.max(0, m.changelog.length - l.changelog));
  out.push(`### Changelog (${cKept.length} of ${m.changelog.length})`);
  out.push(cKept.length ? cKept.map(renderChangelog).join('\n') : m.changelog.length ? '(omitted, see .builder/CHANGELOG.md)' : '(no releases yet)');

  if (m.conversation?.trim()) {
    out.push('### Conversation so far (summary)', l.conversation > 0 ? tail(m.conversation.trim(), l.conversation) : '(omitted, see .builder/conversation.md)');
  }
  if (m.prd?.trim()) {
    out.push('### Technical spec (PRD)', l.prd > 0 ? head(m.prd.trim(), l.prd) : '(omitted, see .builder/PRD.md)');
  }
  out.push(`### Draft files (${m.draftFiles.length})`);
  if (m.draftFiles.length) {
    const shown = m.draftFiles.slice(0, l.files);
    out.push(shown.map((f) => `- ${f}`).join('\n') + (shown.length < m.draftFiles.length ? `\n- ... ${m.draftFiles.length - shown.length} more` : ''));
  } else out.push('(empty)');
  out.push('### Releases', m.releases.length ? m.releases.map((v) => `v${v}`).join(', ') : '(none)');
  return out.join('\n\n');
}

export function buildPromptBlock(m: MemorySnapshot, budget = DEFAULT_BUDGET_CHARS): PromptBlock {
  const l: Limits = {
    changelog: m.changelog.length,
    files: m.draftFiles.length,
    conversation: m.conversation?.length ?? 0,
    decisions: m.decisions.length,
    prd: m.prd?.length ?? 0,
  };
  const reserve = 600;
  let body = render(m, l);
  for (const step of STEPS) {
    if (body.length + reserve <= budget) break;
    for (const [k, v] of Object.entries(step) as Array<[keyof Limits, number]>) l[k] = Math.min(l[k], v);
    body = render(m, l);
  }

  const trimmed: TrimRecord[] = [];
  const note = (section: TrimRecord['section'], kept: number, total: number, unit: TrimRecord['unit']) => {
    if (kept < total) trimmed.push({ section, kept, total, unit });
  };
  note('changelog', l.changelog, m.changelog.length, 'entries');
  note('draftFiles', l.files, m.draftFiles.length, 'files');
  note('conversation', l.conversation, m.conversation?.trim().length ?? 0, 'chars');
  note('decisions', l.decisions, m.decisions.length, 'entries');
  note('prd', l.prd, m.prd?.trim().length ?? 0, 'chars');

  const footer = (extra: TrimRecord[]) => {
    const all = [...trimmed, ...extra];
    const lines = all.length ? ['### Trimmed to fit', ...all.map((t) => `- ${t.section}: kept ${t.kept} of ${t.total} ${t.unit}`)] : [];
    return `${lines.length ? `\n\n${lines.join('\n')}` : ''}\n</app_memory>`;
  };

  let markdown = redactSecrets(body + footer([])).text;
  let hardCut = false;
  if (markdown.length > budget) {
    hardCut = true;
    const cutRecord: TrimRecord = { section: 'block', kept: 0, total: body.length, unit: 'chars' };
    const suffix = footer([cutRecord]);
    const room = Math.max(0, budget - suffix.length - 40);
    cutRecord.kept = room;
    markdown = redactSecrets(`${body.slice(0, room)}\n...[cut at budget]${footer([cutRecord])}`).text;
    trimmed.push(cutRecord);
  }
  return { markdown, chars: markdown.length, budget, trimmed, hardCut };
}
