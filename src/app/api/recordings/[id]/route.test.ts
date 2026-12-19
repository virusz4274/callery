import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { NextRequest } from 'next/server';

const key = Symbol.for('callery.test.recording-detail-route');
const shared = globalThis as typeof globalThis & { [key]: { calls: string[]; reads: string[] } };
const state = `globalThis[Symbol.for('callery.test.recording-detail-route')]`;
const hooks = registerHooks({ resolve(specifier, context, next) {
    let source: string | undefined;
    if (decodeURIComponent(context.parentURL ?? '').endsWith('/recordings/[id]/route.ts')) {
        if (specifier === '@/lib/auth-utils') source = `export async function getUserFromRequest(request){
            const bearer = request.headers.get('authorization'); const cookie = request.headers.get('cookie');
            ${state}.calls.push(bearer || cookie || 'none');
            return bearer === 'Bearer fixture' || cookie === 'session=fixture' ? 'owner' : null;
        }`;
        if (specifier === '@/lib/team-policy') source = `export async function getRecordingForActor(id,subject){${state}.reads.push(subject);return {authSubject:subject,r2Key:'fixture'};} export async function playbackUrlLifetime(){return 300;}`;
        if (specifier === '@/lib/db/converters') source = `export function toRecordingResponse(recording,playbackUrl){return {...recording,playbackUrl};}`;
        if (specifier === '@/lib/r2') source = `export async function getSignedR2Url(){return 'https://storage.example.test/audio';}`;
        if (specifier === '@/lib/company-archive-audit') source = `export async function recordCompanyArchiveAccessForSubject(){}`;
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { GET } = await import('./route');
hooks.deregister();

const id = '507f1f77bcf86cd799439011';

test('recording detail authenticates bearer and cookie requests through the same identity check', async () => {
    shared[key] = { calls: [], reads: [] };
    for (const headers of [new Headers({ authorization: 'Bearer fixture' }), new Headers({ cookie: 'session=fixture' })]) {
        const response = await GET(new NextRequest(`https://app.example.test/api/recordings/${id}`, { headers }), { params: Promise.resolve({ id }) });
        assert.equal(response.status, 200);
        assert.equal((await response.json()).recording.playbackUrl, 'https://storage.example.test/audio');
    }
    const response = await GET(new NextRequest(`https://app.example.test/api/recordings/${id}`), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 401);
    assert.deepEqual(shared[key].calls, ['Bearer fixture', 'session=fixture', 'none']);
    assert.deepEqual(shared[key].reads, ['owner', 'owner']);
});
