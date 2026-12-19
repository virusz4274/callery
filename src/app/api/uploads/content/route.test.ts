import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { betterAuth } from 'better-auth';
import { memoryAdapter } from 'better-auth/adapters/memory';
import { bearer } from 'better-auth/plugins/bearer';
import { SignJWT } from 'jose';
import type { Db } from 'mongodb';
import { NextRequest } from 'next/server';
import type { SessionUser } from '@/lib/auth/types';
import type { User } from '@/lib/db/types';
import { createMobileSyncSessionToken } from '@/lib/mobile-sync-session-token';
import { createUploadSessionToken, type UploadSessionPayload } from '@/lib/upload-session-token';
import { featureSigningKey } from '@/lib/signing-key';
import { userFixture } from '@/test/billing-fixtures';
import type { UploadSession } from '@/lib/integrations/uploads';
import { ingestionStorage } from '@/lib/integrations/storage';

const origin = 'https://app.example.com';
const key = Symbol.for('callery.test.upload-content');
const shared = globalThis as typeof globalThis & { [key]: {
    getSessionUser(headers: Headers): Promise<SessionUser | null>;
    user: User;
    db: Db;
    dbReads: number;
} };
const state = `globalThis[Symbol.for('callery.test.upload-content')]`;
const hooks = registerHooks({ resolve(specifier, context, next) {
    let source: string | undefined;
    if (context.parentURL?.endsWith('/lib/auth-utils.ts')) {
        if (specifier === './auth/server') source = `export async function getSessionUser(headers){return ${state}.getSessionUser(headers);}`;
        if (specifier === './db/users') source = `export async function findUserByAuthSubject(subject){return ${state}.user.authSubject===subject?${state}.user:null;}`;
    }
    if (context.parentURL?.endsWith('/uploads/content/route.ts')) {
        if (specifier === '@/lib/integrations/database') source = `export const IntegrationCollections={uploads:'integration_uploads'};export async function integrationDb(){${state}.dbReads++;return ${state}.db;}`;
        if (specifier === '@/lib/rate-limit') source = `export async function consumeRateLimit(){return {allowed:true};}`;
    }
    return source ? { url: `data:text/javascript,${encodeURIComponent(source)}`, shortCircuit: true } : next(specifier, context);
} });
const { PUT } = await import('./route');
hooks.deregister();

