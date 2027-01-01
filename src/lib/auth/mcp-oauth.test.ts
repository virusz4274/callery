import assert from 'node:assert/strict';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import test, { after } from 'node:test';
import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { oauthPageQuery, readOAuthConsentRequest } from '@/lib/oauth-consent';

type Row = Record<string, unknown>;

// Keep the Better Auth provider and Mongo adapter real. Supply the adapter's small
// subset of Mongo operations on top of the existing in-memory collection fixture.
function fixtureDatabase() {
    const memory = new MemoryBillingDatabase();
    return { collection(name: string) {
        const rows = memory.collection(name);
        return {
            createIndex: async () => {}, createIndexes: async () => {},
            find: rows.find.bind(rows), findOne: rows.findOne.bind(rows), updateOne: rows.updateOne.bind(rows),
            aggregate(stages: { $match?: Row; $limit?: number; $sort?: Row }[]) {
                const cursor = rows.find(stages[0].$match);
                for (const stage of stages.slice(1)) {
                    if (stage.$sort) cursor.sort(stage.$sort);
                    else if (stage.$limit) cursor.limit(stage.$limit);
                    else throw new Error('Unsupported OAuth fixture query');
                }
                return cursor;
            },
            insertOne(row: Row) {
                // Mongo equality to null also matches missing fields.
                if (name === 'oauthConsent') row.referenceId ??= null;
                if (name === 'oauthRefreshToken') row.revoked ??= null;
                return rows.insertOne({ _id: new ObjectId(), ...row });
            },
            async findOneAndUpdate(filter: Row, update: Row, options: { returnDocument?: string; includeResultMetadata?: boolean }) {
                const value = await rows.findOneAndUpdate(filter, update, options);
                return options.includeResultMetadata ? { value } : value;
            },
            async updateMany(filter: Row, update: Row) {
                const matches = await rows.find(filter).toArray();
                for (const { _id } of matches) await rows.updateOne({ _id }, update);
                return { modifiedCount: matches.length };
            },
            async findOneAndDelete(filter: Row) {
                const value = await rows.findOne(filter);
                if (value) rows.values = rows.values.filter(row => String(row._id) !== String(value._id));
                return { value };
            },
            async deleteOne(filter: Row) {
                const { value } = await this.findOneAndDelete(filter);
                return { deletedCount: value ? 1 : 0 };
            },
            async deleteMany(filter: Row) {
                const ids = new Set((await rows.find(filter).toArray()).map(row => String(row._id)));
                rows.values = rows.values.filter(row => !ids.has(String(row._id)));
                return { deletedCount: ids.size };
            },
        };
    } };
}

const db = fixtureDatabase();
const redirect = 'https://assistant.example.com/callback';
const clientUrl = 'https://assistant.example.com/oauth/client.json';
const keysUrl = 'https://assistant.example.com/oauth/jwks.json';
const { privateKey, publicKey } = await generateKeyPair('ES256');
const jwk = { ...await exportJWK(publicKey), kid: 'fixture', alg: 'ES256' };
const client = { client_name: 'Synthetic assistant', redirect_uris: [redirect],
    grant_types: ['authorization_code', 'refresh_token'], response_types: ['code'] };
