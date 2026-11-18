import test from 'node:test';
import assert from 'node:assert/strict';
import { ObjectId, type Db, type Document } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import { backfillRecordingOrganization } from './organization-backfill';
import { passageMetadata } from './passages';

const field = (row: Document, path: string) => path.split('.').reduce<unknown>((value, key) => value && typeof value === 'object' ? (value as Document)[key] : undefined, row);
function matches(row: Document, filter: Document): boolean {
    return Object.entries(filter).every(([key, expected]) => {
        if (key === '$or') return (expected as Document[]).some(value => matches(row, value));
        const value = field(row, key);
        if (expected instanceof ObjectId) return String(value) === String(expected);
        if (expected && typeof expected === 'object') {
            if ('$type' in expected) return typeof value === expected.$type;
            if ('$gt' in expected) return String(value) > String(expected.$gt);
            if ('$ne' in expected) return JSON.stringify(value) !== JSON.stringify(expected.$ne);
        }
        return value === expected;
    });
}
function fixture() {
    const recording = { _id: new ObjectId('000000000000000000000001'), authSubject: 'owner', contactId: null,
        recordedAt: new Date('2030-01-01T00:00:00Z'), isArchived: false, isStarred: true, tags: [' Sales ', 'IMPORTANT'],
        searchIndex: { generation: 'current', transcriptRevision: 'revision' }, fullTranscript: [{ text: 'Synthetic saved transcript' }] } as unknown as Recording;
    const state = { recordings: [recording], passages: [
        { _id: 'current', owner: 'owner', recordingId: recording._id.toString(), generation: 'current', published: true,
            vector: [0.5, 0.5], response: { requestHash: 'original-receipt' }, text: 'Synthetic passage' },
        { _id: 'old', owner: 'owner', recordingId: recording._id.toString(), generation: 'old', normalizedTags: ['old-tag'], vector: [1, 0] },
        { _id: 'another-owner', owner: 'another-owner', recordingId: recording._id.toString(), generation: 'current', vector: [0, 1] },
    ] as Document[], writes: 0, onWrite: undefined as (() => void) | undefined, batchSizes: [] as number[] };
    const db = { collection(name: string) {
        const rows = () => name === 'recordings' ? state.recordings : state.passages;
        return {
            find(filter: Document) {
                let selected = rows().filter(row => matches(row, filter));
                const cursor = { sort() { selected.sort((a, b) => String(a._id).localeCompare(String(b._id))); return cursor; },
                    limit(size: number) { state.batchSizes.push(size); selected = selected.slice(0, size); return cursor; },
                    async toArray() { return selected.map(row => ({ ...row, tags: row.tags ? [...row.tags] : undefined })); } };
                return cursor;
            },
            async findOne(filter: Document) { const row = rows().find(value => matches(value, filter)); return row ? { ...row, tags: row.tags ? [...row.tags] : undefined } : null; },
            async countDocuments(filter: Document) { return rows().filter(row => matches(row, filter)).length; },
            async updateMany(filter: Document, update: { $set: Document }) {
                assert.equal(name, 'recording_passages', 'Backfill must never write a recording');
                state.onWrite?.(); state.writes++;
                const selected = rows().filter(row => matches(row, filter));
                for (const row of selected) Object.assign(row, structuredClone(update.$set));
                return { matchedCount: selected.length, modifiedCount: selected.length };
            },
        };
    } } as unknown as Db;
    return { state, recording, db };
}

test('organization backfill defaults to read-only counts and bounds each batch', async () => {
    const f = fixture();
    const before = JSON.stringify(f.state);
    const result = await backfillRecordingOrganization(f.db, { batchSize: 1 });
    assert.equal(result.mode, 'dry-run'); assert.equal(result.scanned, 1); assert.equal(result.passagesNeedingUpdate, 1);
    assert.equal(f.state.writes, 0);
    assert.equal(JSON.stringify({ ...f.state, batchSizes: [] }), before);
    assert.ok(f.state.batchSizes.every(size => size === 1));
});

test('apply is idempotent and updates only live owner/generation metadata without touching vectors, receipts or original tags', async () => {
    const f = fixture();
    const protectedRows = JSON.stringify(f.state.passages.slice(1));
    const originalTags = [...f.recording.tags];
    const originalTranscript = JSON.stringify(f.recording.fullTranscript);
    const first = await backfillRecordingOrganization(f.db, { apply: true, batchSize: 1 });
    assert.equal(first.generationsUpdated, 1); assert.equal(first.failed, 0);
    assert.deepEqual(f.state.passages[0].normalizedTags, ['sales', 'important']);
    assert.equal(f.state.passages[0].isStarred, true);
    assert.deepEqual(f.state.passages[0].vector, [0.5, 0.5]);
    assert.deepEqual(f.state.passages[0].response, { requestHash: 'original-receipt' });
    assert.equal(f.state.passages[0].published, true);
    assert.equal(JSON.stringify(f.state.passages.slice(1)), protectedRows);
    assert.deepEqual(f.recording.tags, originalTags); assert.equal(JSON.stringify(f.recording.fullTranscript), originalTranscript);
    const writes = f.state.writes;
    const repeated = await backfillRecordingOrganization(f.db, { apply: true });
    assert.equal(repeated.generationsNeedingUpdate, 0); assert.equal(f.state.writes, writes);
});

test('backfill repairs a concurrent metadata write by rereading the current recording', async () => {
    const f = fixture();
    f.state.onWrite = () => {
        f.state.onWrite = undefined;
        f.recording.tags = ['New live tag']; f.recording.isStarred = false; f.recording.isArchived = true;
        Object.assign(f.state.passages[0], passageMetadata(f.recording));
    };
    const result = await backfillRecordingOrganization(f.db, { apply: true });
    assert.equal(result.failed, 0); assert.equal(result.generationsUpdated, 1);
    assert.deepEqual(f.state.passages[0].normalizedTags, ['new live tag']);
    assert.equal(f.state.passages[0].isStarred, false); assert.equal(f.state.passages[0].isArchived, true);
    assert.deepEqual(f.recording.tags, ['New live tag']);
    assert.equal(f.state.writes, 2);
});

test('generation changes and deleted recordings never update a replacement generation', async () => {
    const f = fixture();
    f.state.onWrite = () => {
        f.state.onWrite = undefined;
        f.recording.searchIndex!.generation = 'replacement';
        f.state.passages.push({ _id: 'replacement', owner: 'owner', recordingId: f.recording._id.toString(), generation: 'replacement', normalizedTags: ['new-generation'] });
    };
    const result = await backfillRecordingOrganization(f.db, { apply: true });
    assert.equal(result.skippedChanged, 1); assert.equal(result.generationsUpdated, 0);
    assert.deepEqual(f.state.passages.at(-1)!.normalizedTags, ['new-generation']);
});

test('bounded resume and invalid options are safe before any write', async () => {
    const f = fixture();
    const after = await backfillRecordingOrganization(f.db, { after: f.recording._id.toString(), apply: true, limit: 1 });
    assert.equal(after.scanned, 0); assert.equal(f.state.writes, 0);
    for (const options of [{ batchSize: 0 }, { batchSize: 1001 }, { after: 'invalid' }, { limit: 0 }]) await assert.rejects(backfillRecordingOrganization(f.db, options));
    assert.equal(f.state.writes, 0);
});
