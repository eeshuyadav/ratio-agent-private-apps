import { defaultAppName, type PublishPrivateInput, webhookUrlFor } from './pipeline.ts';
import type { Environment } from './state.ts';

export const DEVELOPER_API: Readonly<Record<Environment, string>> = {
  sandbox: 'https://api-dev.ratio.store/sandbox/aes/api/v1',
  prod: 'https://api.ratio.store/aes/api/v1',
};

export interface PlannedCall {
  readonly step: string;
  readonly method: string;
  readonly path: string;
  readonly body?: unknown;
  readonly when?: string;
}

export function planCalls(input: PublishPrivateInput, gatewayBaseUrl: string, opts: { serviceAccount?: boolean } = {}): PlannedCall[] {
  const name = input.appName ?? defaultAppName(input.appSlug, input.merchantId);
  const url = webhookUrlFor(gatewayBaseUrl, input.appSlug);
  const calls: PlannedCall[] = [];
  if (opts.serviceAccount) calls.push({ step: 'auth', method: 'POST', path: '/developers/signin', body: { email: '<from SecretSource>', password: '<from SecretSource>' }, when: 'no cached token, or it expires within 60 s' });
  calls.push(
    { step: 'app', method: 'GET', path: `/applications/developer/:developerId?page=1&limit=100&status=all&search=${encodeURIComponent(name)}`, when: 'no app record in the state store' },
    {
      step: 'app',
      method: 'POST',
      path: '/applications',
      body: { name, categoryIds: input.categoryIds?.length ? input.categoryIds : ['<Other category id from GET /categories>'], redirectUri: input.redirectUri || undefined, scopeIds: input.scopes.length ? input.scopes.map((x) => `<id of ${x} from GET /scopes>`) : undefined, appType: 'private', merchantIds: [input.merchantId], appKind: 'embedded' },
      when: 'no app with this name exists',
    },
    { step: 'whitelist', method: 'GET', path: '/applications/:appId/private-merchants' },
    { step: 'whitelist', method: 'POST', path: '/applications/:appId/private-merchants', body: { merchantIds: [input.merchantId] }, when: 'merchant is not on the list' },
  );
  if (input.ecosystemManifest !== undefined) calls.push({ step: 'manifest', method: 'POST', path: '/applications/:appId/manifest/validate', body: '<ecosystemManifest>' });
  calls.push(
    { step: 'upload', method: 'GET', path: '/applications/:appId/versions', when: 'always; adopts the version if a crash left it uploaded' },
    { step: 'upload', method: 'POST', path: '/applications/:appId/upload-build', body: { buildZip: `<${input.adminZipPath}>`, version: input.version, changelog: input.changelog ?? `Release ${input.version}` }, when: `version ${input.version} does not exist yet` },
    { step: 'confirm', method: 'GET', path: '/applications/versions/:versionId', when: 'polled until status is published' },
  );
  if (input.promote !== false) {
    calls.push(
      { step: 'promote', method: 'POST', path: '/applications/:appId/versions/:versionId/promote', body: { reason: `Ratio App Builder release ${input.version}` } },
      { step: 'promote', method: 'GET', path: '/applications/:appId/promotions/:promotionId' },
    );
  }
  if (input.webhooks.length) {
    calls.push(
      { step: 'webhooks', method: 'GET', path: '/app-webhooks/developer/:appId' },
      { step: 'webhooks', method: 'POST', path: '/app-webhooks/developer/:appId/bulk', body: { webhookUrl: url, eventNames: [...input.webhooks] }, when: 'some topics are not registered to this URL' },
    );
  }
  calls.push({ step: 'credentials', method: 'GET', path: '/applications/:appId/credentials', when: 'credentials not yet in the SecretSink; the response goes to the sink only' });
  return calls;
}
