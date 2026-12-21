import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId } from 'mongodb';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { createTranscriptionReceipt, settleCanonicalTranscription } from '@/lib/billing-runtime/transcription-receipt';
import { confirmUndeliveredProcessing, needsProviderReconciliation } from './review';
import { settleQueuedTranscription } from '@/lib/integrations/jobs';
import { acquireRecordingProcessingLease, readProcessingCoordinator, releaseProcessingSlot, releaseRecordingProcessingLease, reserveProcessingSlot } from '@/lib/processing-coordinator';
import type { Recording } from '@/lib/db/types';

const review = { jobId: 'synthetic-review', attemptId: 'synthetic-attempt' };
function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb(), id = new ObjectId();
    memory.collection('users').values.push({ ...userFixture({ transcriptionAllocation: 15, transcriptionUsed: 0 }) });
    const row: Record<string, unknown> = { _id: id, authSubject: 'owner', transcriptionJobId: review.jobId,
        transcriptionAttemptId: review.attemptId, processingLease: { ...review, kind: 'processing', reviewAt: new Date() } };
    const job: Record<string, unknown> = { _id: review.jobId, attemptId: review.attemptId, owner: 'owner',
        recordingId: id.toHexString(), state: 'needs_review', processingStatus: { stage: 'transcription', providerOutcome: 'unknown' } };
    memory.collection('recordings').values.push(row);
    memory.collection('integration_jobs').values.push(job);
    const hold = (attemptId: string) => createTranscriptionReceipt(memory.user(), id.toHexString(), attemptId, 'soniox', undefined, 15, 500, db);
    return { db, row, job, hold, memory };
}

for (const code of ['transcript_envelope_exceeded', 'empty_transcript']) test(`${code} returns async capacity but keeps the exact audio hold reviewable until confirmed`, async () => {
    const { db, row, job, hold, memory } = fixture();
    const recordingId = String(row._id);
    delete row.processingLease;
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId, ...review, asyncProvider: 'soniox' });
    assert.ok(slot);
    assert.equal(await acquireRecordingProcessingLease(db, 'owner', recordingId, slot), true);
    await releaseProcessingSlot(db, slot);
    job.state = 'submitted';
    const receipt = await hold(review.attemptId);
    Object.assign(row, { transcriptionReceipt: receipt, transcriptionStatus: 'failed',
        processingStatus: { stage: 'transcription', state: 'needs_review', code, providerOutcome: 'responded', retryAction: 'contact_admin' } });
    await settleQueuedTranscription('owner', recordingId, review, db);
    assert.equal(job.state, 'needs_review');
    assert.ok((row as unknown as Recording).processingLease?.reviewAt instanceof Date);
    const coordinator = await readProcessingCoordinator(db);
    assert.equal(coordinator.slots.length + coordinator.waits.length, 0);
    assert.equal(memory.user().transcriptionUsed, 0);
    await assert.rejects(hold('premature'), /quota is exhausted/);
    await confirmUndeliveredProcessing(db, review);
    await releaseRecordingProcessingLease(db, 'owner', recordingId, review);
    assert.equal(job.state, 'failed');
    assert.equal((job.processingStatus as { retryAction: string }).retryAction, 'retry_transcription');
    assert.equal(row.transcriptionAttemptId, undefined);
    assert.equal(row.processingLease, undefined);
    await assert.rejects(settleCanonicalTranscription('owner', receipt, db), /reservation is unavailable/);
    const replacement = await hold('retry');
    await settleCanonicalTranscription('owner', replacement, db);
    assert.equal(memory.user().transcriptionUsed, 15);
});

test('verified non-delivery releases exactly the old audio hold and fences late delivery', async () => {
    const { db, row, job, hold, memory } = fixture();
    const receipt = await hold(review.attemptId);
    row.transcriptionReceipt = receipt;
    assert.equal(needsProviderReconciliation(row as unknown as Recording, review), true);
    await confirmUndeliveredProcessing(db, { ...review, attemptId: 'stale' });
    await assert.rejects(hold('blocked'), /quota is exhausted/);
    await confirmUndeliveredProcessing(db, review);
    await confirmUndeliveredProcessing(db, review);
    assert.equal(job.state, 'failed');
    assert.equal(row.transcriptionAttemptId, undefined);
    await assert.rejects(settleCanonicalTranscription('owner', receipt, db), /reservation is unavailable/);
    const next = await hold('replacement');
    await settleCanonicalTranscription('owner', next, db);
    assert.equal(memory.user().transcriptionUsed, 15);
});

test('a result accepted during a review preserves its delivery and settles only once', async () => {
    const { db, row, job, hold, memory } = fixture();
    const receipt = await hold(review.attemptId);
    row.transcriptionReceipt = { ...receipt, readyAt: new Date() };
    row.transcriptionResultAttemptId = review.attemptId;
    row.transcriptionEnrichmentPending = true;
    await assert.rejects(confirmUndeliveredProcessing(db, review), /review changed/);
    assert.equal(job.state, 'needs_review');
    await settleCanonicalTranscription('owner', receipt, db);
    await settleCanonicalTranscription('owner', receipt, db);
    assert.equal(memory.user().transcriptionUsed, 15);
});

for (const search of [false, true]) test('verified failure preserves completed checkpoints and budgets for ' + (search ? 'indexing' : 'summary'), async () => {
    const { db, row, job } = fixture();
    const checkpoints = { saved: { state: 'completed', result: 'synthetic', attempts: 1 },
        lost: { state: search ? 'started' : 'unknown', request: { step: search ? 'embedding' : 'summary' }, attempts: 1 } };
    row.transcriptionStatus = search ? 'completed' : 'failed';
    if (search) {
        job.kind = 'search_index';
        row.searchIndexWork = { id: 'generation', checkpoints };
    } else Object.assign(row, { aiWorkCheckpoints: checkpoints, transcriptionEnrichmentPending: true });
    await confirmUndeliveredProcessing(db, review);
    const after = (search ? (row.searchIndexWork as { checkpoints: typeof checkpoints }).checkpoints : row.aiWorkCheckpoints) as typeof checkpoints;
    assert.deepEqual(after.saved, checkpoints.saved);
    assert.deepEqual(after.lost, { ...checkpoints.lost, state: 'failed' });
    assert.equal(job.state, 'failed');
    assert.equal(row.transcriptionStatus, search ? 'completed' : 'failed');
    assert.equal((job.processingStatus as { retryAction: string }).retryAction, 'resume_enrichment');
});
