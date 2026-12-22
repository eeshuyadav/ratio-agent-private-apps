import { MemoryError } from './errors.ts';
import { type ChangelogEntry, type Decision, validateChangelogEntry, validateDecision } from './schema.ts';

const MARK = /^<!-- entry (\{.*\}) -->$/;

const encodeJson = (v: unknown) => JSON.stringify(v).replace(/</g, '\\u003c').replace(/>/g, '\\u003e');

function parseEntries<T>(body: string | null, file: string, validate: (v: unknown, path: string) => T): T[] {
  if (!body) return [];
  const out: T[] = [];
  for (const [i, line] of body.split('\n').entries()) {
    const m = MARK.exec(line.trim());
    if (!m) continue;
    let raw: unknown;
    try {
      raw = JSON.parse(m[1]);
    } catch {
      throw new MemoryError('invalid_state', `${file} line ${i + 1}: entry is not valid JSON`);
    }
    out.push(validate(raw, `${file}[${out.length}]`));
  }
  return out;
}

const quote = (s: string) =>
  s
    .split('\n')
    .map((l) => `  > ${l}`)
    .join('\n');

export function renderDecision(d: Decision): string {
  return [`### ${d.id}: ${d.question.replace(/\s+/g, ' ')}`, '- Answer (verbatim):', quote(d.answer), `- Reason: ${d.reason.replace(/\s+/g, ' ')}`, `- Turn: ${d.turnId} at ${d.at}`].join('\n');
}

export function renderChangelog(c: ChangelogEntry): string {
  return `- v${c.version} (${c.at.slice(0, 10)}): ${c.summary}`;
}

export function encodeDecisions(entries: Decision[]): string {
  const blocks = entries.map((d) => `${renderDecision(d)}\n<!-- entry ${encodeJson(d)} -->`);
  return `# Decisions\n\nAppend-only. Every answer the merchant gave, verbatim, and why it matters.\n\n${blocks.join('\n\n')}\n`;
}

export function encodeChangelog(entries: ChangelogEntry[]): string {
  const blocks = entries.map((c) => `${renderChangelog(c)}\n<!-- entry ${encodeJson(c)} -->`);
  return `# Changelog\n\nAppend-only. One line per release, in the merchant's words.\n\n${blocks.join('\n')}\n`;
}

export const parseDecisions = (body: string | null) => parseEntries(body, 'DECISIONS.md', validateDecision);
export const parseChangelog = (body: string | null) => parseEntries(body, 'CHANGELOG.md', validateChangelogEntry);
