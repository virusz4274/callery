import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId, type Db } from 'mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { ApiError, UploadSchema } from './contracts';
import { IntegrationCollections } from './database';
import { currentUploadCaller, initializeUpload, completeUpload, type UploadSession } from './uploads';
import { ingestionStorage } from './storage';
import { reserveUpload } from './accounting';
import { TagsSchema } from '../recording-metadata';

const input = UploadSchema.parse({ fileName: 'Call 5550101_260627_053508.wav', fileSize: 6 });
const prepared = { contactId: null, contactName: null, phoneNumber: '5550101', extension: 'wav', mimeType: 'audio/wav',
    recordedAt: new Date(0), standardizedDisplayName: 'Sample', r2Key: 'sample' };

function setup(state: UploadSession['state']) {
    const memory = new MemoryBillingDatabase();
    const session: UploadSession = {
        _id: 'sample', owner: 'owner', integrationId: 'browser', mode: 'browser', input, prepared, state,
        fingerprint: 'test', finalKey: 'sample', stagingKey: 'stage', cleanupPending: false,
        storageUploadId: state === 'uploading' ? 'parts' : undefined,
        leaseUntil: new Date(0), createdAt: new Date(), expiresAt: new Date(Date.now() + 60000),
    };
    memory.collection('users').values.push({ ...userFixture({ storageUsed: 0, storageAllocation: 10, uploadReservations: { sample: input.fileSize } }) });
    memory.collection(IntegrationCollections.uploads).values.push({ ...session });
    return { db: memory.asDb(), memory, session, current: () => memory.collection(IntegrationCollections.uploads).values[0] };
}

for (const [duration, code] of [[1801, 'automatic_duration_limit'], [0, 'duration_unverified']] as const) {
    test(`finishing an upload keeps audio and explains ${code} without queuing work`, async t => {
        const { memory, session, db } = setup('finalizing');
        const _id = new ObjectId();
        memory.user().transcriptionSettings = { autoTranscribe: true, defaultProvider: 'gemini', defaultModel: 'gemini-3.5-transcribe' };
        const recordings = memory.collection('recordings');
        recordings.values.push({ _id, authSubject: session.owner, ingestionId: session._id, transcriptionStatus: 'pending',
            fileSize: input.fileSize, duration, createdAt: new Date() });
        t.mock.method(ingestionStorage, 'remove', async () => {});
        const completed = await completeUpload(session, db);
        assert.equal(completed.recordingId, _id.toString());
        assert.equal(completed.state, 'completed');
        assert.deepEqual(recordings.values[0].processingStatus, {
            stage: 'transcription', state: 'blocked', providerOutcome: 'not_started', retryAction: 'retry_transcription', code,
        });
        assert.equal(memory.collection(IntegrationCollections.jobs).values.length, 0);
    });
}

test('upload contacts follow a unique secondary number unless explicitly chosen', async () => {
    const a = { _id: new ObjectId(), name: 'One', phoneNumbers: ['5550100', '5550101'] };
    const b = { _id: new ObjectId(), name: 'Two', phoneNumbers: ['5550101'] };
    let rows = [a];
    const db = { collection: () => ({
        findOne: async () => a,
        find: (filter: Record<string, unknown>) => {
            assert.deepEqual(filter, { authSubject: 'owner', normalizedPhoneNumbers: '5550101' });
            return { limit: () => ({ toArray: async () => rows }) };
        },
    }) } as unknown as Db;
    const resolve = (contactId?: string | null) => currentUploadCaller('owner', { ...input, contactId }, prepared, db);
    assert.equal((await resolve()).phoneNumber, '5550101');
    rows = [b];
    assert.equal((await resolve()).contactId, b._id);
    assert.equal((await resolve(a._id.toString())).contactId, a._id);
    assert.equal((await resolve(null)).contactId, null);
    assert.equal((await resolve(null)).contactMatchSource, 'explicit');
    rows = [a, b];
    assert.equal((await resolve()).contactId, null);
    rows = [];
    assert.equal((await resolve()).contactName, null);
});

test('trial initialization retries the same hold and storage operation after an interruption', async t => {
    const billing = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (billing === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = billing; });
    const { memory, session, db, current } = setup('initializing');
    let created = 0;
    t.mock.method(ingestionStorage, 'create', async () => {
        if (!created++) throw new Error('Interrupted');
        return 'parts';
    });
    await assert.rejects(initializeUpload(session, db), (error: unknown) => error instanceof ApiError && error.status === 503);
    assert.equal(current().state, 'initializing');
    assert.equal((await initializeUpload(session, db)).state, 'uploading');
    assert.deepEqual(memory.user().uploadReservations, { sample: input.fileSize });
    await assert.rejects(reserveUpload('owner', 'different', 6, db), ApiError);
    await assert.rejects(reserveUpload('owner', 'sample', 12, db), ApiError);
});

test('missing parts remain resumable, rejected assembled bytes release the hold and are discarded', async t => {
    const { db, session, memory, current } = setup('uploading');
    const removed: string[] = [];
    let assembled = false;
    t.mock.method(ingestionStorage, 'head', async (key: string) => assembled && key === 'stage' ? { ContentLength: 6, ContentType: 'audio/wav' } : null);
    t.mock.method(ingestionStorage, 'abort', async () => {});
    t.mock.method(ingestionStorage, 'remove', async (key: string) => { removed.push(key); });
    t.mock.method(ingestionStorage, 'complete', async () => { throw new ApiError(409, 'incomplete_upload', 'Missing parts'); });
    t.mock.method(ingestionStorage, 'validate', async () => { throw new ApiError(400, 'invalid_audio', 'Invalid file'); });
    await assert.rejects(completeUpload(session, db), /Missing parts/);
    assert.equal(current().state, 'uploading');
    assert.equal(memory.user().uploadReservations?.sample, 6);
    assembled = true;
    await assert.rejects(completeUpload(session, db), /new Idempotency-Key/);
    assert.equal(current().state, 'cancelled');
    assert.ok(removed.includes('stage'));
    assert.equal(memory.user().uploadReservations?.sample, undefined);
});

test('integration and editor agree on allowed tag characters, deduplication and limits', () => {
    const tags = Array.from({ length: 50 }, (_, i) => 'Sample, ' + i);
    assert.deepEqual(UploadSchema.parse({ ...input, tags }).tags, TagsSchema.parse(tags));
    for (const invalid of [['invalid\nline'], [...tags, '51']]) {
        assert.equal(UploadSchema.safeParse({ ...input, tags: invalid }).success, false);
        assert.equal(TagsSchema.safeParse(invalid).success, false);
    }
});
