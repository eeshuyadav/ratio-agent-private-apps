import { CONTRACT_VERSION } from './contract.ts';

export const SCOPES: Readonly<Record<string, string>> = {
  'app.build': 'Start a new private app for one store',
  'app.edit': 'Change an existing private app of one store',
  'app.read': 'Read tasks of one store',
};

export function agentCard(publicUrl: string): Record<string, unknown> {
  return {
    name: 'Ratio App Builder',
    description: 'Builds, tests and privately publishes a custom app for one merchant store, through a conversation relayed by Arya.',
    version: CONTRACT_VERSION,
    provider: { organization: 'Ratio', url: publicUrl },
    supportedInterfaces: [{ url: `${publicUrl}/a2a`, protocolBinding: 'JSONRPC', protocolVersion: '1.0' }],
    capabilities: { streaming: true, pushNotifications: false, extendedAgentCard: false },
    securitySchemes: {
      builderOAuth: {
        oauth2SecurityScheme: {
          description: 'client_credentials with an EdDSA JWT client assertion (RFC 7523)',
          flows: { clientCredentials: { tokenUrl: `${publicUrl}/oauth/token`, scopes: SCOPES } },
        },
      },
    },
    securityRequirements: [{ schemes: { builderOAuth: { list: ['app.read'] } } }],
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
        securityRequirements: [{ schemes: { builderOAuth: { list: ['app.build'] } } }],
      },
      {
        id: 'app.edit',
        name: 'Change a private app',
        description: 'Change an app this store already has. contextId is the appId.',
        tags: ['apps', 'edit'],
        examples: ['Make the banner text bigger'],
        inputModes: ['application/json', 'text/plain'],
        outputModes: ['application/json'],
        securityRequirements: [{ schemes: { builderOAuth: { list: ['app.edit'] } } }],
      },
    ],
  };
}
