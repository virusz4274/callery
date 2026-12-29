import { randomUUID } from 'node:crypto';
import { ObjectId, MongoServerError, type Collection, type Db, type Filter } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { Recording, User } from '@/lib/db/types';
import { billingEnabled, transcriptionProvider } from '@/lib/config';
import { automaticTranscriptionProvider } from '@/lib/transcription/long-recordings';
import { validateTranscriptionRequest, executeTranscription, type ManualTranscriptionOptions, type TranscriptionExecution } from '@/lib/transcription/manual';
import type { TranscriptionBatch } from '@/lib/transcription/batch-types';
import { needsProviderReconciliation } from '@/lib/transcription/review';
import { getTeamSettings } from '@/lib/team-policy';
import { IntegrationCollections, integrationDb } from './database';
import { ApiError, fingerprint } from './contracts';
import { recordingWebhookOutcome, type RecordingWebhookEvent } from './recording-webhook-events';
import { enrichmentNeedsResume, processingFailure, requiresTranscriptReview, type ProcessingStatus } from '@/lib/transcription/processing-errors';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { asynchronousTranscriptionProvider } from '@/lib/transcription/provider-dispatch';
import { readProviderCooldowns, recordProviderCooldown } from '@/lib/transcription/provider-cooldowns';
import { logger } from '@/lib/logger';
import { workerBindings } from '@/lib/worker-bindings';
import { acquireRecordingMutationLease, acquireRecordingProcessingLease, claimExpiredProcessingSlot, markProviderWait, ownsProcessingSlot, parkProcessingReview, providerHasCapacity, quarantineProcessingSlot, quarantineUnsubmittedAudio, readProcessingCoordinator,
    releaseProcessingSlot, releaseRecordingMutationLease, releaseRecordingProcessingLease, renewProcessingSlot, reserveProcessingSlot, settleProviderWait,
    PROCESSING_LEASE_MS, type ProcessingSlot } from '@/lib/processing-coordinator';

export interface IngestionJob {
    _id: string; owner: string; recordingId: string; options: ManualTranscriptionOptions; automatic: boolean;
    state: 'pending' | 'running' | 'submitted' | 'completed' | 'failed' | 'needs_review';
    createdAt: Date; leaseUntil: Date; leaseOwner?: string; error?: string;
    batchId?: string; attemptId?: string;
    batchRetryToken?: string;
    retranscribe?: boolean;
    explicitlyRequested?: boolean;
    startedAt?: Date;
    firstStartedAt?: Date;
    readyAt?: Date;
    slotId?: number;
    /** An already accepted provider result may finish when its batch is paused. */
    enrichmentContinuation?: boolean;
    submittedAt?: Date;
    nextProviderCheckAt?: Date;
    processingStatus?: ProcessingStatus;
    kind?: 'search_index' | 'enrichment';
    searchProfileId?: string;
    searchTranscriptRevision?: string;
    webhookEvents?: RecordingWebhookEvent[];
    attemptHistory?: { attemptId?: string; state: IngestionJob['state']; error?: string; processingStatus?: ProcessingStatus; startedAt?: Date; submittedAt?: Date; archivedAt: Date }[];
}
const BATCH_MATERIALIZATION_LIMIT = 16;
const ACTIVE_TRANSCRIPTION_STATES: IngestionJob['state'][] = ['pending', 'running', 'submitted'];
function transcriptionSource(job: IngestionJob) {
    return job.automatic && !job.explicitlyRequested && !job.batchId && !job.kind ? 'automatic' : 'requested';
}
export const batchJobId = (batchId: string, recordingId: string) => `batch:${batchId}:${recordingId}`;

function archiveAttempt(job: IngestionJob) {
    if ((job.attemptHistory?.length || 0) >= 32) throw new ApiError(409, 'processing_review_required', 'The processing retry history is full. Contact your administrator before starting another attempt.');
    return [...(job.attemptHistory || []), { attemptId: job.attemptId, state: job.state, error: job.error,
        processingStatus: job.processingStatus, startedAt: job.startedAt, submittedAt: job.submittedAt, archivedAt: new Date() }];
}

/** A queued journal is visible before the dispatcher starts a provider. Keep
 * failure evidence intact; the response converter projects this marker. */
async function markQueuedRecording(db: Db, job: IngestionJob) {
    if (job.kind === 'search_index' || job.state !== 'pending') return;
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
    if (!recording || recording.transcriptionStatus === 'processing' || recording.transcriptionQueuedJobId === job._id ||
        (recording.transcriptionStatus === 'completed' && !job.retranscribe && !recording.transcriptionEnrichmentPending)) return;
    if (!await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: job._id, owner: job.owner, state: 'pending' })) return;
    await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: recording._id, authSubject: job.owner,
        transcriptionStatus: recording.transcriptionStatus, updatedAt: recording.updatedAt }, {
        $set: { transcriptionQueuedJobId: job._id, updatedAt: new Date() },
    });
}

async function clearQueuedRecording(db: Db, job: IngestionJob, failure?: { status: ProcessingStatus; message: string }) {
    if (job.kind === 'search_index') return;
    const current = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: job._id, owner: job.owner });
    if (job.attemptId && current && current.attemptId !== job.attemptId) return;
    const filter = { _id: new ObjectId(job.recordingId), authSubject: job.owner, transcriptionQueuedJobId: job._id };
    if (failure) await db.collection<Recording>(Collections.RECORDINGS).updateOne({ ...filter,
        $or: [{ transcriptionStatus: { $nin: ['completed', 'processing'] } },
            ...(job.retranscribe ? [{ transcriptionStatus: 'completed' as const }] : []),
            ...(job.attemptId ? [{ transcriptionStatus: 'processing' as const, transcriptionJobId: job._id, transcriptionAttemptId: job.attemptId }] : [])],
    }, {
        $set: { transcriptionStatus: 'failed', transcriptionError: failure.message, processingStatus: failure.status, updatedAt: new Date() },
    });
    await db.collection<Recording>(Collections.RECORDINGS).updateOne(filter, { $unset: { transcriptionQueuedJobId: '' } });
    const next = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: job._id, owner: job.owner, state: 'pending' });
    if (next) await markQueuedRecording(db, next);
}

/** Repair a crash between the queue journal and its recording presentation. */
async function repairQueuedRecordingMarkers(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    for await (const job of jobs.find({ state: 'pending', kind: { $ne: 'search_index' } }).limit(100)) await markQueuedRecording(db, job);
    for await (const recording of db.collection<Recording>(Collections.RECORDINGS).find({ transcriptionQueuedJobId: { $type: 'string' } }).limit(100)) {
        const job = await jobs.findOne({ _id: recording.transcriptionQueuedJobId, owner: recording.authSubject, recordingId: recording._id.toString() });
        if (job && ACTIVE_TRANSCRIPTION_STATES.includes(job.state)) continue;
        if (job) await clearQueuedRecording(db, job, ['failed', 'needs_review'].includes(job.state) ? {
            status: job.processingStatus || processingFailure(new Error(job.error || 'Processing stopped.'), recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', job.state === 'needs_review' ? 'unknown' : 'not_started'),
            message: job.error || 'Processing stopped. Review this recording before retrying.',
        } : undefined);
        else await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: recording._id, transcriptionQueuedJobId: recording.transcriptionQueuedJobId }, { $unset: { transcriptionQueuedJobId: '' } });
    }
}

/** Older timeout recovery could settle the journal while leaving the failed
 * recording's presentation running after its slot and queue marker were gone. */
async function repairTerminalRecordingStatuses(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    for await (const recording of recordings.find({ transcriptionStatus: 'failed', 'processingStatus.state': 'running',
        transcriptionQueuedJobId: { $exists: false } }).limit(100)) {
        if (!recording.transcriptionJobId || !recording.transcriptionAttemptId) continue;
        const identity = { owner: recording.authSubject, recordingId: recording._id.toString(), kind: { $ne: 'search_index' as const } };
        const job = await jobs.findOne({ ...identity, _id: recording.transcriptionJobId, attemptId: recording.transcriptionAttemptId,
            state: { $in: ['failed', 'needs_review'] } });
        const status = job?.processingStatus;
        if (!status || !['failed', 'blocked', 'needs_review'].includes(status.state)
            || !['transcription', 'summary', 'transliteration', 'embedding'].includes(status.stage)) continue;
        if (await jobs.findOne({ ...identity, state: { $in: ACTIVE_TRANSCRIPTION_STATES } })) continue;
        await recordings.updateOne({ _id: recording._id, authSubject: recording.authSubject,
            transcriptionJobId: recording.transcriptionJobId, transcriptionAttemptId: recording.transcriptionAttemptId,
            transcriptionStatus: 'failed', 'processingStatus.state': 'running', transcriptionQueuedJobId: { $exists: false },
            updatedAt: recording.updatedAt }, { $set: { processingStatus: status, updatedAt: new Date() } });
    }
}