const fixture = { db, async metadata(url: string) {
    if (url === keysUrl) return Response.json({ keys: [jwk] });
    assert.equal(url, clientUrl);
    return Response.json({ ...client, client_id: clientUrl, jwks_uri: keysUrl,
        token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'], token_endpoint_auth_method: 'private_key_jwt' });
} };
const key = Symbol.for('callery.test.mcp-oauth');
const world = globalThis as typeof globalThis & { [key]?: typeof fixture };
world[key] = fixture;
const hook = registerHooks({ resolve(specifier, context, next) {
    const ref = "globalThis[Symbol.for('callery.test.mcp-oauth')]";
    let source;
    if (specifier === '@/lib/mongodb') source = `export * from '${new URL('../mongodb.ts', import.meta.url).href}';
        export async function getMongoDb() { return ${ref}.db; }`;
    if (specifier === '@better-auth/cimd/node') source = `export const fetchClientMetadataResource = ${ref}.metadata;`;
    if (specifier === '@/lib/rate-limit') source = `export * from '${new URL('../rate-limit.ts', import.meta.url).href}';
        export async function consumeRateLimit() { return { allowed: true }; }`;
    return source ? { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true } : next(specifier, context);
} });
after(() => { hook.deregister(); delete world[key]; });
const auth = await import('@/app/api/auth/[...all]/route');
const { POST } = await import('@/app/mcp/v1/route');
const { GET: discovery } = await import('@/app/.well-known/oauth-authorization-server/api/auth/route');
const { getAuth } = await import('./server');
const { listOAuthConnections, revokeOAuthConnection } = await import('@/lib/integrations/oauth');

for (const mode of ['DCR', 'CIMD']) test(`MCP OAuth via ${mode} reads transcripts, refreshes, requests extra consent and disconnects`, async () => {
    const origin = new URL(process.env.NEXT_PUBLIC_APP_URL!).origin;
    const resource = origin + '/mcp/v1';
    const discoveryResponse = await discovery(new Request(origin + '/.well-known/oauth-authorization-server/api/auth'));
    assert.equal(discoveryResponse.headers.get('access-control-allow-origin'), '*');
    const metadata = await discoveryResponse.json();
    assert.equal(metadata.issuer, origin + '/api/auth');
    assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
    assert.equal(metadata.client_id_metadata_document_supported, true);

    // Begin with a signed-in synthetic user. Never forward this session to MCP.
    const userId = new ObjectId(), recordingId = new ObjectId(), now = new Date();
    const session = randomBytes(32).toString('base64url');
    await db.collection('user').insertOne({ _id: userId, name: 'Test', email: 'fixture@example.test', emailVerified: true, createdAt: now, updatedAt: now });
    await db.collection('session').insertOne({ userId, token: session, expiresAt: new Date(Date.now() + 3600000), createdAt: now, updatedAt: now });
    await db.collection('users').insertOne({ ...userFixture({ authSubject: userId.toString() }) });
    await db.collection('recordings').insertOne({ _id: recordingId, authSubject: userId.toString(), transcriptionStatus: 'completed',
        fullTranscript: [{ text: 'Synthetic transcript', speakerId: '1', words: [] }] });
    const sessionHeaders = { authorization: 'Bearer ' + session };
    let clientId = clientUrl;
    if (mode === 'DCR') {
        const registration = await auth.POST(new NextRequest(metadata.registration_endpoint, { method: 'POST',
            headers: { 'content-type': 'application/json' }, body: JSON.stringify({ ...client, token_endpoint_auth_method: 'none' }) }));
        assert.equal(registration.status, 201);
        clientId = (await registration.json()).client_id;
    }
    async function authorize(extraScope?: string) {
        const verifier = randomBytes(32).toString('base64url');
        const query = new URLSearchParams({ client_id: clientId, redirect_uri: redirect, response_type: 'code', resource,
            state: 'test-state', code_challenge_method: 'S256',
            code_challenge: createHash('sha256').update(verifier).digest('base64url') });
        // Exercise both Callery's default grant and the expanded identity scopes an OIDC client can request.
        if (extraScope) query.set('scope', extraScope);
        else if (mode === 'CIMD') query.set('scope', 'openid profile email recordings:read offline_access');
        const authorization = await auth.GET(new NextRequest(metadata.authorization_endpoint + '?' + query,
            mode === 'DCR' && !extraScope ? {} : { headers: sessionHeaders }));
        assert.equal(authorization.status, 302);
        const prompt = new URL(authorization.headers.get('location')!, origin);
        assert.equal(prompt.pathname, mode === 'DCR' && !extraScope ? '/oauth/login' : '/oauth/consent');
        // Next preserves repeated query parameters, including the provider's signed field list.
        const pageQuery = oauthPageQuery(Object.fromEntries(
            [...new Set(prompt.searchParams.keys())].map(name => [name, prompt.searchParams.getAll(name)])));
        const request = await readOAuthConsentRequest(pageQuery, process.env.BETTER_AUTH_SECRET!);
        assert.deepEqual(request?.resources, [resource]);
        assert.ok(request && request.scopes.includes('recordings:read'));
        assert.equal(request.scopes.includes('recordings:transcribe'), !!extraScope);
        const app = await (await getAuth()).api.getOAuthClientPublic({ headers: new Headers(sessionHeaders), query: { client_id: request.clientId } });
        assert.equal(app.client_name, client.client_name);
        const consent = await auth.POST(new NextRequest(metadata.issuer + '/oauth2/consent', { method: 'POST',
            headers: { ...sessionHeaders, origin, 'content-type': 'application/json' }, body: JSON.stringify({ accept: true, oauth_query: request.query }) }));
        assert.equal(consent.status, 200);
        const callback = new URL((await consent.json()).url, origin);
        assert.equal(callback.origin + callback.pathname, redirect);
        assert.equal(callback.searchParams.get('state'), 'test-state');
        assert.equal(callback.searchParams.get('iss'), metadata.issuer);
        return exchange({ grant_type: 'authorization_code', redirect_uri: redirect, code_verifier: verifier,
            code: callback.searchParams.get('code')! });
    }

    async function exchange(grant: Record<string, string>) {
        const body = new URLSearchParams({ ...grant, client_id: clientId, resource });
        if (mode === 'CIMD') {
            body.set('client_assertion_type', 'urn:ietf:params:oauth:client-assertion-type:jwt-bearer');
            body.set('client_assertion', await new SignJWT({}).setProtectedHeader({ alg: 'ES256', kid: jwk.kid })
                .setIssuer(clientId).setSubject(clientId).setAudience(metadata.issuer).setJti(randomUUID())
                .setIssuedAt().setExpirationTime('5m').sign(privateKey));
        }
        const response = await auth.POST(new NextRequest(metadata.token_endpoint, { method: 'POST', body }));
        assert.equal(response.status, 200);
        return response.json();
    }
    async function call(token: string, name: string, expectedStatus = 200) {
        const response = await POST(new Request(resource, { method: 'POST', headers: { authorization: 'Bearer ' + token,
            'content-type': 'application/json', accept: 'application/json, text/event-stream', 'MCP-Protocol-Version': '2025-11-25' },
            body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: { recordingId } } }) }));
        assert.equal(response.status, expectedStatus);
        if (!response.ok) return;
        const body = await response.text();
        const frame = body.split('\n').find(line => line.startsWith('data: '))?.slice(6) ?? body;
        return JSON.parse(frame).result;
    }
    async function read(token: string) {
        const transcript = (await call(token, 'get_transcript')).structuredContent;
        assert.equal(transcript.recordingId, recordingId.toString());
        assert.equal(transcript.segments[0].text, 'Synthetic transcript');
    }
    const issued = await authorize();
    assert.ok(issued.refresh_token);
    await read(issued.access_token);
    const rotated = await exchange({ grant_type: 'refresh_token', refresh_token: issued.refresh_token });
    assert.ok(rotated.refresh_token && rotated.refresh_token !== issued.refresh_token);
    await read(rotated.access_token);

    // Follow the scope challenge exactly, as a client that replaces the grant would.
    const denied = await call(rotated.access_token, 'request_transcription');
    assert.equal(denied.isError, true);
    const challenge = denied._meta['mcp/www_authenticate'][0];
    assert.match(challenge, /error="insufficient_scope"/);
    const requested = challenge.match(/scope="([^"]+)"/)?.[1];
    assert.deepEqual(requested?.split(' ').sort(), ['offline_access', 'recordings:read', 'recordings:transcribe']);
    const approved = await authorize(requested);
    assert.ok(approved.refresh_token);
    assert.ok(approved.scope.split(' ').includes('recordings:transcribe'));
    await read(approved.access_token);

    const connections = await listOAuthConnections(userId.toString());
    assert.equal(connections.length, 1);
    assert.equal(connections[0].name, client.client_name);
    await revokeOAuthConnection(userId.toString(), connections[0].id);
    await call(approved.access_token, 'get_transcript', 401);
});

