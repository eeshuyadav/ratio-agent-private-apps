import { type PublishDeps, type PublishPrivateInput, publishPrivate } from './pipeline.ts';
import type { Environment, PublishResult } from './state.ts';

export interface BuilderFrozenBuild {
  readonly appId: string;
  readonly version: string;
  readonly versionHash: string;
  readonly bundleSha256: string;
  readonly path: string;
}

export interface BuilderPublishRequest {
  readonly appId: string;
  readonly taskId: string;
  readonly version: string;
  readonly versionHash: string;
  readonly frozen: BuilderFrozenBuild;
}

export interface BuilderAppTarget {
  readonly appSlug: string;
  readonly merchantId: string;
  readonly adminZipPath: string;
  readonly scopes: readonly string[];
  readonly webhooks: readonly string[];
  readonly redirectUri: string;
  readonly appName?: string;
  readonly changelog?: string;
}

export interface EcosystemPublisherOptions {
  readonly environment: Environment;
  readonly allowProd?: boolean;
  readonly deps: PublishDeps;
  readonly resolve: (r: BuilderPublishRequest) => Promise<BuilderAppTarget>;
  readonly onPublished?: (r: BuilderPublishRequest, result: PublishResult) => Promise<void>;
}

export class EcosystemPublisher {
  readonly #o: EcosystemPublisherOptions;
  constructor(o: EcosystemPublisherOptions) {
    this.#o = o;
  }

  async publish(r: BuilderPublishRequest): Promise<void> {
    const t = await this.#o.resolve(r);
    const input: PublishPrivateInput = {
      ...t,
      environment: this.#o.environment,
      allowProd: this.#o.allowProd,
      version: r.version,
      releaseHash: r.versionHash,
    };
    const result = await publishPrivate(input, this.#o.deps);
    await this.#o.onPublished?.(r, result);
  }
}