export async function enqueueTranscription(owner: string, recordingId: string, options: ManualTranscriptionOptions, id: string, automatic = false, database?: Db, batchId?: string, retranscribe = false) {
    const db = database || await integrationDb();
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const now = new Date();
    let job: IngestionJob | null;
    try {
        job = await jobs.findOneAndUpdate({ _id: id }, { $setOnInsert: {
            owner, recordingId, options, automatic, state: 'pending', createdAt: now, readyAt: now, leaseUntil: new Date(0), ...(batchId ? { batchId } : {}), ...(retranscribe ? { retranscribe } : {}),
        } }, { upsert: true, returnDocument: 'after' });
    } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
        job = await jobs.findOne({ _id: id });
    }
    if (!job || job.owner !== owner || job.recordingId !== recordingId || job.automatic !== automatic || job.batchId !== batchId || fingerprint(job.options) !== fingerprint(options)) {
        throw new ApiError(409, 'transcription_conflict', 'A transcription with different options is already queued.');
    }
    await markQueuedRecording(db, job);
    return { jobId: id, recordingId, state: 'queued' as const };
}

/** Explicit search-only work shares the dispatcher, never the ASR journal or
 * recording processing state. A changed transcript receives a new identity. */
export async function enqueueSearchIndex(owner: string, recordingId: string, profileId: string, database?: Db, acknowledgeProviderOutcome = false, expectedRevision?: string) {
    if (!ObjectId.isValid(recordingId) || !profileId) throw new ApiError(400, 'invalid_search_index_request', 'Choose a recording and an embedding profile.');
    const db = database || await integrationDb();
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(recordingId), authSubject: owner });
    if (!recording?.fullTranscript?.length) throw new ApiError(409, 'transcript_required', 'A saved transcript is required to build its search index.');
    const revision = transcriptRevision(recording.fullTranscript);
    if (expectedRevision && expectedRevision !== revision) throw new ApiError(409, 'transcript_changed', 'The transcript changed. Reload before starting indexing.');
    const id = `search-index:${recordingId}:${profileId}:${revision}`;
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    let job: IngestionJob | null;
    try {
        job = await jobs.findOneAndUpdate({ _id: id }, { $setOnInsert: {
            owner, recordingId, options: {}, automatic: false, kind: 'search_index', searchProfileId: profileId, searchTranscriptRevision: revision,
            state: 'pending', createdAt: new Date(), leaseUntil: new Date(0),
        } }, { upsert: true, returnDocument: 'after' });
    } catch (error) {
        if (!(error instanceof MongoServerError) || error.code !== 11000) throw error;
        job = await jobs.findOne({ _id: id });
    }
    if (!job || job.owner !== owner || job.recordingId !== recordingId || job.kind !== 'search_index' || job.searchProfileId !== profileId || job.searchTranscriptRevision !== revision) {
        throw new ApiError(409, 'search_index_conflict', 'This search index request has changed. Refresh before retrying.');
    }
    if (job.state === 'completed' && recording.searchIndex?.state === 'ready' && recording.searchIndex.profileId === profileId
        && recording.searchIndex.transcriptRevision === revision) return { jobId: id, recordingId, state: 'completed' as const };
    if (['pending', 'running', 'submitted'].includes(job.state)) return { jobId: id, recordingId, state: 'queued' as const };
    if ((job.state === 'needs_review' || job.processingStatus?.providerOutcome === 'unknown')
        && (!acknowledgeProviderOutcome || needsProviderReconciliation(recording, job))) {
        return { jobId: id, recordingId, state: 'needs_review' as const, error: job.error, processingStatus: job.processingStatus };
    }
    if (acknowledgeProviderOutcome && job.attemptId) {
        await releaseProcessingSlot(db, { jobId: job._id, attemptId: job.attemptId }, true);
        await releaseRecordingProcessingLease(db, owner, recordingId, { jobId: job._id, attemptId: job.attemptId });
    }
    const changed = await jobs.updateOne({ _id: id, owner, state: job.state,
        ...(job.attemptId ? { attemptId: job.attemptId } : { attemptId: { $exists: false } }) }, {
        $set: { state: 'pending', leaseUntil: new Date(0), attemptHistory: archiveAttempt(job) },
        $unset: { attemptId: '', leaseOwner: '', error: '', processingStatus: '', startedAt: '', submittedAt: '' },
    });
    if (!changed.matchedCount) throw new ApiError(409, 'search_index_conflict', 'This search index job changed. Refresh before retrying.');
    return { jobId: id, recordingId, state: 'queued' as const };
}

/** Explicit corrected-source AI work has its own operation, never another audio receipt. */
export async function enqueueTranscriptRefresh(owner: string, recordingId: string, revision: string,
    steps: { summary?: boolean; transliteration?: boolean; embedding?: boolean }, operationId = `correction:${randomUUID()}`, database?: Db) {
    if (!Object.values(steps).some(value => value === true) || Object.keys(steps).some(key => !['summary', 'transliteration', 'embedding'].includes(key)) ||
        Object.values(steps).some(value => typeof value !== 'boolean') || !operationId || operationId.length > 200) throw new ApiError(400, 'invalid_refresh', 'Choose the AI outputs to refresh.');
    const db = database || await integrationDb(), token = await acquireRecordingMutationLease(owner, recordingId, revision, db);
    const id = `transcript-refresh:${recordingId}:${operationId}`;
    try {
        const rows = db.collection<Recording>(Collections.RECORDINGS);
        const recording = await rows.findOne({ _id: new ObjectId(recordingId), authSubject: owner, 'processingLease.token': token });
        if (!recording?.fullTranscript || transcriptRevision(recording.fullTranscript) !== revision) throw new Error('The corrected transcript changed. Reload before refreshing.');
        await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: id }, { $setOnInsert: {
            owner, recordingId, options: {}, automatic: false, kind: 'enrichment', state: 'pending', createdAt: new Date(), readyAt: new Date(), leaseUntil: new Date(0),
        } }, { upsert: true });
        const updated = await rows.updateOne({ _id: recording._id, authSubject: owner, 'processingLease.token': token, 'processingLease.until': { $gt: new Date() }, fullTranscript: recording.fullTranscript }, { $set: {
            transcriptRefresh: { id: operationId, transcriptRevision: revision, steps }, aiWorkPlan: null, aiWorkCheckpoints: {}, transcriptionEnrichmentSteps: {},
            transcriptionEnrichmentPending: true, transcriptionStatus: 'pending', transcriptionQueuedJobId: id,
            processingStatus: { stage: steps.summary ? 'summary' : steps.transliteration ? 'transliteration' : 'embedding', state: 'blocked', code: 'enrichment_queued', providerOutcome: 'not_started', retryAction: 'none' }, updatedAt: new Date(),
        } });
        if (!updated.matchedCount) throw new Error('The corrected transcript changed. Reload before refreshing.');
        return { jobId: id, recordingId, state: 'queued' as const };
    } catch (error) {
        await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: id, owner, state: 'pending' }, { $set: { state: 'failed', error: 'The transcript refresh could not be prepared. Request it again.' } });
        throw error;
    } finally { await releaseRecordingMutationLease(owner, recordingId, token, db); }
}