for (const managed of [false, true]) test(`native API OAuth with PKCE, rotation and revocation (${managed ? 'managed' : 'self-hosted'})`, async t => {
    const previous = { EMAIL_PROVIDER: process.env.EMAIL_PROVIDER, NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING };
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    process.env.NEXT_PUBLIC_ENABLE_BILLING = String(managed);
    process.env.EMAIL_PROVIDER = 'smtp';
    const { createAuth } = await import('./server');
    const { authenticateOAuth } = await import('@/lib/integrations/oauth');
    const { accountUsage } = await import('@/lib/integrations/account-usage');
    const { oauthProviderAuthServerMetadata } = await import('@better-auth/oauth-provider');
    const database = db as unknown as import('mongodb').Db;
    const provider = createAuth(database);
    const origin = new URL(process.env.NEXT_PUBLIC_APP_URL!).origin;
    const discoveryRequest = new Request(origin + '/.well-known/oauth-authorization-server/api/auth');
    const metadata = await (await oauthProviderAuthServerMetadata(provider)(discoveryRequest)).json();
    assert.ok(metadata.code_challenge_methods_supported.includes('S256'));
    assert.equal(metadata.scopes_supported.includes('account:usage'), managed);
    const optional = ['recordings:edit', 'recordings:delete', 'recordings:share', 'contacts:read', 'contacts:sync',
        'account:settings', 'notifications:manage', 'archive:export', ...(managed ? ['account:usage'] : [])];
    for (const permission of optional) assert.ok(metadata.scopes_supported.includes(permission), permission);
    const scope = ['recordings:read', 'recordings:upload', 'recordings:download', 'recordings:transcribe', 'offline_access', ...optional].join(' ');
    const callback = `com.getcallery.mobile${managed ? '' : '.debug'}://oauth/callback`;
    const resource = origin + '/api/v1';
    const registered = await provider.handler(new Request(metadata.registration_endpoint, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ ...client, client_name: 'Synthetic mobile client', application_type: 'native',
            token_endpoint_auth_method: 'none', redirect_uris: [callback], scope }),
    }));
    assert.equal(registered.status, 201);
    const clientId = (await registered.json()).client_id;
    const userId = new ObjectId(), now = new Date();
    const session = randomBytes(32).toString('base64url');
    await db.collection('user').insertOne({ _id: userId, name: 'Test', email: 'mobile@test.invalid', emailVerified: true, createdAt: now, updatedAt: now });
    await db.collection('session').insertOne({ userId, token: session, expiresAt: new Date(+now + 3600000), createdAt: now, updatedAt: now });
    await db.collection('users').insertOne({ ...userFixture({ authSubject: userId.toString() }) });
    const verifier = randomBytes(32).toString('base64url');
    const query = new URLSearchParams({ client_id: clientId, redirect_uri: callback, response_type: 'code', resource,
        state: 'test-state', scope, code_challenge_method: 'S256', prompt: 'consent',
        code_challenge: createHash('sha256').update(verifier).digest('base64url') });
    const headers = { authorization: 'Bearer ' + session };
    const authorization = await provider.handler(new Request(metadata.authorization_endpoint + '?' + query, { headers }));
    const prompt = new URL(authorization.headers.get('location')!, origin);
    assert.equal(prompt.pathname, '/oauth/consent');
    const consent = await provider.handler(new Request(metadata.issuer + '/oauth2/consent', {
        method: 'POST', headers: { ...headers, origin, 'content-type': 'application/json' },
        body: JSON.stringify({ accept: true, oauth_query: prompt.search.slice(1) }),
    }));
    assert.equal(consent.status, 200);
    const result = new URL((await consent.json()).url);
    assert.equal(result.href.split('?')[0], callback);
    assert.equal(result.searchParams.get('iss'), metadata.issuer);
    const body = new URLSearchParams({ grant_type: 'authorization_code', client_id: clientId, resource,
        redirect_uri: callback, code_verifier: verifier, code: result.searchParams.get('code')! });
    const issued = await provider.handler(new Request(metadata.token_endpoint, { method: 'POST', body }));
    assert.equal(issued.status, 200);
    const tokens = await issued.json();
    assert.ok(tokens.refresh_token);
    assert.ok(tokens.expires_in > 0);
    const actor = await authenticateOAuth(tokens.access_token, database, 'api');
    for (const permission of optional) assert.ok(actor.principal.scopes.some(value => value === permission), permission);
    assert.equal(accountUsage(actor)?.name, managed ? 'Free Trial' : undefined);
    await assert.rejects(authenticateOAuth(tokens.access_token, database, 'mcp'), /expired, revoked, or invalid/);
    const refresh = (token: string) => provider.handler(new Request(metadata.token_endpoint, {
        method: 'POST', body: new URLSearchParams({ grant_type: 'refresh_token', client_id: clientId, resource, refresh_token: token }),
    }));
    if (!managed) {
        const collection = db.collection.bind(db);
        const missingProfileStore = t.mock.method(db, 'collection', (name: string) => {
            const rows = collection(name);
            return name === 'users' ? { ...rows, async findOne() { throw new Error('Synthetic profile store failure'); } } : rows;
        });
        try {
            const unavailable = await refresh(tokens.refresh_token);
            assert.equal(unavailable.status, 503);
            assert.equal((await unavailable.json()).error, 'temporarily_unavailable');
        } finally {
            missingProfileStore.mock.restore();
        }
    }
    const rotated = await refresh(tokens.refresh_token);
    assert.equal(rotated.status, 200);
    const next = await rotated.json();
    assert.ok(next.refresh_token && next.refresh_token !== tokens.refresh_token && next.expires_in > 0);
    const renewed = await authenticateOAuth(next.access_token, database, 'api');
    assert.deepEqual(renewed.principal.scopes, actor.principal.scopes);
    assert.equal(renewed.user.authSubject, actor.user.authSubject);
    const revoked = await provider.handler(new Request(metadata.issuer + '/oauth2/revoke', {
        method: 'POST', body: new URLSearchParams({ client_id: clientId, token: next.refresh_token, token_type_hint: 'refresh_token' }),
    }));
    assert.ok(revoked.ok);
    assert.equal((await refresh(next.refresh_token)).status, 400);
});
