import { readFileSync } from "node:fs";
import { planHash, versionHash } from "../../contract/src/hash.ts";

export { APPROVAL_DOMAIN, approvalMessage, canonicalJson, planHash, planHashInput, sha256Hex, versionHash, type VersionHashInput } from "../../contract/src/hash.ts";

if (import.meta.main) {
  const [kind, file] = process.argv.slice(2);
  const data = JSON.parse(readFileSync(file, "utf8"));
  console.log(kind === "version" ? versionHash(data) : planHash(data));
}