/** Resume only the saved correction operation. Keep its checkpoints and original audio receipt. */
export async function resumeTranscriptRefresh(owner: string, recordingId: string, revision: string, db: Db) {
    const rows = db.collection<Recording>(Collections.RECORDINGS);
    const recording = await rows.findOne({ _id: new ObjectId(recordingId), authSubject: owner, transcriptionStatus: 'failed',
        transcriptionEnrichmentPending: true, 'transcriptRefresh.transcriptRevision': revision, transcriptionQueuedJobId: { $exists: false } });
    if (!recording?.fullTranscript || !recording.transcriptRefresh || transcriptRevision(recording.fullTranscript) !== revision
        || !enrichmentNeedsResume(recording.processingStatus)) throw new Error('The saved AI refresh changed. Reload the transcript before resuming.');
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const id = `transcript-refresh:${recording._id}:${recording.transcriptRefresh.id}`;
    const job = await jobs.findOne({ _id: id, owner, recordingId, state: 'failed', kind: 'enrichment', batchId: { $exists: false } });
    if (!job || !enrichmentNeedsResume(job.processingStatus) || job.processingStatus?.providerOutcome === 'unknown'
        || needsProviderReconciliation(recording, job)) throw new Error('Review the previous AI refresh before resuming.');
    const pending = await jobs.findOneAndUpdate({ _id: id, owner, state: 'failed',
        attemptId: job.attemptId ?? { $exists: false } }, {
        $set: { state: 'pending', readyAt: new Date(), leaseUntil: new Date(0), attemptHistory: archiveAttempt(job) },
        $unset: { leaseOwner: '', error: '', processingStatus: '', startedAt: '', submittedAt: '' },
    }, { returnDocument: 'after' });
    if (!pending) throw new Error('The saved AI refresh changed. Reload the transcript before resuming.');
    await markQueuedRecording(db, pending);
}

export async function requestTranscription(owner: string, recording: Recording, options: ManualTranscriptionOptions, allowRetranscription = false) {
    if (recording.bulkImportId) throw new ApiError(409, 'batch_approval_required', 'This recording is waiting in Transcription. Start its batch there.');
    if (recording.transcriptionStatus === 'processing' || (!allowRetranscription && recording.transcriptionStatus === 'completed')) {
        throw new ApiError(409, 'transcription_conflict', 'Recording is processing or already transcribed.');
    }
    const db = await integrationDb();
    try { await validateTranscriptionRequest(owner, recording._id.toString(), options); }
    catch (error) { throw new ApiError(403, 'transcription_blocked', error instanceof Error ? error.message : 'Transcription is unavailable.'); }
    const uncertainJobs = await db.collection<IngestionJob>(IntegrationCollections.jobs).find({ owner, recordingId: recording._id.toString(), state: 'needs_review', kind: { $ne: 'search_index' } }).toArray();
    if (uncertainJobs.some(job => needsProviderReconciliation(recording, job)
        || job.processingStatus && ['contact_admin', 'none'].includes(job.processingStatus.retryAction || ''))) {
        throw new ApiError(409, 'processing_review_required', 'This processing result needs administrator review before it can resume.');
    }
    if (uncertainJobs.length && !options.acknowledgeProviderOutcome) throw new ApiError(409, 'transcription_review_required', 'The provider outcome is uncertain. Review it before requesting another transcription.');
    if (options.acknowledgeProviderOutcome) for (const reviewed of uncertainJobs) if (reviewed.attemptId) {
        await releaseProcessingSlot(db, { jobId: reviewed._id, attemptId: reviewed.attemptId }, true);
        await releaseRecordingProcessingLease(db, owner, recording._id.toString(), { jobId: reviewed._id, attemptId: reviewed.attemptId });
    }
    const id = `manual:${recording._id}`;
    const active = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ owner, recordingId: recording._id.toString(), state: { $in: ACTIVE_TRANSCRIPTION_STATES }, kind: { $ne: 'search_index' } });
    if (active) {
        if (fingerprint(active.options) !== fingerprint(options)) throw new ApiError(409, 'transcription_conflict', 'This recording already has queued transcription work.');
        if (active.automatic && !active.explicitlyRequested) {
            // Keep the stable upload job ID for finalization retries, but give an
            // explicit request its own approval independent of future preferences.
            const approved = await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({
                _id: active._id, owner, state: 'pending', automatic: true,
            }, { $set: { explicitlyRequested: true } });
            if (!approved.matchedCount) throw new ApiError(409, 'transcription_conflict', 'Automatic processing has already started. Refresh its status.');
        }
        await markQueuedRecording(db, active);
        return { jobId: active._id, recordingId: recording._id.toString(), state: 'queued' as const };
    }
    const existing = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: id, owner, recordingId: recording._id.toString() });
    if (existing && ACTIVE_TRANSCRIPTION_STATES.includes(existing.state)) {
        if (fingerprint(existing.options) !== fingerprint(options)) throw new ApiError(409, 'transcription_conflict', 'A transcription with different options is already queued.');
        await markQueuedRecording(db, existing);
        return { jobId: id, recordingId: recording._id.toString(), state: 'queued' as const };
    }
    if (existing?.state === 'needs_review' && !options.acknowledgeProviderOutcome) throw new ApiError(409, 'transcription_review_required', 'The provider outcome is uncertain. Review it before requesting another transcription.');
    if (existing) {
        const result = await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: id, owner,
            state: existing.state, ...(existing.attemptId ? { attemptId: existing.attemptId } : { attemptId: { $exists: false } }) }, {
            $set: { state: 'pending', options, readyAt: new Date(), leaseUntil: new Date(0), attemptHistory: archiveAttempt(existing),
                retranscribe: recording.transcriptionStatus === 'completed' },
            $unset: { attemptId: '', leaseOwner: '', error: '', processingStatus: '', startedAt: '', submittedAt: '' },
        });
        if (!result.matchedCount) throw new ApiError(409, 'transcription_conflict', 'This processing job changed. Refresh before retrying.');
    }
    for (const uncertain of uncertainJobs) if (uncertain._id !== id) await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: uncertain._id,
        owner, state: 'needs_review', ...(uncertain.attemptId ? { attemptId: uncertain.attemptId } : {}) }, { $set: { state: 'failed' } });
    return enqueueTranscription(owner, recording._id.toString(), options, id, false, db, undefined, recording.transcriptionStatus === 'completed');
}

/** The dispatcher identity is never supplied by a public API or a Server Action. */
export async function isTranscriptionExecutionAuthorized(owner: string, recording: Recording, execution: TranscriptionExecution) {
    const db = await integrationDb();
    const job = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({
        _id: execution.jobId, owner, recordingId: recording._id.toString(), state: 'running', attemptId: execution.attemptId,
    });
    if (!job || !await ownsProcessingSlot(db, execution)) return false;
    if (job.kind === 'enrichment') {
        if (!recording.transcriptionEnrichmentPending || !recording.transcriptRefresh || !recording.fullTranscript || job.batchId) return false;
        return job._id === `transcript-refresh:${recording._id}:${recording.transcriptRefresh.id}`
            && recording.transcriptRefresh.transcriptRevision === transcriptRevision(recording.fullTranscript);
    }
    if (!recording.bulkImportId) return !job.batchId;
    if (job.batchId && !recording.transcriptionEnrichmentPending && await batchHasFailures(db, job.batchId)) return false;
    return Boolean(job.batchId && recording.transcriptionBatchId === job.batchId && await db.collection<TranscriptionBatch>('transcription_batches').findOne({
        _id: job.batchId, owner, status: { $in: recording.transcriptionEnrichmentPending && job.enrichmentContinuation ? ['running', 'paused', 'needs_review'] : ['running'] }, recordingIds: recording._id.toString(),
    }));
}

async function releaseSlot(db: Db, job: IngestionJob) {
    if (job.attemptId) await releaseProcessingSlot(db, { jobId: job._id, attemptId: job.attemptId });

}

async function batchHasFailures(db: Db, batchId: string) {
    return Boolean(await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({
        batchId, state: { $in: ['failed', 'needs_review'] },
    }, { projection: { _id: 1 } }));
}

export async function reconcileTranscriptionBatches(db: Db, batchId?: string) {
    const batches = db.collection<TranscriptionBatch>('transcription_batches');
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const statuses: TranscriptionBatch['status'][] = ['running', 'paused', 'needs_review'];
    for await (const batch of batches.find({ ...(batchId ? { _id: batchId } : {}), status: { $in: statuses } })
        .sort({ reconciledAt: 1, _id: 1 }).limit(batchId ? 1 : 20)) {
        const now = new Date();
        const filter = { batchId: batch._id, _id: { $in: batch.recordingIds.map(id => batchJobId(batch._id, id)) } };
        const fence = { _id: batch._id, status: batch.status };
        if (batch.recordingIds.length && await jobs.countDocuments({ ...filter, state: 'completed' }) === batch.recordingIds.length) {
            await batches.updateOne(fence, { $set: { status: 'completed', updatedAt: now, reconciledAt: now } });
        } else if (batch.status !== 'needs_review' && await jobs.findOne({ ...filter, state: { $in: ['failed', 'needs_review'] } })) {
            await batches.updateOne(fence, { $set: { status: 'needs_review', updatedAt: now, reconciledAt: now, pauseRequested: batch.status === 'paused' || Boolean(batch.pauseRequested),
                error: 'Processing stopped. Review the failed recordings before retrying.' } });
        } else {
            await batches.updateOne(fence, { $set: { reconciledAt: now } });
        }
    }
}

