import type { Environment } from './state.ts';
import type { AppCredentials } from './types.ts';

export interface AppSecretRef {
  readonly environment: Environment;
  readonly appSlug: string;
  readonly merchantId: string;
  readonly appId: string;
}

export interface SecretSink {
  putAppCredentials(ref: AppSecretRef, creds: AppCredentials): Promise<void>;
}

export class MemorySecretSink implements SecretSink {
  readonly #store = new Map<string, AppCredentials>();
  writes = 0;
  async putAppCredentials(ref: AppSecretRef, creds: AppCredentials): Promise<void> {
    this.writes++;
    this.#store.set(`${ref.environment}:${ref.appId}`, { clientId: creds.clientId, clientSecret: creds.clientSecret });
  }
  has(environment: Environment, appId: string): boolean {
    return this.#store.has(`${environment}:${appId}`);
  }
  clientIdOf(environment: Environment, appId: string): string | undefined {
    return this.#store.get(`${environment}:${appId}`)?.clientId;
  }
  matches(environment: Environment, appId: string, secret: string): boolean {
    return this.#store.get(`${environment}:${appId}`)?.clientSecret === secret;
  }
  toJSON(): { entries: number } {
    return { entries: this.#store.size };
  }
}
