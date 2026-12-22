import { createHash, createPrivateKey, generateKeyPairSync, randomBytes, type KeyObject } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

export interface PublicJwk {
  readonly kty: "OKP";
  readonly crv: "Ed25519";
  readonly x: string;
  readonly kid: string;
  readonly alg: "EdDSA";
  readonly use: "sig";
}

export interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyObject;
  readonly jwk: PublicJwk;
}

export interface DashboardKeys {
  readonly service: SigningKey;
  readonly approval: SigningKey;
  readonly sessionSecret: Buffer;
}

interface StoredKey {
  readonly x: string;
  readonly d: string;
}

interface StoredKeys {
  readonly version: 1;
  readonly service: StoredKey;
  readonly approval: StoredKey;
  readonly session: string;
}

export const defaultKeysFile = (): string => process.env.BUILDER_KEYS_FILE ?? join(process.cwd(), "..", "data", "builder-web", "builder-keys.json");

const thumbprint = (x: string): string => createHash("sha256").update(`{"crv":"Ed25519","kty":"OKP","x":"${x}"}`).digest("base64url");

function fresh(): StoredKey {
  const { privateKey } = generateKeyPairSync("ed25519");
  const jwk = privateKey.export({ format: "jwk" }) as { x: string; d: string };
  return { x: jwk.x, d: jwk.d };
}

function toSigning(k: StoredKey): SigningKey {
  const kid = thumbprint(k.x);
  return {
    kid,
    privateKey: createPrivateKey({ key: { kty: "OKP", crv: "Ed25519", x: k.x, d: k.d }, format: "jwk" }),
    jwk: { kty: "OKP", crv: "Ed25519", x: k.x, kid, alg: "EdDSA", use: "sig" },
  };
}

const cache = new Map<string, DashboardKeys>();

export function loadKeys(file: string = defaultKeysFile()): DashboardKeys {
  const hit = cache.get(file);
  if (hit) return hit;
  let stored: StoredKeys;
  if (existsSync(/*turbopackIgnore: true*/ file)) {
    stored = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as StoredKeys;
  } else {
    stored = { version: 1, service: fresh(), approval: fresh(), session: randomBytes(32).toString("base64url") };
    mkdirSync(/*turbopackIgnore: true*/ dirname(file), { recursive: true, mode: 0o700 });
    try {
      writeFileSync(/*turbopackIgnore: true*/ file, `${JSON.stringify(stored)}\n`, { mode: 0o600, flag: "wx" });
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code !== "EEXIST") throw e;
      stored = JSON.parse(readFileSync(/*turbopackIgnore: true*/ file, "utf8")) as StoredKeys;
    }
  }
  if (!stored.session) {
    stored = { ...stored, session: randomBytes(32).toString("base64url") };
    writeFileSync(/*turbopackIgnore: true*/ file, `${JSON.stringify(stored)}\n`, { mode: 0o600 });
  }
  chmodSync(/*turbopackIgnore: true*/ file, 0o600);
  const keys = { service: toSigning(stored.service), approval: toSigning(stored.approval), sessionSecret: Buffer.from(stored.session, "base64url") };
  cache.set(file, keys);
  return keys;
}

export const jwksOf = (k: SigningKey): { keys: PublicJwk[] } => ({ keys: [k.jwk] });

export function writePublicJwks(dir: string, keys: DashboardKeys = loadKeys()): { service: string; approval: string } {
  mkdirSync(/*turbopackIgnore: true*/ dir, { recursive: true });
  const service = join(dir, "builder-service.jwks.json");
  const approval = join(dir, "builder-approval.jwks.json");
  writeFileSync(/*turbopackIgnore: true*/ service, `${JSON.stringify(jwksOf(keys.service))}\n`);
  writeFileSync(/*turbopackIgnore: true*/ approval, `${JSON.stringify(jwksOf(keys.approval))}\n`);
  return { service, approval };
}