/** Keep the exact receipt reviewable before returning worker and provider capacity. */
async function parkUndeliverableTranscript(db: Db, execution: TranscriptionExecution & { owner: string; recordingId: string }) {
    if (!await parkProcessingReview(db, execution)) return false;
    await releaseProcessingSlot(db, execution, true);
    return true;
}

/** Async callbacks settle only their own attempt, never a newer job's slot. */
export async function settleQueuedTranscription(owner: string, recordingId: string, execution?: TranscriptionExecution, database?: Db) {
    const db = database || await integrationDb();
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(recordingId), authSubject: owner });
    if (!recording || !['completed', 'failed'].includes(recording.transcriptionStatus)) return;
    const jobId = execution?.jobId || recording.transcriptionJobId;
    const attemptId = execution?.attemptId || recording.transcriptionAttemptId;
    if (!jobId || !attemptId || recording.transcriptionJobId !== jobId || recording.transcriptionAttemptId !== attemptId) return;
    const state = recording.transcriptionStatus === 'completed' ? 'completed'
        : recording.processingStatus && recording.processingStatus.state !== 'needs_review'
            && recording.processingStatus.providerOutcome !== 'unknown' ? 'failed' : 'needs_review';
    const job = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOneAndUpdate({
        _id: jobId, owner, recordingId, attemptId, state: { $in: ['running', 'submitted', 'needs_review'] },
    }, { $set: {
        state,
        error: recording.transcriptionStatus === 'completed' ? '' : recording.transcriptionError || 'Provider processing failed. Review before retrying.',
        ...(recording.processingStatus ? { processingStatus: recording.processingStatus } : {}),
        leaseUntil: new Date(0),
    }, $unset: { leaseOwner: '' }, ...recordingWebhookOutcome({ _id: jobId, owner, recordingId, attemptId }, state, recording.updatedAt) }, { returnDocument: 'after' });
    if (job) {
        await clearQueuedRecording(db, job);
        if (job.state === 'needs_review' && requiresTranscriptReview(job.processingStatus)) {
            if (!await parkUndeliverableTranscript(db, { owner, recordingId, jobId, attemptId })) {
                throw new Error('This transcript review no longer owns its recording.');
            }
        } else if (job.state === 'needs_review' && job.processingStatus?.providerOutcome === 'unknown') {
            await releaseSlot(db, job);
        } else {
            await releaseProcessingSlot(db, { jobId, attemptId }, true);
            await releaseRecordingProcessingLease(db, owner, recordingId, { jobId, attemptId });
        }
    }
    if (job?.batchId) await reconcileTranscriptionBatches(db, job.batchId);
}

/** Current callbacks save a result and queue enrichment; they never consume a worker slot. */
export async function assertQueuedWebhookExecution(owner: string, recordingId: string, execution: TranscriptionExecution, database?: Db) {
    const db = database || await integrationDb();
    const job = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: execution.jobId, owner, recordingId });
    if (!job || job.attemptId !== execution.attemptId || job.state === 'completed') {
        throw new Error('This callback no longer owns the transcription slot.');
    }
}

/** Requeue only a validated saved provider result, never the original ASR call. */
export async function queueDeferredTranscriptionCompletion(owner: string, recordingId: string, execution: TranscriptionExecution, database?: Db) {
    const db = database || await integrationDb();
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const markerFilter = { 'transcriptionCompletionPending.jobId': execution.jobId, 'transcriptionCompletionPending.attemptId': execution.attemptId };
    const recording = await recordings.findOne({ _id: new ObjectId(recordingId), authSubject: owner,
        transcriptionResultAttemptId: execution.attemptId, ...markerFilter });
    if (!recording?.fullTranscript || !recording.transcriptionEnrichmentPending) return;
    await settleProviderWait(db, execution);
    const job = await jobs.findOne({ _id: execution.jobId, owner, recordingId });
    if (!job) throw new ApiError(409, 'transcription_review_required', 'The saved result has no matching execution journal.');
    // A worker already claimed this exact saved result. Do not reset its state.
    if (job.attemptId !== execution.attemptId && (job.state === 'completed' || ACTIVE_TRANSCRIPTION_STATES.includes(job.state))) {
        await recordings.updateOne({ _id: recording._id, authSubject: owner, ...markerFilter }, { $unset: { transcriptionCompletionPending: '' } });
        return;
    }
    if (job.attemptId !== execution.attemptId) throw new ApiError(409, 'transcription_review_required', 'A newer execution requires review.');
    if (await ownsProcessingSlot(db, execution)) return;
    // An authoritative result also settles an interrupted submission's held
    // capacity; a new enrichment attempt will receive a different identity.
    await releaseProcessingSlot(db, execution);
    if (job.state !== 'pending') {
        // This archives an already-paid result, not another permitted provider
        // attempt. Preserve the original error even when normal retry history is full.
        const attemptHistory = [...(job.attemptHistory || []), { attemptId: job.attemptId, state: job.state, error: job.error,
            processingStatus: job.processingStatus, startedAt: job.startedAt, submittedAt: job.submittedAt, archivedAt: new Date() }];
        const changed = await jobs.updateOne({ _id: job._id, owner, recordingId, attemptId: job.attemptId, state: job.state }, {
            $set: { state: 'pending', leaseUntil: new Date(0), attemptHistory, readyAt: new Date(), enrichmentContinuation: true },
            $unset: { leaseOwner: '', error: '', processingStatus: '' },
        });
        if (!changed.matchedCount) throw new ApiError(409, 'transcription_conflict', 'The saved completion changed. Retry its handoff.');
    }
    if (job.batchId && !await jobs.countDocuments({ owner, batchId: job.batchId, state: { $in: ['failed', 'needs_review'] } })) {
        const batches = db.collection<TranscriptionBatch>('transcription_batches');
        const batch = await batches.findOne({ _id: job.batchId, owner, status: 'needs_review' });
        if (batch) await batches.updateOne({ _id: job.batchId, owner, status: 'needs_review', updatedAt: batch.updatedAt, retryUpdate: { $exists: false } }, {
            $set: { status: batch.pauseRequested ? 'paused' : 'running', updatedAt: new Date() }, $unset: { error: '' },
        });
    }
    await recordings.updateOne({ _id: recording._id, authSubject: owner, ...markerFilter }, { $unset: { transcriptionCompletionPending: '' } });
    const queued = await jobs.findOne({ _id: job._id, owner, state: 'pending' });
    if (queued) await markQueuedRecording(db, queued);
}

/** Repair a crash after result acceptance or settlement but before queue handoff. */
async function repairDeferredTranscriptionCompletions(db: Db) {
    for await (const recording of db.collection<Recording>(Collections.RECORDINGS).find({ 'transcriptionCompletionPending.jobId': { $type: 'string' } }).limit(100)) {
        if (!recording.transcriptionCompletionPending) continue;
        try { await queueDeferredTranscriptionCompletion(recording.authSubject, recording._id.toHexString(), recording.transcriptionCompletionPending, db); }
        catch (error) { if (!(error instanceof ApiError) || error.status >= 500) throw error; }
    }
}

