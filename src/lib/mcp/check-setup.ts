// Only use the instance's public discovery paths. A check must never create a
// grant, follow a redirect or send a signed-in user's cookies to an MCP client.
export async function checkMcpSetup(origin: string, request = fetch) {
    const options: RequestInit = {
        credentials: 'omit', redirect: 'error', cache: 'no-store', signal: AbortSignal.timeout(12_000),
    };
    const endpoint = origin + '/mcp/v1';
    const metadata = origin + '/.well-known/oauth-protected-resource/mcp/v1';
    const issuer = origin + '/api/auth';
    const scopes = ['recordings:read', 'offline_access'];
    const challenge = await request(endpoint, {
        ...options, method: 'POST',
        headers: { Accept: 'application/json, text/event-stream', 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {
            protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'callery-setup', version: '1' },
        } }),
    }).catch(() => null);
    const header = challenge?.headers.get('WWW-Authenticate');
    if (challenge?.status !== 401 || !header?.startsWith('Bearer ') ||
        !header.includes(`resource_metadata="${metadata}"`) ||
        !includesAll(header.match(/\bscope="([^"]+)"/)?.[1].split(' '), scopes)) {
        throw new Error('The MCP sign-in challenge is missing or points to another address. Check the public app URL and proxy headers.');
    }
    async function read(path: string) {
        const response = await request(origin + path, options).catch(() => null);
        const data = response?.ok && await response.json().catch(() => null);
        if (!data) throw new Error(`Could not read ${path}. Check that your proxy forwards this path to Callery.`);
        return data;
    }
    const resource = await read('/.well-known/oauth-protected-resource/mcp/v1');
    if (resource.resource !== endpoint || !includesAll(resource.authorization_servers, [issuer]) ||
        !includesAll(resource.scopes_supported, scopes)) {
        throw new Error('The MCP URL, OAuth issuer or recording permissions do not match this instance.');
    }
    // Clients differ in how they discover an issuer with a path.
    for (const path of ['/.well-known/oauth-authorization-server/api/auth', '/api/auth/.well-known/oauth-authorization-server']) {
        const auth = await read(path);
        if (auth.issuer !== issuer || auth.authorization_endpoint !== issuer + '/oauth2/authorize' ||
            auth.token_endpoint !== issuer + '/oauth2/token' || auth.registration_endpoint !== issuer + '/oauth2/register' ||
            !includesAll(auth.code_challenge_methods_supported, ['S256']) ||
            !includesAll(auth.response_types_supported, ['code']) ||
            !includesAll(auth.grant_types_supported, ['authorization_code', 'refresh_token']) ||
            !includesAll(auth.scopes_supported, scopes)) {
            throw new Error(`OAuth setup is incomplete at ${path}. Check the public app URL and OAuth settings.`);
        }
    }
}

function includesAll(values: unknown, expected: string[]) {
    return Array.isArray(values) && expected.every(value => values.includes(value));
}