test('bounded upload enforces Origin, verified native bearer, reservation and revocation before streaming', async t => {
    const previous = { billing: process.env.NEXT_PUBLIC_ENABLE_BILLING, origin: process.env.NEXT_PUBLIC_APP_URL };
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    process.env.NEXT_PUBLIC_APP_URL = origin;
    t.after(() => {
        if (previous.billing === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous.billing;
        if (previous.origin === undefined) delete process.env.NEXT_PUBLIC_APP_URL;
        else process.env.NEXT_PUBLIC_APP_URL = previous.origin;
    });

    // Exercise the installed Better Auth bearer plugin with a genuine session in memory.
    const auth = betterAuth({ baseURL: origin, secret: 'fixture-secret-for-upload-test-at-least-32-characters',
        database: memoryAdapter({ user: [], session: [], account: [], verification: [] }),
        emailAndPassword: { enabled: true }, plugins: [bearer()] });
    const signup = await auth.handler(new Request(`${origin}/api/auth/sign-up/email`, { method: 'POST',
        headers: { origin, 'content-type': 'application/json' }, body: JSON.stringify({
            name: 'Upload Fixture', email: 'upload@example.test', password: 'fixture-password',
        }) }));
    assert.equal(signup.status, 200, await signup.clone().text());
    const { user, token: betterAuthToken } = await signup.json();
    const cookie = signup.headers.getSetCookie().find(value => value.includes('session_token='))?.split(';')[0];
    assert.ok(cookie);
    assert.ok(betterAuthToken);
    const owner: string = user.id;

    const data: UploadSessionPayload = { uploadId: 'fixture-upload', authSubject: owner,
        r2Key: 'owner/.uploads/fixture', fileName: 'fixture.wav', fileSize: 4, mimeType: 'audio/wav',
        contactId: null, contactName: null, phoneNumber: '', recordedAtIso: '2026-01-01T00:00:00.000Z', standardizedDisplayName: 'fixture' };
    const uploadToken = await createUploadSessionToken(data);
    const syncToken = await createMobileSyncSessionToken(owner);
    const session = { _id: data.uploadId, owner, integrationId: 'mobile', mode: 'mobile', state: 'uploading',
        input: { fileSize: 4 }, prepared: { mimeType: data.mimeType }, stagingKey: data.r2Key,
        expiresAt: new Date(Date.now() + 60_000), createdAt: new Date(), leaseUntil: new Date(0) } as UploadSession;
    const uploads = {
        findOne: async (filter: Record<string, unknown>) => Object.entries(filter).every(([name, value]) => session[name as keyof UploadSession] === value) ? session : null,
        findOneAndUpdate: async () => session.leaseUntil <= new Date() ? session : null,
        updateOne: async () => ({ matchedCount: 1 }),
    };
    const db = { collection: (name: string) => name === 'users' ? { findOne: async () => shared[key].user } : uploads } as unknown as Db;
    shared[key] = { user: userFixture({ authSubject: owner }), db, dbReads: 0, async getSessionUser(headers) {
        const session = await auth.api.getSession({ headers });
        return session ? { subject: session.user.id, email: session.user.email, sessionCreatedAt: session.session.createdAt } : null;
    } };
    let streamed = 0;
    t.mock.method(ingestionStorage, 'create', async () => 'fixture-multipart');
    t.mock.method(ingestionStorage, 'putPart', async (_key: string, _id: string, _part: number, buffer: Buffer) => {
        assert.equal(buffer.length, data.fileSize); return {};
    });
    t.mock.method(ingestionStorage, 'complete', async () => { streamed++; });
    t.mock.method(ingestionStorage, 'abort', async () => {});
    const put = (headers: HeadersInit, token = uploadToken) => PUT(new NextRequest(`${origin}/api/uploads/content`, {
        method: 'PUT', headers: { 'X-Upload-Token': token, ...Object.fromEntries(new Headers(headers)) }, body: Buffer.alloc(4),
    }));

    for (const invalidOrigin of ['null', 'https://foreign.example', `${origin}/path`, '']) {
        assert.equal((await put({ origin: invalidOrigin, authorization: `Bearer ${syncToken}` })).status, 403);
    }
    assert.equal((await put({ cookie })).status, 401);
    assert.equal((await put({ cookie, authorization: 'Bearer fake.invalid' })).status, 401);
    assert.equal((await put({ authorization: `Bearer ${uploadToken}` })).status, 401);
    assert.equal((await put({ authorization: `Bearer ${syncToken}` }, syncToken)).status, 401);
    assert.equal((await put({ authorization: `Bearer ${syncToken}` }, await createUploadSessionToken({ ...data, authSubject: 'another-owner' }))).status, 401);
    assert.equal(shared[key].dbReads, 0);
    assert.equal(streamed, 0);

    const authenticatedHeaders: HeadersInit[] = [{ origin, cookie }, { authorization: `Bearer ${syncToken}` }, { authorization: `Bearer ${betterAuthToken}` }];
    for (const headers of authenticatedHeaders) {
        assert.equal((await put(headers)).status, 200);
    }
    assert.equal(streamed, 3);
    assert.equal((await put({ authorization: `Bearer ${syncToken}` }, await createUploadSessionToken({ ...data, r2Key: 'wrong-key' }))).status, 404);
    assert.equal((await put({ authorization: `Bearer ${syncToken}` }, await createUploadSessionToken({ ...data, fileSize: 5 }))).status, 404);
    session.integrationId = 'another-integration';
    assert.equal((await put({ authorization: `Bearer ${syncToken}` })).status, 404);
    session.integrationId = 'mobile';
    session.leaseUntil = new Date(Date.now() + 60_000);
    assert.equal((await put({ authorization: `Bearer ${syncToken}` })).status, 409);
    session.leaseUntil = new Date(0);
    assert.equal(streamed, 3);

    const now = Math.floor(Date.now() / 1000);
    const oldSync = await new SignJWT({ authSubject: owner, iat: now - 60, exp: now + 60 })
        .setProtectedHeader({ alg: 'HS256' }).setAudience('callery:sync').sign(featureSigningKey('MOBILE_SYNC_SESSION_SECRET', 'sync'));
    const oldUpload = await new SignJWT({ ...data, iat: now - 60, exp: now + 60 })
        .setProtectedHeader({ alg: 'HS256' }).setAudience('callery:upload').sign(featureSigningKey('UPLOAD_SESSION_SECRET', 'upload'));
    shared[key].user.accessRevokedAt = new Date((now - 30) * 1000);
    assert.equal((await put({ authorization: `Bearer ${oldSync}` })).status, 401);
    assert.equal((await put({ authorization: `Bearer ${betterAuthToken}` }, oldUpload)).status, 401);
    assert.equal(streamed, 3);
});
