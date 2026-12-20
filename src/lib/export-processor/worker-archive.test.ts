import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import type { WorkerMediaBucket } from '@/lib/worker-bindings';
import { uploadArchiveStream } from './multipart-archive';
import { streamArchiveZip } from './worker-archive';

function sampleRecording(overrides: Partial<Recording> = {}): Recording {
    const date = new Date('2026-01-02T12:00:00Z');
    return { _id: new ObjectId(), authSubject: 'fixture', r2Key: 'synthetic-recording', fileName: 'synthetic.wav',
        fileSize: 4, contactName: '..', phoneNumber: 'synthetic', duration: 1,
        recordedAt: date, createdAt: date, updatedAt: date, ...overrides } as Recording;
}

test('streamed Worker ZIP has ZIP64 data and keeps private storage paths out of the archive', { timeout: 5000 }, async () => {
    let opened = 0;
    let consumed = 0;
    const bucket = { get: async (key: string) => {
        assert.equal(opened++, consumed);
        if (key === 'missing-private-storage-key') return null;
        const body = new ReadableStream<Uint8Array>({ start(controller) {
            controller.enqueue(Uint8Array.of(12, 13, 14, 15));
        }, pull(controller) {
            consumed++;
            controller.close();
        } });
        return { body, size: 4, etag: 'fixture' };
    } } as WorkerMediaBucket;
    const chunks: Uint8Array[] = [];
    const recording = sampleRecording({ fileName: 'call.json', mimeType: 'audio/wav' });
    for await (const chunk of streamArchiveZip(bucket, [recording, sampleRecording({ r2Key: 'missing-private-storage-key', contactName: 'Missing' })])) {
        chunks.push(chunk);
    }
    const zip = Buffer.concat(chunks);
    assert.equal(opened, 2);
    assert.ok(zip.includes(Buffer.from([0x50, 0x4b, 0x06, 0x06])));
    assert.ok(zip.includes('viewer.html'));
    assert.ok(zip.includes('Contacts/_/2026/01/'));
    assert.ok(zip.includes(String(recording._id) + '.wav'));
    assert.ok(zip.includes(String(recording._id) + '.json'));
    assert.ok(zip.includes('.missing.txt'));
    assert.ok(zip.includes(Buffer.from([12, 13, 14, 15])));
    assert.equal(zip.includes('missing-private-storage-key'), false);
});

test('multipart archive writes uniformly bounded parts and checks the budget before publication', async () => {
    const partBytes = 8 * 1024 * 1024;
    const written: number[] = [];
    let checked = 0;
    const upload = { uploadId: 'fixture', uploadPart: async (partNumber: number, bytes: Uint8Array) => {
        assert.equal(partNumber, written.length + 1);
        written.push(bytes.length);
        return { partNumber, etag: `etag-${partNumber}` };
    } } as ReturnType<WorkerMediaBucket['resumeMultipartUpload']>;
    const chunks = async function* () {
        yield new Uint8Array(partBytes - 1);
        yield new Uint8Array(4);
        yield new Uint8Array(partBytes);
    };
    const prepared = await uploadArchiveStream(chunks(), upload, async () => { checked++; });
    assert.deepEqual(written, [partBytes, partBytes, 3]);
    assert.equal(checked, 3);
    assert.equal(prepared.size, partBytes * 2 + 3);
    assert.equal(prepared.parts.length, 3);
    await assert.rejects(uploadArchiveStream(chunks(), upload, async () => {}, 5), { code: 'budget' });
    assert.equal(written.length, 3);
});

test('colliding display names and times still yield stable, distinct archive members', async () => {
    const { archiveRecordingMembers } = await import('./archive');
    const one = sampleRecording({ contactName: '张' });
    const two = sampleRecording({ contactName: '王' });
    for (const member of ['audioPath', 'jsonPath', 'txtPath'] as const) {
        assert.notEqual(archiveRecordingMembers(one)[member], archiveRecordingMembers(two)[member]);
        assert.ok(archiveRecordingMembers(one)[member].includes(String(one._id)));
    }
});

test('both ZIP writers derive unique, playable audio names from validated media types', async () => {
    const { archiveRecordingMembers, toSerializableRecording } = await import('./archive');
    for (const fileName of ['call.txt', 'call.json', 'call', 'call.mp3']) {
        const recording = sampleRecording({ fileName, mimeType: 'audio/wav' });
        const { audioPath, txtPath, jsonPath } = archiveRecordingMembers(recording);
        assert.equal(new Set([audioPath, txtPath, jsonPath]).size, 3);
        assert.ok(audioPath.endsWith('.wav'));
        assert.equal(toSerializableRecording(recording).fileName, fileName);
    }
});
