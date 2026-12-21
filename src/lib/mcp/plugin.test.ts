import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import { NextRequest } from 'next/server';
import { GET as rootMetadata } from '@/app/.well-known/oauth-authorization-server/route';
import { GET as metadata } from '@/app/.well-known/oauth-authorization-server/api/auth/route';
import { GET as auth } from '@/app/api/auth/[...all]/route';
import { GET as protectedResource } from '@/app/.well-known/oauth-protected-resource/[...resource]/route';
import { POST as initialize } from '@/app/mcp/v1/route';
import { integrationResource, MCP_INITIAL_SCOPES } from '@/lib/integrations/oauth-resource';
import { checkMcpSetup } from './check-setup';
import { MCP_TOOLS } from './server';
import template from '../../../integrations/chatgpt/mcp.template.json' with { type: 'json' };
import plugin from '../../../integrations/chatgpt/plugin.template.json' with { type: 'json' };

test('the ChatGPT DCR template matches Callery OAuth discovery', async t => {
    // Let Better Auth initialize its indexes and resources without a live MongoDB.
    const db = { collection: () => ({
        createIndex: async () => 'fixture',
        aggregate: () => ({ toArray: async () => [{ _id: new ObjectId() }] }),
    }) };
    t.mock.method(MongoClient.prototype, 'connect', async function (this: MongoClient) { return this; });
    t.mock.method(MongoClient.prototype, 'db', () => db);

    const resource = integrationResource('mcp');
    const replaceOrigin = (value: string) => value.replace('https://your-callery.example', new URL(resource).origin);
    const server = template.mcpServers.callery;
    const config = server.extensions['com.openai'].auth;
    assert.equal(server.type, 'streamable-http');
    assert.equal(replaceOrigin(server.url), resource);
    assert.equal(config.type, 'oauth');
    assert.equal(config.resource, server.url);
    assert.deepEqual(config.client, { mode: 'dcr' });
    assert.deepEqual(config.baseScopes, MCP_INITIAL_SCOPES);

    const discovery = '/.well-known/oauth-authorization-server';
    const root = await rootMetadata(new NextRequest(new URL(discovery, resource)));
    const issuer = await metadata(new NextRequest(new URL(`${discovery}/api/auth`, resource)));
    const provider = await auth(new NextRequest(new URL(`/api/auth${discovery}`, resource)));
    for (const response of [root, issuer]) assert.equal(response.headers.get('Access-Control-Allow-Origin'), '*');
    for (const response of [root, issuer, provider]) {
        assert.equal(response.status, 200);
        const advertised = await response.json();
        assert.equal(advertised.issuer, new URL('/api/auth', resource).href);
        assert.equal(replaceOrigin(config.authorizationUrl), advertised.authorization_endpoint);
        assert.equal(replaceOrigin(config.tokenUrl), advertised.token_endpoint);
        assert.equal(replaceOrigin(config.registrationUrl), advertised.registration_endpoint);
        assert.ok(advertised.code_challenge_methods_supported.includes('S256'));
        for (const scope of config.baseScopes) assert.ok(advertised.scopes_supported.includes(scope));
    }

    // Exercise the Settings check against the handlers a custom MCP client sees.
    const origin = new URL(resource).origin;
    const call: typeof fetch = async (url, options) => {
        assert.equal(options?.credentials, 'omit');
        assert.equal(options?.redirect, 'error');
        const request = new NextRequest(new Request(url, options));
        assert.equal(request.headers.get('Authorization'), null);
        assert.equal(request.nextUrl.origin, origin);
        switch (request.nextUrl.pathname) {
            case '/mcp/v1': return initialize(request);
            case '/.well-known/oauth-protected-resource/mcp/v1':
                return protectedResource(request, { params: Promise.resolve({ resource: ['mcp', 'v1'] }) });
            case '/.well-known/oauth-authorization-server/api/auth': return metadata(request);
            case '/api/auth/.well-known/oauth-authorization-server': return auth(request);
            default: throw new Error('Unexpected setup request');
        }
    };
    await checkMcpSetup(origin, call);
    await assert.rejects(checkMcpSetup(origin, async () => new Response(null, { status: 401 })), /sign-in challenge/);
    await assert.rejects(checkMcpSetup(origin, (url, options) => {
        if (String(url).endsWith('/api/auth/.well-known/oauth-authorization-server')) {
            return Promise.resolve(Response.json({ issuer: origin }));
        }
        return call(url, options);
    }), /OAuth setup is incomplete/);
});

test('managed listing review cases use the same personal read tools that Callery serves', () => {
    const { positive, negative } = plugin.extensions['com.openai'].review.test_cases;
    assert.equal(positive.length, 5);
    assert.equal(negative.length, 3);
    for (const entry of positive) {
        for (const name of entry.tools_triggered.split(', ')) {
            const tool = MCP_TOOLS.find(item => item.name === name);
            assert.equal(tool?.scope, 'recordings:read', name);
            assert.equal(tool?.readOnly, true, name);
        }
    }
});