export async function resetBatchJobsForRetry(owner: string, batchId: string, recordingIds: string[], database?: Db, retry?: TranscriptionBatch['retryUpdate']) {
    const db = database || await integrationDb();
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const unsafe = await jobs.find({ owner, batchId, state: { $in: ['failed', 'needs_review'] } }).toArray();
    const pending = await jobs.find({ owner, batchId, state: 'pending', recordingId: { $in: recordingIds } }).toArray();
    const reviewed = [...unsafe, ...pending];
    if (!reviewed.length || reviewed.length !== new Set(recordingIds).size || reviewed.some(job => !recordingIds.includes(job.recordingId))
        || pending.some(job => !retry || job.batchRetryToken !== retry.token)
        || retry && unsafe.some(job => !retry.members.some(member => member.recordingId === job.recordingId && member.attemptId === job.attemptId))) {
        throw new ApiError(409, 'review_all_failures', 'Review all failed or uncertain recordings in this batch before retrying.');
    }
    for (const job of unsafe) {
        if (job.state !== 'needs_review' && job.processingStatus?.providerOutcome !== 'unknown') continue;
        const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: owner });
        if (recording && needsProviderReconciliation(recording, job)) {
            throw new ApiError(409, 'processing_review_required', 'An administrator must confirm the failed provider request before retrying.');
        }
    }
    const histories = unsafe.map(archiveAttempt);
    for (const [index, job] of unsafe.entries()) {
        await releaseSlot(db, job);
        if (job.attemptId) {
            await settleProviderWait(db, { jobId: job._id, attemptId: job.attemptId });
            await releaseRecordingProcessingLease(db, owner, job.recordingId, { jobId: job._id, attemptId: job.attemptId });
        }
        const result = await jobs.updateOne({ _id: job._id, owner, batchId, state: job.state,
            ...(job.attemptId ? { attemptId: job.attemptId } : { attemptId: { $exists: false } }) }, {
            $set: { state: 'pending', readyAt: new Date(), leaseUntil: new Date(0), attemptHistory: histories[index], ...(retry ? { batchRetryToken: retry.token } : {}) },
            $unset: { attemptId: '', leaseOwner: '', error: '', processingStatus: '', enrichmentContinuation: '' },
        });
        if (!result.matchedCount) throw new ApiError(409, 'transcription_conflict', 'This processing job changed. Refresh before retrying.');
    }
    for (const job of reviewed) {
        await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(job.recordingId), authSubject: owner, transcriptionBatchId: batchId,
            transcriptionStatus: { $nin: ['completed', 'processing'] } }, {
            $set: { transcriptionStatus: 'pending', transcriptionError: '', transcriptionQueuedJobId: job._id, updatedAt: new Date() },
        });
    }
}

/** Recover expired pool leases and detached provider waits. */
async function cancelAudioAdmission(db: Db, slot: ProcessingSlot) {
    const { cancelUnsubmittedAudio } = await import('@/lib/billing-runtime/transcription-receipt');
    await cancelUnsubmittedAudio(slot.owner, slot.recordingId, slot.attemptId, db);
}

async function requeueEnrichmentSlice(db: Db, job: IngestionJob, execution: TranscriptionExecution): Promise<boolean> {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const pending = await jobs.findOneAndUpdate({ _id: job._id, owner: job.owner, attemptId: execution.attemptId,
        state: { $in: ['running', 'pending'] },
    }, { $set: { state: 'pending', readyAt: new Date(), leaseUntil: new Date(0), enrichmentContinuation: true },
        $unset: { leaseOwner: '' },
    }, { returnDocument: 'after' });
    await releaseProcessingSlot(db, execution, true);
    await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution);
    if (pending) await markQueuedRecording(db, pending);
    return Boolean(pending);
}

async function recoverProcessingPool(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const pool = await readProcessingCoordinator(db);
    for (const observed of pool.slots) {
        const expired = observed.state !== 'quarantined' && observed.until <= new Date();
        const slot = expired ? await claimExpiredProcessingSlot(db, observed) : observed;
        if (!slot) continue;
        const execution = { jobId: slot.jobId, attemptId: slot.attemptId, slotId: slot.slotId };
        const interruptedAdmission = slot.state === 'quarantined' && slot.audioAdmissionPhase === 'reserving';
        if (interruptedAdmission) await cancelAudioAdmission(db, slot);
        const job = await jobs.findOne({ _id: slot.jobId, attemptId: slot.attemptId });
        if (!job) {
            if (interruptedAdmission || slot.until <= new Date() && !slot.paidStarted) {
                await releaseProcessingSlot(db, execution, true);
                await releaseRecordingProcessingLease(db, slot.owner, slot.recordingId, execution);
            } else if (slot.until <= new Date() && slot.paidStarted) {
                if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
                else if (await parkProcessingReview(db, slot)) await releaseProcessingSlot(db, execution);
            }
            continue;
        }
        const recording = await recordings.findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
        // A checkpointed search slice can stop after publishing the handoff
        // but before releasing either lease. The journal still owns this exact attempt.
        if (job.state === 'pending' && job.kind === 'search_index'
            || ['completed', 'failed'].includes(job.state) && job.processingStatus?.providerOutcome !== 'unknown') {
            await releaseProcessingSlot(db, execution, true);
            await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution);
            continue;
        }
        if (job.state === 'needs_review' && requiresTranscriptReview(job.processingStatus) && await parkUndeliverableTranscript(db, slot)) continue;
        if (job.state === 'needs_review' || job.state === 'failed') {
            if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
            else if (await parkProcessingReview(db, slot)) await releaseProcessingSlot(db, execution);
            continue;
        }
        if (!interruptedAdmission && slot.until > new Date()) continue;
        if (!interruptedAdmission && job.kind !== 'search_index' && recording?.transcriptionJobId === job._id
            && recording.transcriptionAttemptId === slot.attemptId
            && (recording.transcriptionStatus === 'completed' && !recording.transcriptionEnrichmentPending
                || recording.transcriptionStatus === 'failed' && recording.processingStatus
                && ['responded', 'not_started'].includes(recording.processingStatus.providerOutcome ?? '')
                && ['failed', 'blocked'].includes(recording.processingStatus.state))) {
            await settleQueuedTranscription(job.owner, job.recordingId, execution, db);
            continue;
        }
        if (recording?.transcriptionCompletionPending?.attemptId === slot.attemptId) {
            await releaseProcessingSlot(db, execution);
            await settleProviderWait(db, execution);
            await queueDeferredTranscriptionCompletion(job.owner, job.recordingId, execution, db);
            continue;
        }
        if (recording?.transcriptionAttemptId === slot.attemptId && recording.transcriptionJobId === job._id
            && recording.transcriptionStatus === 'pending' && recording.transcriptionEnrichmentPending
            && recording.processingStatus?.code === 'enrichment_continuation') {
            await requeueEnrichmentSlice(db, job, execution);
            continue;
        }
        if (recording?.externalTranscriptionId && recording.transcriptionAttemptId === slot.attemptId && !recording.transcriptionEnrichmentPending && slot.asyncProvider) {
            const changed = await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, leaseUntil: job.leaseUntil, state: { $in: ['running', 'submitted'] } }, { $set: { state: 'submitted', submittedAt: job.submittedAt || job.startedAt || new Date(), leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
            if (!changed.matchedCount) continue;
            await markProviderWait(db, execution, 'submitted');
            await releaseProcessingSlot(db, execution);
            continue;
        }
        const interruptedSearch = job.kind === 'search_index';
        const work = recording?.searchIndexWork;
        const sameSearchSource = interruptedSearch && recording?.fullTranscript
            && job.searchTranscriptRevision === transcriptRevision(recording.fullTranscript)
            && (!work || work.profile.id === job.searchProfileId && work.transcriptRevision === job.searchTranscriptRevision);
        const safe = interruptedAdmission || !slot.paidStarted || sameSearchSource
            && await import('@/lib/search/reindex').then(module => module.isSearchIndexRetrySafe(work, job.owner, job.recordingId));
        const status: ProcessingStatus = interruptedSearch
            ? { stage: 'embedding', state: safe ? 'blocked' : 'needs_review', code: safe ? 'search_index_interrupted' : 'search_index_review',
                retryAction: safe ? 'resume_enrichment' : 'contact_admin', providerOutcome: safe ? work ? 'responded' : 'not_started' : 'unknown' }
            : safe
                ? { stage: 'transcription', state: 'blocked', code: 'processing_interrupted', retryAction: 'retry_transcription', providerOutcome: 'not_started' }
                : processingFailure(new Error('Processing was interrupted. Review the provider outcome before retrying.'), recording?.transcriptionEnrichmentPending ? 'summary' : 'transcription', 'unknown');
        const message = 'Processing was interrupted. Review its saved progress before retrying.';
        const state = safe ? 'failed' : 'needs_review';
        const changed = await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, leaseUntil: job.leaseUntil, state: { $in: ['running', 'submitted'] } }, {
            $set: { state, processingStatus: status, error: message, leaseUntil: new Date(0) }, $unset: { leaseOwner: '' },
            ...recordingWebhookOutcome(job, state),
        });
        if (!changed.matchedCount) continue;
        if (sameSearchSource && work) {
            await recordings.updateOne({ _id: recording._id, authSubject: job.owner, updatedAt: recording.updatedAt,
                'searchIndexWork.id': work.id, 'searchIndexWork.profile.id': job.searchProfileId,
                'searchIndexWork.transcriptRevision': job.searchTranscriptRevision,
                'searchIndex.state': 'indexing', 'searchIndex.generation': work.id,
                'searchIndex.transcriptRevision': job.searchTranscriptRevision, 'searchIndex.profileId': job.searchProfileId,
            }, { $set: { 'searchIndex.state': 'failed', updatedAt: new Date() } });
        } else if (!interruptedSearch) {
            await recordings.updateOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner, transcriptionJobId: job._id,
                transcriptionAttemptId: slot.attemptId, transcriptionStatus: 'processing',
            }, { $set: { transcriptionStatus: 'failed', processingStatus: status, transcriptionError: message, updatedAt: new Date() } });
        }
        await clearQueuedRecording(db, job, { status, message: 'Processing was interrupted. Review before retrying.' });
        if (safe) { await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); }
        else if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
        else if (await parkProcessingReview(db, slot)) await releaseProcessingSlot(db, execution);
    }
    // A restart after slot release may leave only the recording lock. Require
    // proof from this exact terminal journal and absence from both capacity lists.
    const latest = await readProcessingCoordinator(db);
    for await (const row of recordings.find({
        'processingLease.kind': 'processing', 'processingLease.until': { $lte: new Date() },
        'processingLease.reviewAt': { $exists: false }, transcriptionStatus: { $in: ['completed', 'failed'] },
    }, { projection: { processingLease: 1, authSubject: 1 } }).limit(100)) {
        const lease = row.processingLease;
        if (!lease?.jobId || !lease.attemptId || [...latest.slots, ...latest.waits].some(item =>
            item.jobId === lease.jobId && item.attemptId === lease.attemptId)) continue;
        const id = row._id.toHexString();
        const terminal = await jobs.findOne({ _id: lease.jobId, attemptId: lease.attemptId, owner: row.authSubject, recordingId: id,
            state: { $in: ['completed', 'failed'] } });
        if (terminal && terminal.processingStatus?.providerOutcome !== 'unknown') {
            await releaseRecordingProcessingLease(db, row.authSubject, id, { jobId: lease.jobId, attemptId: lease.attemptId });
        }
    }
    for (const wait of latest.waits) {
        const job = await jobs.findOne({ _id: wait.jobId, attemptId: wait.attemptId });
        if (job?.state === 'completed' || job?.state === 'failed' && job.processingStatus?.providerOutcome !== 'unknown') { await settleProviderWait(db, wait); continue; }
        if (job?.state === 'needs_review' && requiresTranscriptReview(job.processingStatus) && await parkUndeliverableTranscript(db, wait)) continue;
        if (wait.until > new Date()) continue;
        if (wait.state !== 'unknown') {
            const status = processingFailure(new Error('No provider completion arrived within 24 hours. Review before retrying.'), 'transcription', 'unknown');
            await jobs.updateOne({ _id: wait.jobId, attemptId: wait.attemptId, state: { $in: ['running', 'submitted'] } }, {
                $set: { state: 'needs_review', processingStatus: status, error: 'No provider completion arrived within 24 hours.' },
                ...(job ? recordingWebhookOutcome(job, 'needs_review') : {}),
            });
            await recordings.updateOne({ _id: new ObjectId(wait.recordingId), authSubject: wait.owner, transcriptionAttemptId: wait.attemptId, transcriptionStatus: 'processing', transcriptionEnrichmentPending: { $ne: true } }, { $set: { transcriptionStatus: 'failed', processingStatus: status, updatedAt: new Date() } });
            await markProviderWait(db, wait, 'unknown');
        }
        if (await parkProcessingReview(db, wait)) await settleProviderWait(db, wait);
    }
}

