import test from 'node:test';
import assert from 'node:assert/strict';
import { NextRequest } from 'next/server';
import { proxy } from './proxy';

test('workspace entry redirects before rendering and preserves the complete query string', () => {
    for (const query of ['', '?id=a%2Fb&tag=one&tag=two&empty=&search=a%20b']) {
        const response = proxy(new NextRequest(`https://app.example.com/${query}`));
        assert.equal(response.status, 307);
        assert.equal(response.headers.get('location'), `https://app.example.com/recordings${query}`);
    }
});

test('workspace redirect uses the configured public HTTPS origin behind a local listener', () => {
    const previous = process.env.NEXT_PUBLIC_APP_URL;
    try {
        process.env.NEXT_PUBLIC_APP_URL = 'https://public-tunnel.example';
        const response = proxy(new NextRequest('http://127.0.0.1:9000/?tag=one&tag=two'));
        assert.equal(response.headers.get('location'), 'https://public-tunnel.example/recordings?tag=one&tag=two');
    } finally {
        if (previous === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = previous;
    }
});

test('only the app root redirects', () => {
    for (const path of ['/login?redirect=%2Frecordings', '/settings?tab=integrations', '/privacy-policy', '/terms-of-service',
        '/changelog', '/developers', '/api/v1/openapi.json', '/api/public/pricing', '/api/uploads/content']) {
        const response = proxy(new NextRequest(`https://app.example.com${path}`));
        assert.equal(response.headers.get('location'), null);
        assert.equal(response.headers.get('x-middleware-next'), '1');
    }
});
