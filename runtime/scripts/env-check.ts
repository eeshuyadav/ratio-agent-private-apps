const RULES: { re: RegExp; what: string }[] = [
  { re: /\bprocess\s*(?:\?\.|\.)\s*env\b(?!\s*\.\s*NODE_ENV\b)(?!\s*\[\s*(['"`])NODE_ENV\1\s*\])/g, what: "reads process.env" },
  { re: /\bprocess\s*(?:\?\.)?\[\s*(['"`])env\1\s*\]/g, what: "reads process.env" },
  { re: /\bprocess\s*(?:\?\.)?\[\s*(?!['"`])/g, what: "computed access on process" },
  { re: /\{[^{}]*\benv\b[^{}]*\}\s*=\s*(?:globalThis\s*\.\s*|global\s*\.\s*)?process\b/g, what: "destructures env from process" },
  { re: /\b(?:globalThis|global)\s*(?:\.\s*process\b|\[\s*(['"`])process\1\s*\])/g, what: "reaches process through the global object" },
];

export function envReads(src: string): string[] {
  const found: string[] = [];
  for (const { re, what } of RULES) {
    for (const m of src.matchAll(re)) {
      const line = src.slice(0, m.index).split("\n").length;
      found.push(`line ${line}: ${what}`);
    }
  }
  return found;
}
