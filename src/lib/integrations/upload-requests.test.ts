import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { MongoServerError, ObjectId } from 'mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { ApiError, fingerprint, UploadSchema } from './contracts';
import { ingestionStorage } from './storage';
import type { ApiActor } from './tokens';
import type { UploadSession } from './uploads';

const symbol = Symbol.for('callery.test.upload-requests');
const shared = globalThis as typeof globalThis & { [symbol]: MemoryBillingDatabase };
const hook = registerHooks({ resolve(specifier, context, next) {
    if (context.parentURL?.endsWith('/direct-upload-service.ts')) {
        const db = "globalThis[Symbol.for('callery.test.upload-requests')]";
        const mocks: Record<string, string> = {
            '@/lib/db/users': `export async function findUserByAuthSubject(){return ${db}.user()}`,
            '@/lib/integrations/database': `export const IntegrationCollections={uploads:'integration_uploads'}; export async function integrationDb(){return ${db}}`,
            '@/lib/upload-session-token': `export async function verifyUploadSessionToken(){return {uploadId:'sample',authSubject:'owner',r2Key:'stage',iat:1}}
                export async function createUploadSessionToken(){throw new Error('Synthetic initialization failure')}`,
            '@/app/actions/upload/prepare-upload-context': `export async function prepareUploadContext(){return {recordedAt:new Date()}}
                export async function refreshUploadSessionContact(){throw new Error('Unexpected contact refresh')}`,
            '@/lib/rate-limit': 'export async function consumeRateLimit(){return {allowed:true}}',
        };
        if (mocks[specifier]) return { url: 'data:text/javascript,' + encodeURIComponent(mocks[specifier]), shortCircuit: true };
    }
    if (specifier === './database' && /\/(?:uploads|simple-upload)\.ts$/.test(context.parentURL ?? '')) {
        const source = `export const IntegrationCollections = { uploads: 'integration_uploads' };
            export async function integrationDb() { return globalThis[Symbol.for('callery.test.upload-requests')]; }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { simpleUpload } = await import('./simple-upload');
const { createUpload, registerMobileUpload } = await import('./uploads');
const { initializeDirectUploadForUser, completeDirectUploadForUser } = await import('../direct-upload-service');
hook.deregister();

const actor: ApiActor = { user: userFixture(), principal: { kind: 'api-key', owner: 'owner', connectionId: 'sample',
    credentialId: 'fixture', scopes: ['recordings:upload'], issuedAt: new Date(), expiresAt: null } };
const key = 'request';
const mode = 'simple';
const input = UploadSchema.parse({ fileName: 'sample.wav', fileSize: 6, source: 'sample', externalId: 'synthetic' });

test('failed mobile instructions consume no slots and a lost response reuses one reservation', async t => {
    const db = shared[symbol] = new MemoryBillingDatabase();
    const users = db.collection('users'), uploads = db.collection('integration_uploads');
    users.values.push({ ...userFixture() });
    const update = users.updateOne.bind(users);
    // The in-memory adapter cannot evaluate MongoDB's capacity expression.
    t.mock.method(users, 'updateOne', async (filter: Record<string, unknown>, patch: Record<string, unknown>) => {
        delete filter.$expr;
        return update(filter, patch);
    });
    assert.equal((await initializeDirectUploadForUser('owner', input, key)).success, false);
    assert.equal(uploads.values.length, 0);
    assert.equal(db.user().uploadReservations, undefined);
    const prepared = { contactId: null, contactName: null, phoneNumber: 'Unknown', extension: 'wav', mimeType: 'audio/wav',
        recordedAt: new Date(), standardizedDisplayName: 'Sample', r2Key: 'sample' };
    const instructions = async (session: UploadSession) => session._id;
    const id = await registerMobileUpload('owner', prepared, input, instructions, key);
    assert.equal(await registerMobileUpload('owner', prepared, input, instructions, key), id);
    assert.equal(uploads.values.length, 1);
    assert.deepEqual(db.user().uploadReservations, { [id]: 6 });
    await assert.rejects(registerMobileUpload('owner', prepared, { ...input, fileSize: 9 }, instructions, key), /different upload/);
});

test('repeated mobile completion returns terminal errors immediately and still observes a concurrent success', async t => {
    const db = shared[symbol] = new MemoryBillingDatabase();
    db.collection('users').values.push({ ...userFixture() });
    const uploads = db.collection('integration_uploads');
    const session = { _id: 'sample', owner: 'owner', integrationId: 'mobile', stagingKey: 'stage', state: 'cancelled',
        errorCode: 'invalid_audio', leaseUntil: new Date(Date.now() + 60000), expiresAt: new Date(Date.now() + 86400_000) };
    uploads.values.push(session);
    const read = t.mock.method(uploads, 'findOne');
    const complete = () => completeDirectUploadForUser('owner', { uploadToken: 'synthetic' });
    const rejected = await complete();
    assert.equal(rejected.errorCode, 'invalid_audio');
    assert.match(rejected.error!, /start a new upload/);
    assert.equal(read.mock.callCount(), 1);
    Object.assign(session, { state: 'finalizing', errorCode: undefined });
    const claim = uploads.findOneAndUpdate.bind(uploads);
    t.mock.method(uploads, 'findOneAndUpdate', async (...args: Parameters<typeof claim>) => {
        const result = await claim(...args);
        Object.assign(session, { state: 'completed', recordingId: 'saved' });
        return result;
    });
    assert.deepEqual(await complete(), { success: true, recordingId: 'saved' });
});

test('short and oversized forms cancel the streaming session and release its reservation', async t => {
    t.mock.method(ingestionStorage, 'create', async () => 'multipart');
    t.mock.method(ingestionStorage, 'abort', async () => {});
    t.mock.method(ingestionStorage, 'remove', async () => {});
    t.mock.method(ingestionStorage, 'putPart', async () => assert.fail('Rejected bytes must not be uploaded.'));
    for (const size of [5, 7]) {
        const db = shared[symbol] = new MemoryBillingDatabase();
        db.collection('users').values.push({ ...userFixture({ uploadReservations: { sample: 6 } }) });
        const session: UploadSession = {
            _id: 'sample', requestKey: key, owner: 'owner', integrationId: 'sample', mode, input, state: 'uploading',
            fingerprint: fingerprint({ input, mode }), finalKey: 'sample', stagingKey: 'stage', cleanupPending: false,
            prepared: { contactId: null, contactName: null, phoneNumber: 'Unknown', extension: 'wav', mimeType: 'audio/wav',
                recordedAt: new Date(), standardizedDisplayName: 'Sample', r2Key: 'sample' },
            leaseUntil: new Date(0), createdAt: new Date(), expiresAt: new Date(Date.now() + 60000),
        };
        const uploads = db.collection('integration_uploads');
        await uploads.insertOne({ ...session });
        const body = new FormData();
        body.set('metadata', JSON.stringify(input));
        body.set('file', new Blob([new Uint8Array(size)]), input.fileName);
        // Encode the fixture first. Node 26's lazy FormData producer can
        // enqueue a trailing boundary after the parser rejects the stream.
        const encoded = new Response(body);
        const request = new Request('https://example.test/upload', { method: 'POST', headers: encoded.headers, body: await encoded.arrayBuffer() });
        await assert.rejects(simpleUpload(request, actor, key), /new Idempotency-Key/);
        assert.equal(uploads.values[0].state, 'cancelled');
        assert.equal(uploads.values[0].cleanupPending, false);
        assert.equal(db.user().uploadReservations?.sample, undefined);
    }
});

test('a duplicate insert after another simple receipt succeeds retains the original upload mode', async t => {
    const db = shared[symbol] = new MemoryBillingDatabase();
    const uploads = db.collection('integration_uploads');
    const recording = { _id: new ObjectId(), authSubject: 'owner', integration: { source: input.source,
        externalId: input.externalId, fingerprint: fingerprint(input) } };
    await db.collection('recordings').insertOne(recording);
    t.mock.method(uploads, 'insertOne', async (row: Record<string, unknown>) => {
        uploads.values.push({ ...row, _id: 'concurrent-winner' });
        throw new MongoServerError({ code: 11000, message: 'Duplicate key' });
    });
    const receipt = await createUpload(actor, input, key, 'simple');
    assert.equal(receipt._id, 'concurrent-winner');
    assert.equal(receipt.mode, 'simple');
    assert.equal(receipt.recordingId, recording._id.toString());
    await assert.rejects(createUpload(actor, { ...input, fileSize: 7 }, key, 'simple'),
        (error: unknown) => error instanceof ApiError && error.code === 'idempotency_conflict');
});

test('held history uploads require an owned import and cannot change to ordinary uploads on retry', async () => {
    const db = shared[symbol] = new MemoryBillingDatabase();
    const bulkImportId = '3aa3933c-d4ca-4fbf-bfcf-ff39cf6292bd';
    const held = UploadSchema.parse({ ...input, bulkImportId });
    const imported = { _id: bulkImportId, owner: 'someone-else' };
    db.collection('transcription_imports').values.push(imported);
    await assert.rejects(createUpload(actor, held, key, mode), { code: 'import_not_found' });
    imported.owner = actor.principal.owner;
    db.collection('integration_uploads').values.push({ _id: 'sample', owner: 'owner', integrationId: 'sample', requestKey: key,
        state: 'uploading', fingerprint: fingerprint({ input, mode, bulkImportId }), bulkImportId });
    assert.equal((await createUpload(actor, held, key, mode)).bulkImportId, bulkImportId);
    await assert.rejects(createUpload(actor, input, key, mode), { code: 'idempotency_conflict' });
    db.collection('recordings').values.push({ _id: new ObjectId(), authSubject: 'owner',
        integration: { source: input.source, externalId: input.externalId, fingerprint: fingerprint(input) } });
    await assert.rejects(createUpload(actor, held, 'new-key', mode), { code: 'external_id_conflict' });
});

test('retrying a held form after a lost finalization checkpoint recovers its receipt without restarting storage', async t => {
    const db = shared[symbol] = new MemoryBillingDatabase();
    const bulkImportId = '3aa3933c-d4ca-4fbf-bfcf-ff39cf6292bd';
    const recordingId = new ObjectId();
    db.collection('transcription_imports').values.push({ _id: bulkImportId, owner: 'owner' });
    db.collection('users').values.push({ ...userFixture(), authSubject: 'owner', uploadReceipts: { sample: new Date() } });
    db.collection('recordings').values.push({ _id: recordingId, authSubject: 'owner', ingestionId: 'sample', bulkImportId,
        fileSize: input.fileSize, duration: 1, createdAt: new Date() });
    db.collection('integration_uploads').values.push({
        _id: 'sample', requestKey: key, owner: 'owner', integrationId: 'sample', mode, input, state: 'finalizing',
        fingerprint: fingerprint({ input, mode, bulkImportId }), bulkImportId, finalKey: 'sample', stagingKey: 'stage',
        leaseUntil: new Date(0), createdAt: new Date(), expiresAt: new Date(Date.now() + 60000),
    });
    t.mock.method(ingestionStorage, 'create', async () => assert.fail('The upload was already assembled.'));
    t.mock.method(ingestionStorage, 'remove', async () => {});
    const body = new FormData();
    body.set('metadata', JSON.stringify({ ...input, bulkImportId }));
    body.set('file', new Blob([new Uint8Array(input.fileSize)]), 'recording');
    const encoded = new Response(body);
    const request = new Request('https://example.test/upload', { method: 'POST', headers: encoded.headers, body: await encoded.arrayBuffer() });
    const result = await simpleUpload(request, actor, key);
    assert.equal(result.state, 'completed');
    assert.equal(result.recordingId, recordingId.toHexString());
    assert.equal(result.bulkImportId, bulkImportId);
    assert.equal(db.collection('recordings').values.length, 1);
    assert.equal(db.collection('integration_jobs').values.length, 0);
});