async function* pendingOwners(jobs: Collection<IngestionJob>, filter: Filter<IngestionJob>, lastOwner: string | undefined,
    deadline: number, activeOwners: string[]) {
    const ranges = lastOwner ? [{ lower: lastOwner }, { lower: '', upper: lastOwner }] : [{ lower: '' }];
    const passes = activeOwners.length ? [{ $nin: activeOwners }, { $in: activeOwners }] : [{}];
    for (const ownerFilter of passes) {
        for (const range of ranges) {
            let lower = range.lower;
            while (Date.now() < deadline) {
                const row = await jobs.findOne({ ...filter, owner: {
                    ...ownerFilter, $gt: lower, ...(range.upper ? { $lte: range.upper } : {}),
                } }, { sort: { owner: 1 }, projection: { _id: 0, owner: 1 } });
                if (!row) break;
                lower = row.owner;
                yield row.owner;
            }
        }
    }
}

async function* pendingJobGroups(jobs: Collection<IngestionJob>, batches: Collection<TranscriptionBatch>,
    pool: Awaited<ReturnType<typeof readProcessingCoordinator>>, deadline: number) {
    const active = pool.slots.filter(slot => slot.state !== 'quarantined');
    const activeOwners = [...new Set(active.map(slot => slot.owner))];
    const heldRecordings = [...new Set([...pool.slots, ...pool.waits].map(attempt => attempt.recordingId))];
    const plain: Filter<IngestionJob> = { state: 'pending', ...(heldRecordings.length ? { recordingId: { $nin: heldRecordings } } : {}) };
    // Give the final free slot to the other kind of work when both are ready.
    // At capacity one, alternate when there is an eligible job in each kind.
    let preferred: boolean | undefined;
    if (pool.limits.active === 1 && pool.lastDispatchedSearchIndex !== undefined) preferred = !pool.lastDispatchedSearchIndex;
    if (active.length > 0 && active.length === pool.limits.active - 1) {
        if (active.every(slot => slot.searchIndex)) preferred = false;
        if (active.every(slot => !slot.searchIndex)) preferred = true;
    }
    for (const searchIndex of preferred === undefined ? [undefined] : [preferred, !preferred]) {
        const filter: Filter<IngestionJob> = searchIndex === undefined ? plain : {
            ...plain, kind: searchIndex ? 'search_index' : { $ne: 'search_index' },
        };
        for await (const owner of pendingOwners(jobs, filter, pool.lastOwner, deadline, activeOwners)) {
            const paused = searchIndex === true ? [] : await batches.find({ owner, status: { $in: ['paused', 'needs_review'] } },
                { projection: { _id: 1 } }).limit(128).toArray();
            const candidates = jobs.find({ ...filter, owner, ...(paused.length ? {
                $or: [{ enrichmentContinuation: true }, { batchId: { $nin: paused.map(batch => batch._id) } }],
            } : {}) }).sort({ readyAt: 1, createdAt: 1, _id: 1 }).batchSize(24);
            yield { owner, candidates };
        }
    }
}

