import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { NextRequest } from 'next/server';

const key = Symbol.for('callery.test.filesystem-route');
const shared = globalThis as typeof globalThis & { [key]: { subject: string | null; calls: unknown[][] } };
const state = `globalThis[Symbol.for('callery.test.filesystem-route')]`;
const folderModule = new URL('../../../lib/db/recordings/file-folders.ts', import.meta.url).href;
const hooks = registerHooks({ resolve(specifier, context, next) {
    let source: string | undefined;
    if (context.parentURL?.endsWith('/filesystem/route.ts')) {
        if (specifier === '@/lib/auth-utils') source = `export async function getUserFromRequest(){return ${state}.subject;}`;
        if (specifier === '@/lib/db/recordings/file-folders') source = `
            export { isFileFolderPath, readFileFolderCursor } from ${JSON.stringify(folderModule)};
            export async function listFileFolder(...args){${state}.calls.push(args); return {folders:[{id:'root',name:'Home'}],items:[],nextCursor:null,folderExists:true};}`;
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { GET } = await import('./route');
hooks.deregister();

const request = (query = '') => new NextRequest(`https://app.example.test/api/filesystem${query}`);

test('missing and empty folder parameters both return a paginated root response', async () => {
    shared[key] = { subject: 'owner', calls: [] };
    for (const query of ['', '?folder=']) {
        const response = await GET(request(query));
        assert.equal(response.status, 200);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.deepEqual(await response.json(), { folders: [{ id: 'root', name: 'Home' }], items: [], nextCursor: null, folderExists: true });
    }
    assert.deepEqual(shared[key].calls, [['owner', [], null, 50], ['owner', [], null, 50]]);
});

test('nested pages validate folder parameters and never query invalid or unauthorized requests', async () => {
    shared[key] = { subject: 'owner', calls: [] };
    assert.equal((await GET(request('?folder=contact-507f1f77bcf86cd799439011&folder=2026&limit=12'))).status, 200);
    assert.deepEqual(shared[key].calls, [['owner', ['contact-507f1f77bcf86cd799439011', '2026'], null, 12]]);
    for (const query of ['?folder=missing', '?limit=101', '?cursor=invalid']) assert.equal((await GET(request(query))).status, 400);
    shared[key].subject = null;
    assert.equal((await GET(request())).status, 401);
    assert.equal(shared[key].calls.length, 1);
});
