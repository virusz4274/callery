import { getConfiguredPublicAppOrigin } from '@/lib/public-url';

export type IntegrationResource = 'api' | 'mcp';
export const MCP_INITIAL_SCOPES = ['recordings:read', 'offline_access'] as const;

export function integrationResource(resource: IntegrationResource) { return `${getConfiguredPublicAppOrigin()}${resource === 'mcp' ? '/mcp/v1' : '/api/v1'}`; }
export function integrationOAuthChallenge(resource: IntegrationResource, scopes?: readonly string[]) {
    const scope = scopes?.length ? `, scope="${scopes.join(' ')}"` : '';
    return `Bearer resource_metadata="${getConfiguredPublicAppOrigin()}/.well-known/oauth-protected-resource${resource === 'mcp' ? '/mcp/v1' : '/api/v1'}"${scope}`;
}