async function claimPoolJob(db: Db, deadline: number, retry = 0): Promise<{ job: IngestionJob; slot: ProcessingSlot; options: ManualTranscriptionOptions } | undefined> {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const pool = await readProcessingCoordinator(db);
    if (pool.activeCount >= pool.limits.active) return;
    const batches = db.collection<TranscriptionBatch>('transcription_batches');
    const pauseNewAudio = process.env.CALLERY_PAUSE_RECORDING_ADMISSION === 'true';
    const cooldowns = billingEnabled() ? await readProviderCooldowns(db) : undefined;
    let team: Awaited<ReturnType<typeof getTeamSettings>> | undefined;
    for await (const { owner, candidates } of pendingJobGroups(jobs, batches, pool, deadline)) {
        const batchStatuses = new Map<string, TranscriptionBatch['status'] | undefined>();
        let preferences: User['transcriptionSettings'] | undefined;
        for await (const candidate of candidates) {
            if (Date.now() >= deadline) return;
            if (candidate.batchId) {
                if (!batchStatuses.has(candidate.batchId)) {
                    const batch = await batches.findOne({ _id: candidate.batchId, owner }, { projection: { status: 1 } });
                    batchStatuses.set(candidate.batchId, batch?.status);
                }
                const status = batchStatuses.get(candidate.batchId);
                if (status !== 'running' && !(candidate.enrichmentContinuation && (status === 'paused' || status === 'needs_review'))) continue;
            }
            const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(candidate.recordingId), authSubject: owner },
                { projection: { _id: 1, processingLease: 1, transcriptionEnrichmentPending: 1, duration: 1 } });
            if (!recording) {
                await jobs.updateOne({ _id: candidate._id, state: 'pending' }, { $set: { state: 'failed', error: 'Recording unavailable.' } });
                if (candidate.batchId) {
                    batchStatuses.delete(candidate.batchId);
                    await reconcileTranscriptionBatches(db, candidate.batchId);
                }
                continue;
            }
            if (candidate.batchId && !recording.transcriptionEnrichmentPending && await batchHasFailures(db, candidate.batchId)) {
                batchStatuses.delete(candidate.batchId);
                await reconcileTranscriptionBatches(db, candidate.batchId);
                continue;
            }
            if (pauseNewAudio && candidate.kind !== 'search_index' && !recording.transcriptionEnrichmentPending) continue;
            if (recording.processingLease?.kind === 'edit' && recording.processingLease.until > new Date()) continue;
            if (recording.processingLease?.kind === 'processing' && (recording.processingLease.reviewAt
                && !candidate.enrichmentContinuation || recording.processingLease.jobId !== candidate._id
                || recording.processingLease.attemptId !== candidate.attemptId)) continue;
            let options = candidate.options;
            const source = transcriptionSource(candidate);
            if (source === 'automatic' && !recording.transcriptionEnrichmentPending) {
                team ??= await getTeamSettings(db);
                if (!team.enabled) preferences ??= (await db.collection<User>(Collections.USERS).findOne({ authSubject: owner }))?.transcriptionSettings;
                options = { provider: team.enabled ? team.transcriptionProvider : preferences &&
                    automaticTranscriptionProvider(preferences.defaultProvider ?? transcriptionProvider(), preferences, recording.duration, billingEnabled()) };
            }
            if (options.provider && !recording.transcriptionEnrichmentPending && cooldowns?.has(options.provider)) continue;
            const hintedProvider = !recording.transcriptionEnrichmentPending && asynchronousTranscriptionProvider(options.provider, recording.duration);
            if (hintedProvider && !providerHasCapacity(pool.waits, pool.limits, hintedProvider, owner)) continue;
            let provider: string | undefined;
            if (candidate.kind !== 'search_index') {
                try {
                    const checked = await validateTranscriptionRequest(owner, candidate.recordingId, options, source);
                    provider = checked.providerId;
                    options = { ...options, ...(checked.providerId ? { provider: checked.providerId } : {}), ...(checked.model ? { model: checked.model } : {}) };
                } catch (error) {
                    const status = processingFailure(error, recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', 'not_started');
                    await jobs.updateOne({ _id: candidate._id, state: 'pending' }, {
                        $set: { state: 'failed', error: error instanceof Error ? error.message : 'Processing unavailable.', processingStatus: status },
                        ...recordingWebhookOutcome(candidate, 'failed'),
                    });
                    if (candidate.batchId) {
                        batchStatuses.delete(candidate.batchId);
                        await reconcileTranscriptionBatches(db, candidate.batchId);
                    }
                    await clearQueuedRecording(db, candidate, { status, message: error instanceof Error ? error.message : 'Processing unavailable.' });
                    continue;
                }
            }
            if (provider && !recording.transcriptionEnrichmentPending && cooldowns?.has(provider)) continue;
            const asyncProvider = recording.transcriptionEnrichmentPending ? undefined : asynchronousTranscriptionProvider(provider, recording.duration);
            if (asyncProvider && !providerHasCapacity(pool.waits, pool.limits, asyncProvider, owner)) continue;
            const slot = await reserveProcessingSlot(db, { owner, recordingId: candidate.recordingId, jobId: candidate._id,
                attemptId: randomUUID(), asyncProvider, ...(candidate.kind === 'search_index' ? { searchIndex: true } : {}),
                expectedLastDispatch: pool.lastDispatchedAttempt ?? null });
            if (!slot) {
                const latest = await readProcessingCoordinator(db);
                if (latest.activeCount >= latest.limits.active) return;
                if (retry < Math.max(10, pool.limits.active) && latest.lastDispatchedAttempt !== pool.lastDispatchedAttempt) {
                    return claimPoolJob(db, deadline, retry + 1);
                }
                continue;
            }
            const execution = { jobId: candidate._id, attemptId: slot.attemptId, slotId: slot.slotId };
            if (!await acquireRecordingProcessingLease(db, owner, candidate.recordingId, slot, candidate.attemptId)) { await releaseProcessingSlot(db, execution, true); continue; }
            const startedAt = new Date();
            const job = await jobs.findOneAndUpdate({ _id: candidate._id, state: 'pending',
                ...(source === 'automatic' && { explicitlyRequested: { $ne: true } }),
                ...(candidate.attemptId ? { attemptId: candidate.attemptId } : { attemptId: { $exists: false } }) }, {
                $set: { state: 'running', attemptId: slot.attemptId, slotId: slot.slotId, startedAt,
                    firstStartedAt: candidate.firstStartedAt ?? candidate.startedAt ?? startedAt,
                    leaseOwner: slot.token, leaseUntil: slot.until },
                $unset: { nextProviderCheckAt: '', batchRetryToken: '' },
            }, { returnDocument: 'after' });
            if (job) return { job, slot, options };
            await releaseRecordingProcessingLease(db, owner, candidate.recordingId, execution);
            await releaseProcessingSlot(db, execution, true);
        }
    }
}

