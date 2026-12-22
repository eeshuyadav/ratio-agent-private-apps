import { CONTRACT_VERSION } from './contract.ts';

export const SCOPES: Readonly<Record<string, string>> = {
  'app.build': 'Start a new private app for one store',
  'app.edit': 'Change an existing private app of one store',
  'app.read': 'Read tasks of one store',
};

export interface CardAuth {
  readonly serviceJwt: boolean;
  readonly clientCredentials: boolean;
}

export function agentCard(publicUrl: string, auth: CardAuth = { serviceJwt: false, clientCredentials: true }): Record<string, unknown> {
  const schemes: Record<string, unknown> = {};
  if (auth.serviceJwt) {
    schemes.aryaJwt = { httpAuthSecurityScheme: { scheme: 'Bearer', bearerFormat: 'JWT', description: 'EdDSA JWT signed by Arya for each call, verified against its JWKS' } };
  }
  if (auth.clientCredentials || !auth.serviceJwt) {
    schemes.builderOAuth = {
      oauth2SecurityScheme: {
        description: 'client_credentials with an EdDSA JWT client assertion (RFC 7523)',
        flows: { clientCredentials: { tokenUrl: `${publicUrl}/oauth/token`, scopes: SCOPES } },
      },
    };
  }
  const requirement = (scope: string): Record<string, unknown>[] => Object.keys(schemes).map((k) => ({ schemes: { [k]: { list: k === 'aryaJwt' ? [] : [scope] } } }));
  return {
    name: 'Ratio App Builder',
    description: 'Builds, tests and privately publishes a custom app for one merchant store, through a conversation relayed by Arya.',
    version: CONTRACT_VERSION,
    provider: { organization: 'Ratio', url: publicUrl },
    supportedInterfaces: [{ url: `${publicUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: schemes,
    securityRequirements: requirement('app.read'),
    defaultInputModes: ['application/json', 'text/plain'],
    defaultOutputModes: ['application/json'],
    skills: [
      {
        id: 'app.build',
        name: 'Build a private app',
        description: 'Ask, plan, build, test and publish a new app for one store. Needs a signed plan approval and a signed publish approval.',
        tags: ['apps', 'build'],
        examples: ['Show a free shipping banner to first-time shoppers'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
        securityRequirements: requirement('app.build'),
      },
      {
        id: 'app.edit',
        name: 'Change a private app',
        description: 'Change an app this store already has. contextId is the appId.',
        tags: ['apps', 'edit'],
        examples: ['Make the banner text bigger'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
        securityRequirements: requirement('app.edit'),
      },
    ],
  };
}
