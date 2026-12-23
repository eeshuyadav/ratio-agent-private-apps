import type { AppSecretRef, SecretSink } from './secrets.ts';
import type { AppCredentials } from './types.ts';

export interface PlatformSecretSinkOptions {
  readonly platformUrl?: string;
  readonly internalKey?: string;
  readonly fetch?: typeof fetch;
}

export const DEFAULT_PLATFORM_URL = 'http://127.0.0.1:4100';

export class PlatformSecretSink implements SecretSink {
  readonly platformUrl: string;
  readonly #key: string;
  readonly #fetch: typeof fetch;
  constructor(o: PlatformSecretSinkOptions = {}) {
    this.platformUrl = (o.platformUrl ?? process.env.RUNTIME_PLATFORM_URL ?? DEFAULT_PLATFORM_URL).replace(/\/+$/, '');
    const key = o.internalKey ?? process.env.RUNTIME_INTERNAL_KEY;
    if (!key) throw new Error('PlatformSecretSink needs RUNTIME_INTERNAL_KEY (the Platform API internal key)');
    this.#key = key;
    this.#fetch = o.fetch ?? globalThis.fetch;
  }
  async putAppCredentials(ref: AppSecretRef, creds: AppCredentials): Promise<void> {
    const url = `${this.platformUrl}/internal/apps/${encodeURIComponent(ref.appSlug)}/credentials`;
    const res = await this.#fetch(url, {
      method: 'PUT',
      headers: { 'content-type': 'application/json', 'x-internal-key': this.#key },
      body: JSON.stringify({ client_id: creds.clientId, client_secret: creds.clientSecret }),
    });
    await res.body?.cancel();
    if (!res.ok) throw new Error(`platform refused the credentials for ${ref.appSlug}: HTTP ${res.status}`);
  }
  toJSON(): { platformUrl: string } {
    return { platformUrl: this.platformUrl };
  }
}