async function runPoolJob(db: Db, claimed: NonNullable<Awaited<ReturnType<typeof claimPoolJob>>>) {
    const { job, slot, options } = claimed, jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const execution = { jobId: job._id, attemptId: slot.attemptId, slotId: slot.slotId };
    const heartbeat = setInterval(() => { void renewProcessingSlot(db, execution).then(async owned => {
        if (!owned) return;
        await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: 'running' }, { $set: { leaseUntil: new Date(Date.now() + PROCESSING_LEASE_MS) } });
        await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(job.recordingId), 'processingLease.token': slot.token }, { $set: { 'processingLease.until': new Date(Date.now() + PROCESSING_LEASE_MS) } });
    }).catch(() => {}); }, 30_000);
    heartbeat.unref();
    let uncertain = false;
    let failureStatus: ProcessingStatus | undefined;
    try {
        const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: job.owner });
        const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
        if (!user || user.disabled || user.softDelete?.isDeleted || user.teamInvitationPending || !recording) throw new Error('Account or recording unavailable.');
        if (job.batchId && ((!recording.transcriptionEnrichmentPending && await batchHasFailures(db, job.batchId))
            || !await db.collection<TranscriptionBatch>('transcription_batches').findOne({ _id: job.batchId, owner: job.owner,
            status: job.enrichmentContinuation && recording.transcriptionEnrichmentPending ? { $in: ['running', 'paused', 'needs_review'] } : 'running' }))) {
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId }, { $set: { state: 'pending', readyAt: new Date() }, $unset: { leaseOwner: '' } });
            await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return false;
        }
        if (job.automatic && !job.explicitlyRequested && !recording.transcriptionEnrichmentPending) {
            const team = await getTeamSettings(db);
            if (recording.bulkImportId || (team.enabled ? team.transcriptionMode !== 'automatic' : !user.transcriptionSettings.autoTranscribe)) throw new Error('Automatic transcription is disabled for this recording.');
        }
        if (!await renewProcessingSlot(db, execution, true)) throw new Error('This execution lease changed before processing.');
        uncertain = true;
        if (job.kind === 'search_index') {
            if (!job.searchProfileId || !job.searchTranscriptRevision) throw new Error('This search indexing request is incomplete.');
            const { runSearchIndexJob } = await import('@/lib/search/reindex');
            const outcome = await runSearchIndexJob(job.owner, job.recordingId, execution, job.searchProfileId, job.searchTranscriptRevision);
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: 'running' }, { $set: { state: outcome === 'continue' ? 'pending' : 'completed', readyAt: new Date(), leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
            await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return true;
        }
        if (recording.transcriptionStatus === 'completed' && !job.retranscribe && !recording.transcriptionEnrichmentPending) {
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: 'running' }, {
                // This attempt reused an existing result. Only its producer emits the event.
                $set: { state: 'completed' },
            });
            await clearQueuedRecording(db, job); await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return false;
        }
        const result = await executeTranscription(job.owner, job.recordingId, options, execution, transcriptionSource(job));
        if (result.error) {
            if (billingEnabled() && options.provider && result.providerRetryAfterMs) {
                try {
                    await recordProviderCooldown(db, options.provider, result.providerRetryAfterMs);
                    await workerBindings()?.RECORDING_QUEUE?.send({ task: 'recordings' }, { delaySeconds: Math.ceil(result.providerRetryAfterMs / 1000) });
                } catch { logger.warn('[recording-worker] Provider cooldown wake failed; scheduled recovery remains available.'); }
            }
            uncertain = result.providerOutcomeUncertain === true;
            failureStatus = result.processingStatus;
            throw new Error(result.error);
        }
        if (result.continuation) return requeueEnrichmentSlice(db, job, execution);
        await clearQueuedRecording(db, job);
        await settleQueuedTranscription(job.owner, job.recordingId, execution, db);
        const latest = await jobs.findOne({ _id: job._id, attemptId: slot.attemptId });
        if (latest?.state === 'running') {
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: 'running' }, { $set: { state: 'submitted', submittedAt: new Date(), leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
            await markProviderWait(db, execution, 'submitted');
            await releaseProcessingSlot(db, execution);
            const saved = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
            if (saved?.transcriptionCompletionPending?.attemptId === slot.attemptId) {
                await settleProviderWait(db, execution);
                await queueDeferredTranscriptionCompletion(job.owner, job.recordingId, execution, db);
            }
        }
    } catch (error) {
        const message = error instanceof Error ? error.message : 'Processing failed.';
        const status = failureStatus || processingFailure(error, job.kind === 'search_index' ? 'embedding' : 'transcription', uncertain ? 'unknown' : 'not_started');
        if (status.providerOutcome === 'not_started' && job.kind !== 'search_index') {
            // A failed cancellation leaves the fenced slot for the next sweep.
            const unsubmitted = await quarantineUnsubmittedAudio(db, execution);
            if (unsubmitted) await cancelAudioAdmission(db, unsubmitted);
        }
        const state = status.state === 'needs_review' || status.providerOutcome === 'unknown' ? 'needs_review' : 'failed';
        await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: { $in: ['running', 'submitted'] } }, {
            $set: { state, error: message.slice(0, 500), processingStatus: status, leaseUntil: new Date(0) }, $unset: { leaseOwner: '' },
            ...recordingWebhookOutcome(job, state),
        });
        await clearQueuedRecording(db, job, { status, message });
        if (requiresTranscriptReview(status)) {
            if (!await parkUndeliverableTranscript(db, slot)) await quarantineProcessingSlot(db, execution);
        } else if (status.providerOutcome === 'unknown') {
            if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
            else {
                await quarantineProcessingSlot(db, execution);
                if (await parkProcessingReview(db, slot)) await releaseProcessingSlot(db, execution);
            }
        } else { await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); }
    } finally {
        clearInterval(heartbeat);
        if (job.batchId) await reconcileTranscriptionBatches(db, job.batchId);
    }
    return true;
}

export async function repairTranscriptionQueue(database?: Db): Promise<void> {
    const db = database || await integrationDb();
    const { repairTranscriptionBatchReservations } = await import('@/lib/transcription/batches');
    await repairTranscriptionBatchReservations(db);
    await recoverProcessingPool(db);
    await repairQueuedRecordingMarkers(db);
    await repairTerminalRecordingStatuses(db);
    const { repairProcessingNotices } = await import('@/lib/transcription/notifications');
    await repairProcessingNotices(db);
    await repairDeferredTranscriptionCompletions(db);
    await reconcileTranscriptionBatches(db);
    if (billingEnabled()) {
        const { cleanupSonioxProviderResults, reconcileSonioxProviderWaits } = await import('@/lib/webhooks/soniox-inbox');
        await reconcileSonioxProviderWaits(db);
        await cleanupSonioxProviderResults(db);
    }
}

export async function materializeBatchJobs(db: Db, activeLimit: number) {
    const batches = db.collection<TranscriptionBatch>('transcription_batches');
    const window = Math.max(BATCH_MATERIALIZATION_LIMIT, activeLimit);
    const leaseMs = 45_000;
    const due = { status: 'running' as const, materialized: { $ne: true },
        $or: [{ materializationLease: { $exists: false } }, { 'materializationLease.until': { $lte: new Date() } }] };
    const candidates = batches.find(due)
        .sort({ materializedAt: 1, _id: 1 }).limit(4);
    let advanced = false;
    for await (const batch of candidates) {
        const token = randomUUID();
        const claimed = await batches.findOneAndUpdate({ ...due, _id: batch._id }, { $set: {
            materializationLease: { token, until: new Date(Date.now() + leaseMs) },
        } }, { returnDocument: 'after' });
        if (!claimed) continue;
        const fence = { _id: claimed._id, 'materializationLease.token': token };
        const heartbeat = setInterval(() => {
            void batches.updateOne(fence, { $set: { 'materializationLease.until': new Date(Date.now() + leaseMs) } }).catch(() => {});
        }, 15_000);
        heartbeat.unref();
        try {
            const count = claimed.materializedCount ?? 0;
            const active = await db.collection<IngestionJob>(IntegrationCollections.jobs)
                .countDocuments({ batchId: claimed._id, state: { $in: ACTIVE_TRANSCRIPTION_STATES } });
            const records = claimed.recordingIds.slice(count, count + Math.max(0, window - active));
            const options = { provider: claimed.provider, ...(claimed.model ? { model: claimed.model } : {}) };
            for (const id of records) await enqueueTranscription(claimed.owner, id, options, batchJobId(claimed._id, id), false, db, claimed._id);
            const materializedCount = count + records.length;
            await batches.updateOne(fence, { $set: {
                materializedCount, materializedAt: new Date(), materialized: materializedCount >= claimed.recordingIds.length,
            } });
            advanced ||= records.length > 0;
        } finally {
            clearInterval(heartbeat);
            await batches.updateOne(fence, { $unset: { materializationLease: '' } });
        }
    }
    return advanced;
}

async function dispatchTranscriptionWork(limit: number | undefined, db: Db) {
    let completedCallbacks = 0;
    if (billingEnabled()) {
        const { processSonioxCallbackInbox } = await import('@/lib/webhooks/soniox-inbox');
        completedCallbacks = await processSonioxCallbackInbox(db);
    }
    const concurrency = (await readProcessingCoordinator(db)).limits.active;
    const materialized = await materializeBatchJobs(db, concurrency);
    const budget = limit ?? Math.max(5, concurrency);
    let tickets = 0, processed = 0;
    const deadline = Date.now() + 270_000;
    await Promise.all(Array.from({ length: Math.min(budget, concurrency) }, async () => {
        while (tickets < budget && Date.now() < deadline) {
            tickets++;
            const claimed = await claimPoolJob(db, deadline);
            if (!claimed) break;
            if (await runPoolJob(db, claimed)) processed++;
        }
    }));
    return { processed, completedCallbacks, materialized };
}

export async function dispatchTranscriptionJobs(limit?: number, database?: Db) {
    const result = await dispatchTranscriptionWork(limit, database || await integrationDb());
    return result.processed + result.completedCallbacks || Number(result.materialized);
}

export async function processTranscriptionJobs(limit?: number, database?: Db) {
    const db = database || await integrationDb();
    await repairTranscriptionQueue(db);
    return (await dispatchTranscriptionWork(limit, db)).processed;
}

export async function recordingJobStatus(owner: string, recordingId: string) {
    const db = await integrationDb();
    const id = recordingId.toLowerCase();
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const filter = { owner, recordingId: id, kind: { $ne: 'search_index' as const } };
    const job = await jobs.findOne({ ...filter, state: { $in: ACTIVE_TRANSCRIPTION_STATES } }, { sort: { readyAt: -1, createdAt: -1 } })
        ?? await jobs.findOne(filter, { sort: { readyAt: -1, createdAt: -1 } });
    return job ? { state: job.state, error: job.error ?? null, processingStatus: job.processingStatus } : null;
}
