export const REDACTED = '[REDACTED]';

const KEY_WORDS =
  'password|passwd|pwd|passphrase|secret|client[_-]?secret|api[_-]?key|apikey|access[_-]?key(?:[_-]?id)?|secret[_-]?key|private[_-]?key|auth[_-]?token|access[_-]?token|refresh[_-]?token|token|bearer|authorization|session[_-]?id|cookie|credentials?';

const PATTERNS: Array<[RegExp, string | ((m: string, ...g: string[]) => string)]> = [
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z0-9 ]*PRIVATE KEY-----|$)/g, REDACTED],
  [/\b([a-z][a-z0-9+.-]*:\/\/)([^\s:/@]+):([^\s@/]+)@/gi, (_m, scheme, user) => `${scheme}${user}:${REDACTED}@`],
  [/\b(?:AKIA|ASIA|AGPA|AIDA|AROA|ANPA)[A-Z0-9]{16}\b/g, REDACTED],
  [/\bsk-ant-[A-Za-z0-9_-]{10,}/g, REDACTED],
  [/\b(?:sk|rk|pk)_(?:live|test)_[A-Za-z0-9]{10,}/g, REDACTED],
  [/\bsk-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}/g, REDACTED],
  [/\bgithub_pat_[A-Za-z0-9_]{20,}/g, REDACTED],
  [/\bglpat-[A-Za-z0-9_-]{20,}/g, REDACTED],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/g, REDACTED],
  [/\bAIza[0-9A-Za-z_-]{35}\b/g, REDACTED],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, REDACTED],
  [/\b(Bearer|Basic|Token)\s+[A-Za-z0-9._~+/=-]{8,}/g, (_m, kind) => `${kind} ${REDACTED}`],
  [
    new RegExp(`(["']?\\b(?:[A-Za-z0-9]+[_-])*(?:${KEY_WORDS})\\b["']?\\s*(?:=|:|=>)\\s*)(?!\\[REDACTED\\]|(?:Bearer|Basic|Token)\\s)(?:"[^"\\n]*"|'[^'\\n]*'|[^\\s,;"'\`]+)`, 'gi'),
    (_m, lead) => `${lead}${REDACTED}`,
  ],
  [/\b[0-9a-fA-F]{32,}\b/g, REDACTED],
];

function entropy(s: string): number {
  const counts = new Map<string, number>();
  for (const ch of s) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let h = 0;
  for (const n of counts.values()) {
    const p = n / s.length;
    h -= p * Math.log2(p);
  }
  return h;
}

const BASE64ISH = /[A-Za-z0-9+/_-]{32,}={0,2}/g;

function looksRandom(token: string): boolean {
  const core = token.replace(/=+$/, '');
  if (core.length < 32) return false;
  if (!/[0-9]/.test(core) || !/[A-Z]/.test(core) || !/[a-z]/.test(core)) return false;
  const segments = core.split('/');
  if (segments.length > 1 && segments.every((s) => s.length < 24)) return false;
  return entropy(core) >= 4.2;
}

export type Redaction = { text: string; count: number };

export function redactSecrets(input: string): Redaction {
  let count = 0;
  let text = input;
  for (const [re, rep] of PATTERNS) {
    text = text.replace(re, (...args) => {
      const m = args[0] as string;
      const out = typeof rep === 'string' ? rep : rep(m, ...(args.slice(1, -2) as string[]));
      if (out !== m) count++;
      return out;
    });
  }
  text = text.replace(BASE64ISH, (m) => {
    if (m.includes(REDACTED.slice(1, -1)) || !looksRandom(m)) return m;
    count++;
    return REDACTED;
  });
  return { text, count };
}

export function containsSecret(input: string): boolean {
  return redactSecrets(input).count > 0;
}
