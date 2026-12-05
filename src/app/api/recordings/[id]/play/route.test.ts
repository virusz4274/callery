import assert from 'node:assert/strict';
import test from 'node:test';
import { registerHooks } from 'node:module';
import { NextRequest } from 'next/server';

type State = { subject: string | null; found: boolean; lifetime: number; failStorage: boolean; signed: number; crossEmployee: boolean; audit: unknown[][] };
const key = Symbol.for('callery.test.playback-descriptor');
const shared = globalThis as typeof globalThis & { [key]: State };
const s = `globalThis[Symbol.for('callery.test.playback-descriptor')]`;
const hooks = registerHooks({ resolve(specifier, context, next) {
    let source: string | undefined;
    if (context.parentURL?.endsWith('/play/route.ts')) {
        if (specifier === '@/lib/auth-utils') source = `export async function getUserFromRequest(){return ${s}.subject;}`;
        if (specifier === '@/lib/team-policy') source = `export async function getRecordingPlaybackForActor(){return ${s}.found?{r2Key:'synthetic/audio.wav',lifetime:${s}.lifetime,authSubject:'owner',companyAdmin:${s}.crossEmployee?{authSubject:'admin'}:null}:null;}`;
        if (specifier === '@/lib/company-archive-audit') source = `export async function recordCompanyArchiveAccess(...args){${s}.audit.push(args);}`;
        if (specifier === '@/lib/r2') source = `export async function getSignedR2Url(key,lifetime){${s}.signed++;if(${s}.failStorage || key!=='synthetic/audio.wav' || lifetime!==${s}.lifetime)throw new Error('Synthetic storage failure');return 'https://storage.example.test/synthetic-audio';}`;
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { GET } = await import('./route');
hooks.deregister();
const id = '507f1f77bcf86cd799439011';
const request = () => new NextRequest(`https://app.example.test/api/recordings/${id}/play`);
function setup(): State { return shared[key] = { subject: 'owner', found: true, lifetime: 300, failStorage: false, signed: 0, crossEmployee: false, audit: [] }; }

test('playback descriptors expire at the current policy boundary and are never cacheable', async () => {
    for (const lifetime of [300, 3600]) {
        const state = setup(); state.lifetime = lifetime;
        const before = Date.now();
        const response = await GET(request(), { params: Promise.resolve({ id }) });
        const descriptor = await response.json();
        assert.equal(response.status, 200); assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal(descriptor.playbackUrl, 'https://storage.example.test/synthetic-audio');
        assert.ok(descriptor.expiresAt >= before + lifetime * 1000);
        assert.ok(descriptor.expiresAt <= Date.now() + lifetime * 1000);
        assert.equal(state.signed, 1);
        assert.deepEqual(state.audit, []);
    }
});

test('denied, missing and failed playback descriptors contain no signed URL and cannot be cached', async t => {
    t.mock.method(console, 'error', () => {});
    for (const status of [401, 400, 404, 500]) {
        const state = setup();
        if (status === 401) state.subject = null;
        if (status === 404) state.found = false;
        if (status === 500) state.failStorage = true;
        const response = await GET(request(), { params: Promise.resolve({ id: status === 400 ? 'invalid' : id }) });
        assert.equal(response.status, status);
        assert.equal(response.headers.get('cache-control'), 'private, no-store');
        assert.equal((await response.json()).playbackUrl, undefined);
        assert.equal(state.signed, status === 500 ? 1 : 0);
        assert.deepEqual(state.audit, []);
    }
});

test('issuing another employee’s signed link records identifiers without storing the signed URL', async () => {
    const state = setup();
    state.subject = 'admin'; state.crossEmployee = true;
    const response = await GET(request(), { params: Promise.resolve({ id }) });
    assert.equal(response.status, 200);
    assert.deepEqual(state.audit, [[{ authSubject: 'admin' }, 'owner', 'COMPANY_RECORDING_AUDIO_LINK', id, { channel: 'recording-api' }]]);
});
