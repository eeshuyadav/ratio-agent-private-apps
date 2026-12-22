import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';

const arya = pathToFileURL(`${process.env.ARYA_BE_DIR}/src/`).href;
const ts = createRequire(import.meta.url)('typescript');

export async function resolve(specifier, context, next) {
  if (context.parentURL?.startsWith(arya) && specifier.startsWith('.') && !/\.[cm]?[jt]s$/.test(specifier)) {
    const candidate = new URL(`${specifier}.ts`, context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return { url: candidate.href, shortCircuit: true, format: 'module' };
  }
  return next(specifier, context);
}

export async function load(url, context, next) {
  if (url.startsWith(arya) && url.endsWith('.ts')) {
    const fileName = fileURLToPath(url);
    const out = ts.transpileModule(readFileSync(fileName, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022, experimentalDecorators: true }, fileName });
    return { format: 'module', source: out.outputText, shortCircuit: true };
  }
  return next(url, context);
}
