import { chmod, readFile, rename, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AppSecretRef, SecretSink } from './secrets.ts';
import type { AppCredentials } from './types.ts';

async function merge(file: string, slug: string, entry: Record<string, string>): Promise<void> {
  const data = JSON.parse(await readFile(file, 'utf8')) as { apps?: Record<string, Record<string, string>> };
  data.apps = { ...(data.apps ?? {}), [slug]: { ...(data.apps?.[slug] ?? {}), ...entry } };
  const tmp = `${file}.${process.pid}.tmp`;
  await writeFile(tmp, JSON.stringify(data, null, 2), { mode: 0o600 });
  await rename(tmp, file);
  await chmod(file, 0o600);
}

export class RuntimeSecretSink implements SecretSink {
  readonly #dir: string;
  constructor(secretsDir: string) {
    this.#dir = secretsDir;
  }
  async putAppCredentials(ref: AppSecretRef, creds: AppCredentials): Promise<void> {
    const entry = { client_id: creds.clientId, client_secret: creds.clientSecret };
    await merge(path.join(this.#dir, 'gateway-secrets.json'), ref.appSlug, entry);
    await merge(path.join(this.#dir, 'platform-secrets.json'), ref.appSlug, entry);
  }
}
