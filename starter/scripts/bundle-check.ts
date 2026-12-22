import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { stageBackend, starterRoot } from "./stage-backend.ts";

const runtime = path.resolve(process.env.RUNTIME_DIR ?? path.join(starterRoot, "../runtime"));
for (const need of ["scripts/bundle.ts", "shim/src/shim.ts"]) {
  if (!existsSync(path.join(runtime, need))) {
    console.error(`runtime not found: ${path.join(runtime, need)} is missing. Set RUNTIME_DIR.`);
    process.exit(1);
  }
}

const work = realpathSync(mkdtempSync(path.join(os.tmpdir(), "starter-bundle-")));
let code = 0;
try {
  mkdirSync(path.join(work, "scripts"), { recursive: true });
  cpSync(path.join(runtime, "scripts/bundle.ts"), path.join(work, "scripts/bundle.ts"));
  cpSync(path.join(runtime, "shim/src"), path.join(work, "shim/src"), { recursive: true });
  symlinkSync(path.join(starterRoot, "node_modules"), path.join(work, "node_modules"), "dir");
  writeFileSync(path.join(work, "package.json"), `${JSON.stringify({ type: "module", private: true })}\n`);
  const { slug } = stageBackend(path.join(work, "apps"), path.join(work, "shim/src/shim.ts"));
  execFileSync(process.execPath, [path.join(work, "scripts/bundle.ts"), slug], { cwd: work, stdio: "inherit" });
  const zip = path.join(work, "dist", `${slug}.zip`);
  console.log(`bundle check passed with ${path.relative(path.dirname(runtime), path.join(runtime, "scripts/bundle.ts"))}, zip ${statSync(zip).size} bytes`);
} catch {
  code = 1;
  console.error("bundle check failed");
} finally {
  if (process.env.KEEP_BUNDLE === "1") console.log(`kept ${work}`);
  else rmSync(work, { recursive: true, force: true });
}
process.exit(code);
