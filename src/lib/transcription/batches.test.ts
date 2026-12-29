import test from 'node:test';
import assert from 'node:assert/strict';
import { createTranscriptionBatch, updateTranscriptionBatch } from './batches';

test('batch selections reject empty, duplicate, invalid and oversized recording selections before touching the database', async () => {
    const id = '1234567890abcdef12345678';
    for (const recordingIds of [[], [id, id], ['invalid'], Array.from({ length: 1001 }, (_, index) => index.toString(16).padStart(24, '0'))]) {
        await assert.rejects(createTranscriptionBatch('owner', { recordingIds }), error => error instanceof Error && 'status' in error && error.status === 400);
    }
});

test('batch mutations reject invalid identifiers, unsupported actions, and untrusted input fields', async () => {
    await assert.rejects(updateTranscriptionBatch('owner', 'bad-id', { action: 'start' }), /Invalid batch ID/);
    await assert.rejects(updateTranscriptionBatch('owner', '1234567890abcdef12345678', { action: 'schedule' }));
    await assert.rejects(createTranscriptionBatch('owner', { recordingIds: ['1234567890abcdef12345678'], owner: 'someone-else' }));
});

test('draft admission uses trusted durations, current weights and company policy before reserving any files', async () => {
    const id = '1234567890abcdef12345678';
    const audio = { fileName: 'demo.wav', fileSize: 100, duration: 1801 };
    const settings = { team: { enabled: false, transcriptionProvider: 'gemini', transcriptionMode: 'manual' } };
    const draft = { _id: id, owner: 'owner', recordingIds: [id], status: 'draft', provider: 'soniox', model: 'test', forLongRecordings: true };
    // Only the owner lock supports writes here. Any attempted reservation fails this test.
    const db = {
        collection(name: string) {
            switch (name) {
                case 'transcription_batch_locks': return {
                    findOneAndUpdate: async (_filter: unknown, update: { $set: object }) => update.$set,
                    deleteOne: async () => ({}),
                };
                case 'transcription_batches': return { find: () => [], findOne: async () => draft };
                case 'integration_jobs': return { find: () => ({ toArray: async () => [] }) };
                case 'recordings': return { find: () => ({ toArray: async () => [audio] }) };
                case 'users': return { findOne: async () => ({ authSubject: 'owner', disabled: false, transcriptionSettings: { defaultProvider: 'gemini' } }) };
                case 'system_settings': return { findOne: async () => settings };
                default: throw new Error('Unexpected collection');
            }
        },
    } as unknown as import('mongodb').Db;
    const billing = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    const callback = process.env.SONIOX_WEBHOOK_SECRET;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    try {
        const request = { provider: 'gemini', recordingIds: [id] };
        await assert.rejects(createTranscriptionBatch('owner', request, db), /up to 30 minutes/);
        audio.duration = 1800;
        await assert.rejects(createTranscriptionBatch('owner', { ...request, reviewedMultiplier: 0.1 }, db), /weight changed/);
        const alternate = { ...request, provider: 'soniox', forLongRecordings: true };
        audio.duration = 18_001;
        await assert.rejects(createTranscriptionBatch('owner', alternate, db), /up to 300 minutes/);
        audio.duration = 1801;
        settings.team.enabled = true;
        await assert.rejects(createTranscriptionBatch('owner', alternate, db), /company administrator/);
        settings.team.enabled = false;
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
        delete process.env.SONIOX_WEBHOOK_SECRET;
        await assert.rejects(updateTranscriptionBatch('owner', id, {
            action: 'start', provider: draft.provider, model: draft.model, recordingIds: draft.recordingIds,
        }, db), /configured callback/);
    } finally {
        if (callback === undefined) delete process.env.SONIOX_WEBHOOK_SECRET;
        else process.env.SONIOX_WEBHOOK_SECRET = callback;
        if (billing === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = billing;
    }
});
