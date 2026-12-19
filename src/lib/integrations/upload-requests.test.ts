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
    if (specifier === './database' && /\/(?:uploads|simple-upload)\.ts$/.test(context.parentURL ?? '')) {
        const source = `export const IntegrationCollections = { uploads: 'integration_uploads' };
            export async function integrationDb() { return globalThis[Symbol.for('callery.test.upload-requests')]; }`;
        return { url: 'data:text/javascript,' + encodeURIComponent(source), shortCircuit: true };
    }
    return next(specifier, context);
} });
const { simpleUpload } = await import('./simple-upload');
const { createUpload } = await import('./uploads');
hook.deregister();

const actor: ApiActor = { user: userFixture(), principal: { kind: 'api-key', owner: 'owner', connectionId: 'sample',
    credentialId: 'fixture', scopes: ['recordings:upload'], issuedAt: new Date(), expiresAt: null } };
const key = 'request';
const mode = 'simple';
const input = UploadSchema.parse({ fileName: 'sample.wav', fileSize: 6, source: 'sample', externalId: 'synthetic' });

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
        const request = new Request('https://example.test/upload', { method: 'POST', body });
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
