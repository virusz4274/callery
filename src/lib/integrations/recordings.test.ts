import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import type { ApiActor } from './tokens';
import { ApiError } from './contracts';

const symbol = Symbol.for('callery.test.recording-reader');
const state = { filter: {} as Record<string, unknown>, queries: 0, pipeline: [] as Record<string, unknown>[], rows: [] as Record<string, unknown>[] };
(globalThis as Record<symbol, unknown>)[symbol] = state;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (specifier === './database' && context.parentURL?.endsWith('/integrations/recordings.ts')) return {
        url: 'data:text/javascript,' + encodeURIComponent(`export async function integrationDb(){const s=globalThis[Symbol.for('callery.test.recording-reader')];return {collection(){return {find(filter){s.filter=filter;s.queries++;const cursor={sort(){return cursor},skip(){return cursor},limit(){return cursor},async toArray(){return []}};return cursor},async countDocuments(){return 0},aggregate(pipeline){s.pipeline=pipeline;return {async toArray(){return s.rows}}}}}};}`), shortCircuit: true,
    };
    return next(specifier, context);
} });
const { recordingResponse, listRecordings, readRecordingStatusBatch, RecordingStatusBatchSchema } = await import('./recordings');
hook.deregister();
const actor = { principal: { owner: 'synthetic-owner', scopes: ['recordings:read'] } } as ApiActor;

test('batch recording status deduplicates IDs, keeps queries owner-scoped and projects only status', async () => {
    const known = new ObjectId();
    const missing = new ObjectId();
    state.rows = [{ _id: known, updatedAt: new Date(0), transcriptionStatus: 'completed', hasTranscript: true,
        summaryAvailable: true, deletionPending: false, fullTranscript: ['private content'], summary: 'private summary' }];
    const input = RecordingStatusBatchSchema.parse({ recordingIds: [missing.toHexString(), known.toHexString().toUpperCase(), known.toHexString()] });
    const response = await readRecordingStatusBatch(actor, input);
    assert.deepEqual(state.pipeline[0], { $match: { _id: { $in: [missing, known] }, authSubject: actor.principal.owner } });
    assert.deepEqual(response.recordings[0], { id: missing.toHexString(), found: false });
    assert.ok(response.recordings[1].found);
    assert.equal(response.recordings[1].summaryAvailable, true);
    assert.equal(response.recordings.length, 2);
    assert.doesNotMatch(JSON.stringify(response), /private (content|summary)/);
    assert.equal(RecordingStatusBatchSchema.safeParse({ recordingIds: Array(101).fill(known.toHexString()) }).success, false);
});

test('recording detail is a reader projection with corrected content and explicit AI staleness', () => {
    const date = new Date();
    const recording = { _id: new ObjectId(), recordedAt: date, createdAt: date, updatedAt: date, summary: 'Old private summary',
        speakerNames: { s: 'Synthetic caller' }, derivedContentStale: { summary: true },
        fullTranscript: [{ speakerId: 's', text: 'Corrected text', words: [], source: { text: 'Private original', words: [] } }],
        transcriptEdit: { updatedBy: 'private-editor-id' }, processingLease: { token: 'private-lease' } } as unknown as Recording;
    const result = recordingResponse(recording, true);
    assert.equal(result.summary, null); assert.equal(result.transcript![0].text, 'Corrected text');
    assert.deepEqual(result.speakerNames, { s: 'Synthetic caller' });
    const serialized = JSON.stringify(result);
    for (const secret of ['Private original', 'Old private summary', 'private-editor-id', 'private-lease', '"source":{']) assert.equal(serialized.includes(secret), false);
});

test('API organization filters keep account ownership and default to active recordings', async () => {
    await listRecordings(actor, new URLSearchParams());
    assert.deepEqual(state.filter, { authSubject: 'synthetic-owner', isArchived: { $ne: true } });
    await listRecordings(actor, new URLSearchParams('archiveState=archived&isStarred=false&tags=%20Sales.*%20&tags=Review&tags=sales.*'));
    assert.deepEqual(state.filter, { authSubject: 'synthetic-owner', isArchived: true, isStarred: false, $and: [
        { tags: { $regex: '^sales\\.\\*$', $options: 'i' } }, { tags: { $regex: '^Review$', $options: 'i' } },
    ] });
    await listRecordings(actor, new URLSearchParams('archiveState=all&search=delivery'));
    assert.equal(state.filter.isArchived, undefined);
    assert.ok(JSON.stringify(state.filter).includes('derivedContentStale.summary'));
});

test('invalid organization query parameters fail before accessing recordings', async () => {
    state.queries = 0;
    for (const query of ['isStarred=1', 'archiveState=', 'archiveState=trash', 'tags=', `tags=${'x'.repeat(65)}`]) {
        await assert.rejects(listRecordings(actor, new URLSearchParams(query)), (error: unknown) => error instanceof ApiError && error.status === 400);
    }
    assert.equal(state.queries, 0);
});

test('recordings API includes the normalized phone in formatted and compact number searches', async () => {
    for (const search of ['+12025550100', '+1 (202) 555-0100']) {
        await listRecordings(actor, new URLSearchParams({ search }));
        assert.ok((state.filter.$or as { normalizedPhoneNumber?: { $regex: string } }[])
            .some(clause => clause.normalizedPhoneNumber?.$regex === '\\+12025550100'));
    }
});

test('contact lists combine the linked contact, owner, date, and archive filters', async () => {
    const contactId = new ObjectId();
    await listRecordings(actor, new URLSearchParams({ contactId: contactId.toString(), archiveState: 'all', endDate: '2026-11-01' }));
    assert.deepEqual(state.filter, {
        authSubject: 'synthetic-owner', contactId, recordedAt: { $lte: new Date('2026-11-01T23:59:59.999Z') },
    });
    state.queries = 0;
    for (const invalid of ['', 'not-an-object-id']) {
        await assert.rejects(listRecordings(actor, new URLSearchParams({ contactId: invalid })),
            (error: unknown) => error instanceof ApiError && error.code === 'invalid_query');
    }
    assert.equal(state.queries, 0);
});

test('detail and batch status expose the new queue state and retain earlier transcript availability', async () => {
    const date = new Date(), _id = new ObjectId();
    const recording = { _id, updatedAt: date, createdAt: date, recordedAt: date, transcriptionStatus: 'failed',
        transcriptionQueuedJobId: 'manual:fixture', fullTranscript: [], processingStatus: { stage: 'transcription', state: 'failed', code: 'provider_rejected' } } as unknown as Recording;
    const detail = recordingResponse(recording, true);
    assert.equal(detail.transcriptionStatus, 'pending');
    assert.equal(detail.processingStatus?.code, 'queued');
    assert.equal(detail.processingProgress.transcriptAvailable, true);
    state.rows = [{ ...recording, fullTranscript: undefined, hasTranscript: true }];
    const batch = await readRecordingStatusBatch(actor, { recordingIds: [_id.toHexString()] });
    const row = batch.recordings[0];
    assert.ok(row.found);
    assert.equal(row.transcriptionStatus, detail.transcriptionStatus);
    assert.deepEqual(row.processingProgress, detail.processingProgress);
    assert.deepEqual(row.processingStatus, detail.processingStatus);
    assert.equal((state.pipeline[1].$project as Record<string, unknown>).transcriptionQueuedJobId, 1);
});
