import { randomUUID } from 'node:crypto';
import { ObjectId, MongoServerError, type Db, type Filter } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import type { Recording, User } from '@/lib/db/types';
import { validateTranscriptionRequest, executeTranscription, type ManualTranscriptionOptions, type TranscriptionExecution } from '@/lib/transcription/manual';
import type { TranscriptionBatch } from '@/lib/transcription/batch-types';
import { getTeamSettings } from '@/lib/team-policy';
import { IntegrationCollections, integrationDb } from './database';
import { ApiError, fingerprint } from './contracts';
import { legacyEnrichmentBlock, processingFailure, type ProcessingStatus } from '@/lib/transcription/processing-errors';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';
import { dispatchFundingReadiness, findDispatchFundingDemand } from '@/lib/billing-runtime/automatic-topup-demand';
import { acquireRecordingMutationLease, acquireRecordingProcessingLease, adoptProviderWait, claimExpiredProcessingSlot, markProviderWait, ownsProcessingSlot, quarantineProcessingSlot, quarantineUnsubmittedLocalAudio, readProcessingCoordinator,
    releaseProcessingSlot, releaseRecordingMutationLease, releaseRecordingProcessingLease, renewProcessingSlot, reserveProcessingSlot, settleProviderWait,
    PROCESSING_LEASE_MS, PROVIDER_WAIT_MS, type ProcessingSlot } from '@/lib/processing-coordinator';

export interface IngestionJob {
    _id: string; owner: string; recordingId: string; options: ManualTranscriptionOptions; automatic: boolean;
    state: 'pending' | 'running' | 'submitted' | 'waiting_for_funding' | 'completed' | 'failed' | 'needs_review';
    createdAt: Date; leaseUntil: Date; leaseOwner?: string; error?: string;
    batchId?: string; attemptId?: string;
    retranscribe?: boolean;
    startedAt?: Date;
    readyAt?: Date;
    slotId?: number;
    /** An already accepted provider result may finish when its batch is paused. */
    enrichmentContinuation?: boolean;
    submittedAt?: Date;
    processingStatus?: ProcessingStatus;
    dispatchOptions?: ManualTranscriptionOptions;
    fundingWait?: { operationId: string; expiresAt: Date; resumedAt?: Date };
    kind?: 'search_index' | 'enrichment';
    searchProfileId?: string;
    searchTranscriptRevision?: string;
    attemptHistory?: { attemptId?: string; state: IngestionJob['state']; error?: string; processingStatus?: ProcessingStatus; startedAt?: Date; submittedAt?: Date; archivedAt: Date }[];
}
interface DispatchSlot { _id: string; jobId?: string; attemptId?: string; until: Date }
const SLOT = 'transcription';
const LEASE_MS = 10 * 60_000;
const ASYNC_WAIT_MS = 24 * 60 * 60_000;
const slots = (db: Db) => db.collection<DispatchSlot>('transcription_dispatch');
const ACTIVE_TRANSCRIPTION_STATES: IngestionJob['state'][] = ['pending', 'running', 'submitted', 'waiting_for_funding'];
const fundingWaitMessage = 'Waiting for confirmed automatic top-ups before restarting transcription.';
const fundingUnavailableMessage = 'Automatic funding did not cover this transcription. Check the wallet in Billing before retrying.';
export const batchJobId = (batchId: string, recordingId: string) => `batch:${batchId}:${recordingId}`;

/** Adopt authenticated pre-dispatch results into the pool without submitting ASR. */
export async function adoptLegacyTranscriptionExecution(owner: string, recordingId: string, provider: 'soniox' | 'elevenlabs', externalId: string, database?: Db): Promise<TranscriptionExecution> {
    const db = database || await integrationDb(), rows = db.collection<Recording>(Collections.RECORDINGS);
    const recording = await rows.findOne({ _id: new ObjectId(recordingId), authSubject: owner });
    if (!recording || recording.externalTranscriptionId !== externalId) throw new Error('The legacy provider correlation changed.');
    if (recording.transcriptionJobId?.startsWith('legacy-result:') && recording.transcriptionAttemptId === `provider:${externalId}`) return { jobId: recording.transcriptionJobId, attemptId: recording.transcriptionAttemptId };
    if (recording.transcriptionAttemptId) throw new Error('A newer provider attempt owns this recording.');
    const execution = { jobId: `legacy-result:${recordingId}:${fingerprint(externalId)}`, attemptId: `provider:${externalId}` };
    await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: execution.jobId }, { $setOnInsert: {
        owner, recordingId, options: { provider }, automatic: false, state: 'submitted', createdAt: new Date(), submittedAt: new Date(),
        leaseUntil: new Date(0), attemptId: execution.attemptId,
    } }, { upsert: true });
    const saved = await rows.updateOne({ _id: recording._id, authSubject: owner, externalTranscriptionId: externalId, transcriptionAttemptId: { $exists: false } },
        { $set: { transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId } });
    if (!saved.matchedCount) {
        const current = await rows.findOne({ _id: recording._id, authSubject: owner });
        if (current?.transcriptionJobId !== execution.jobId || current.transcriptionAttemptId !== execution.attemptId) throw new Error('A newer provider attempt owns this recording.');
    }
    await adoptProviderWait(db, { ...execution, owner, recordingId, provider, state: 'submitted', until: new Date(Date.now() + PROVIDER_WAIT_MS) });
    return execution;
}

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
    if (failure) await db.collection<Recording>(Collections.RECORDINGS).updateOne({ ...filter, transcriptionStatus: { $ne: 'completed' } }, {
        $set: { transcriptionStatus: 'failed', transcriptionError: failure.message, processingStatus: failure.status, updatedAt: new Date() },
    });
    await db.collection<Recording>(Collections.RECORDINGS).updateOne(filter, { $unset: { transcriptionQueuedJobId: '' } });
    const next = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: job._id, owner: job.owner, state: 'pending' });
    if (next) await markQueuedRecording(db, next);
}

async function markFundingWaitOnRecording(db: Db, job: IngestionJob, status: ProcessingStatus, message: string) {
    await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner,
        transcriptionQueuedJobId: job._id, transcriptionStatus: { $ne: 'processing' } }, {
        $set: { processingStatus: status, transcriptionError: message, updatedAt: new Date() },
    });
}

/** Repair a crash between the queue journal and its recording presentation. */
async function repairQueuedRecordingMarkers(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    for await (const job of jobs.find({ state: 'pending', kind: { $ne: 'search_index' } }).limit(100)) await markQueuedRecording(db, job);
    for await (const recording of db.collection<Recording>(Collections.RECORDINGS).find({ transcriptionQueuedJobId: { $type: 'string' } }).limit(100)) {
        const job = await jobs.findOne({ _id: recording.transcriptionQueuedJobId, owner: recording.authSubject, recordingId: recording._id.toString() });
        if (job?.state === 'waiting_for_funding' && job.processingStatus && recording.processingStatus?.fundingOperationId !== job.fundingWait?.operationId) {
            await markFundingWaitOnRecording(db, job, job.processingStatus, job.error || fundingWaitMessage);
        }
        if (job && ACTIVE_TRANSCRIPTION_STATES.includes(job.state)) continue;
        if (job) await clearQueuedRecording(db, job, ['failed', 'needs_review'].includes(job.state) ? {
            status: job.processingStatus || processingFailure(new Error(job.error || 'Processing stopped.'), recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', job.state === 'needs_review' ? 'unknown' : 'not_started'),
            message: job.error || 'Processing stopped. Review this recording before retrying.',
        } : undefined);
        else await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: recording._id, transcriptionQueuedJobId: recording.transcriptionQueuedJobId }, { $unset: { transcriptionQueuedJobId: '' } });
    }
}

async function waitForTranscriptionFunding(db: Db, job: IngestionJob, operationId?: string) {
    if (job.state !== 'running' || !job.attemptId || job.fundingWait?.resumedAt || job.kind || !job.dispatchOptions
        || (job.attemptHistory?.length ?? 0) >= 32) return false;
    const funding = await findDispatchFundingDemand(db, job, operationId);
    if (!funding || funding.demand.expiresAt <= new Date()) return false;
    const status: ProcessingStatus = { stage: 'transcription', state: 'blocked', code: 'automatic_funding_pending',
        fundingOperationId: funding.demand.operationId, providerOutcome: 'not_started' };
    const waiting = await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: job._id, owner: job.owner,
        recordingId: job.recordingId, attemptId: job.attemptId, state: 'running' }, {
        $set: { state: 'waiting_for_funding', fundingWait: { operationId: funding.demand.operationId, expiresAt: funding.demand.expiresAt },
            leaseUntil: new Date(0), processingStatus: status, error: fundingWaitMessage },
        $unset: { leaseOwner: '' },
    });
    if (!waiting.matchedCount) return false;
    await markFundingWaitOnRecording(db, job, status, fundingWaitMessage);
    return true;
}

async function failFundingWait(db: Db, job: IngestionJob, filter: Filter<IngestionJob>, retryBudgetFull = false) {
    const message = retryBudgetFull ? 'The processing retry history is full. Contact your administrator.' : fundingUnavailableMessage;
    const status: ProcessingStatus = { stage: 'transcription', state: 'blocked', providerOutcome: 'not_started',
        code: retryBudgetFull ? 'processing_retry_limit' : 'insufficient_prepaid_credit', retryAction: retryBudgetFull ? 'contact_admin' : 'retry_transcription' };
    const failed = await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne(filter, {
        $set: { state: retryBudgetFull ? 'needs_review' : 'failed', error: message, processingStatus: status, leaseUntil: new Date(0) },
        $unset: { fundingWait: '', dispatchOptions: '' },
    });
    if (failed.matchedCount) await clearQueuedRecording(db, job, { status, message });
}

/** Recheck saved waits on every ingestion sweep, including after worker restarts. */
async function resumeFundedTranscription(db: Db, now = new Date()) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    for await (const job of jobs.find({ state: 'waiting_for_funding', leaseUntil: { $lte: now } }).sort({ leaseUntil: 1, createdAt: 1 }).limit(25)) {
        const wait = job.fundingWait;
        const filter: Filter<IngestionJob> = { _id: job._id, owner: job.owner, recordingId: job.recordingId, state: 'waiting_for_funding',
            'fundingWait.operationId': wait?.operationId ?? { $exists: false }, leaseUntil: job.leaseUntil,
            attemptId: job.attemptId ?? { $exists: false } };
        const readiness = wait && job.attemptId && job.dispatchOptions && wait.expiresAt > now
            ? await dispatchFundingReadiness(db, job, wait.operationId, now) : 'unavailable';
        if (readiness === 'waiting') {
            await jobs.updateOne(filter, { $set: { leaseUntil: new Date(Math.min(now.valueOf() + 60_000, wait!.expiresAt.valueOf())) } });
            continue;
        }
        const retriesExhausted = (job.attemptHistory?.length ?? 0) >= 32;
        if (readiness === 'unavailable' || retriesExhausted) {
            await failFundingWait(db, job, filter, retriesExhausted);
            continue;
        }
        const resumed = await jobs.findOneAndUpdate(filter, {
            $set: { state: 'pending', readyAt: now, leaseUntil: new Date(0), 'fundingWait.resumedAt': now, attemptHistory: archiveAttempt(job) },
            $unset: { attemptId: '', slotId: '', leaseOwner: '', startedAt: '', error: '', processingStatus: '' },
        }, { returnDocument: 'after' });
        if (resumed) await markQueuedRecording(db, resumed);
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
    let job: IngestionJob | null;
    try {
        job = await jobs.findOneAndUpdate({ _id: id }, { $setOnInsert: {
            owner, recordingId, options, automatic, state: 'pending', createdAt: new Date(), leaseUntil: new Date(0), ...(batchId ? { batchId } : {}), ...(retranscribe ? { retranscribe } : {}),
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
export async function enqueueSearchIndex(owner: string, recordingId: string, profileId: string, database?: Db, acknowledgeProviderOutcome = false) {
    if (!ObjectId.isValid(recordingId) || !profileId) throw new ApiError(400, 'invalid_search_index_request', 'Choose a recording and an embedding profile.');
    const db = database || await integrationDb();
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(recordingId), authSubject: owner });
    if (!recording?.fullTranscript?.length) throw new ApiError(409, 'transcript_required', 'A saved transcript is required to build its search index.');
    const revision = transcriptRevision(recording.fullTranscript);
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
    if ((job.state === 'needs_review' || job.processingStatus?.providerOutcome === 'unknown') && !acknowledgeProviderOutcome) {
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

export async function requestTranscription(owner: string, recording: Recording, options: ManualTranscriptionOptions, allowRetranscription = false) {
    if (recording.bulkImportId) throw new ApiError(409, 'batch_approval_required', 'This recording is waiting in Transcription. Start its batch there.');
    if (recording.transcriptionStatus === 'processing' || (!allowRetranscription && recording.transcriptionStatus === 'completed')) {
        throw new ApiError(409, 'transcription_conflict', 'Recording is processing or already transcribed.');
    }
    const db = await integrationDb();
    try { await validateTranscriptionRequest(owner, recording._id.toString(), options); }
    catch (error) { throw new ApiError(403, 'transcription_blocked', error instanceof Error ? error.message : 'Transcription is unavailable.'); }
    const uncertainJobs = await db.collection<IngestionJob>(IntegrationCollections.jobs).find({ owner, recordingId: recording._id.toString(), state: 'needs_review', kind: { $ne: 'search_index' } }).toArray();
    if (uncertainJobs.some(job => job.processingStatus && ['contact_admin', 'none'].includes(job.processingStatus.retryAction || ''))) {
        throw new ApiError(409, 'processing_review_required', 'This processing result needs administrator review before it can resume.');
    }
    if (uncertainJobs.some(job => !legacyEnrichmentBlock(recording, job.error)) && !options.acknowledgeProviderOutcome) throw new ApiError(409, 'transcription_review_required', 'The provider outcome is uncertain. Review it before requesting another transcription.');
    if (options.acknowledgeProviderOutcome) for (const reviewed of uncertainJobs) if (reviewed.attemptId) {
        await releaseProcessingSlot(db, { jobId: reviewed._id, attemptId: reviewed.attemptId }, true);
        await releaseRecordingProcessingLease(db, owner, recording._id.toString(), { jobId: reviewed._id, attemptId: reviewed.attemptId });
    }
    const id = `manual:${recording._id}`;
    const active = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ owner, recordingId: recording._id.toString(), state: { $in: ACTIVE_TRANSCRIPTION_STATES }, kind: { $ne: 'search_index' } });
    if (active) {
        if (fingerprint(active.options) !== fingerprint(options)) throw new ApiError(409, 'transcription_conflict', 'This recording already has queued transcription work.');
        await markQueuedRecording(db, active);
        return { jobId: active._id, recordingId: recording._id.toString(), state: 'queued' as const,
            ...(active.state === 'waiting_for_funding' ? { processingStatus: active.processingStatus } : {}) };
    }
    const existing = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: id, owner, recordingId: recording._id.toString() });
    if (existing && ACTIVE_TRANSCRIPTION_STATES.includes(existing.state)) {
        if (fingerprint(existing.options) !== fingerprint(options)) throw new ApiError(409, 'transcription_conflict', 'A transcription with different options is already queued.');
        await markQueuedRecording(db, existing);
        return { jobId: id, recordingId: recording._id.toString(), state: 'queued' as const,
            ...(existing.state === 'waiting_for_funding' ? { processingStatus: existing.processingStatus } : {}) };
    }
    if (existing?.state === 'needs_review' && !legacyEnrichmentBlock(recording, existing.error) && !options.acknowledgeProviderOutcome) throw new ApiError(409, 'transcription_review_required', 'The provider outcome is uncertain. Review it before requesting another transcription.');
    if (existing) {
        const result = await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: id, owner,
            state: existing.state, ...(existing.attemptId ? { attemptId: existing.attemptId } : { attemptId: { $exists: false } }) }, {
            $set: { state: 'pending', options, leaseUntil: new Date(0), attemptHistory: archiveAttempt(existing),
                retranscribe: recording.transcriptionStatus === 'completed' },
            $unset: { attemptId: '', leaseOwner: '', error: '', processingStatus: '', startedAt: '', submittedAt: '', dispatchOptions: '', fundingWait: '' },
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
    if (job.kind === 'enrichment' && recording.transcriptionEnrichmentPending && recording.transcriptRefresh && recording.fullTranscript && !job.batchId) {
        return job._id === `transcript-refresh:${recording._id}:${recording.transcriptRefresh.id}`
            && recording.transcriptRefresh.transcriptRevision === transcriptRevision(recording.fullTranscript);
    }
    if (!recording.bulkImportId) return !job.batchId;
    return Boolean(job.batchId && recording.transcriptionBatchId === job.batchId && await db.collection<TranscriptionBatch>('transcription_batches').findOne({
        _id: job.batchId, owner, status: { $in: recording.transcriptionEnrichmentPending && job.enrichmentContinuation ? ['running', 'paused', 'needs_review'] : ['running', 'paused'] }, recordingIds: recording._id.toString(),
    }));
}

async function releaseSlot(db: Db, job: IngestionJob) {
    if (job.attemptId) await releaseProcessingSlot(db, { jobId: job._id, attemptId: job.attemptId });
    await slots(db).updateOne({ _id: SLOT, jobId: job._id, attemptId: job.attemptId }, {
        $set: { until: new Date(0) }, $unset: { jobId: '', attemptId: '' },
    });
}

export async function reconcileTranscriptionBatches(db: Db) {
    const batches = db.collection<TranscriptionBatch>('transcription_batches');
    for await (const batch of batches.find({ status: { $in: ['running', 'paused', 'needs_review'] } })) {
        const jobs = await db.collection<IngestionJob>(IntegrationCollections.jobs).find({ batchId: batch._id }).toArray();
        const expected = batch.recordingIds.map(id => jobs.find(job => job._id === batchJobId(batch._id, id)));
        if (expected.length && expected.every(job => job?.state === 'completed')) {
            await batches.updateOne({ _id: batch._id, status: { $in: ['running', 'paused', 'needs_review'] } }, { $set: { status: 'completed', updatedAt: new Date() } });
        } else if (expected.some(job => job && ['failed', 'needs_review'].includes(job.state))) {
            await batches.updateOne({ _id: batch._id, status: { $in: ['running', 'paused'] } }, { $set: {
                status: 'needs_review', updatedAt: new Date(), error: 'Processing stopped. Review the failed recordings before retrying.',
            } });
        }
    }
}

/** Async callbacks settle only their own attempt, never a newer job's slot. */
export async function settleQueuedTranscription(owner: string, recordingId: string, execution?: TranscriptionExecution, database?: Db) {
    const db = database || await integrationDb();
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(recordingId), authSubject: owner });
    if (!recording || !['completed', 'failed'].includes(recording.transcriptionStatus)) return;
    const jobId = execution?.jobId || recording.transcriptionJobId;
    const attemptId = execution?.attemptId || recording.transcriptionAttemptId;
    if (!jobId || !attemptId || recording.transcriptionJobId !== jobId || recording.transcriptionAttemptId !== attemptId) return;
    const job = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOneAndUpdate({
        _id: jobId, owner, recordingId, attemptId, state: { $in: ['running', 'submitted', 'needs_review'] },
    }, { $set: {
        state: recording.transcriptionStatus === 'completed' ? 'completed'
            : recording.processingStatus && recording.processingStatus.state !== 'needs_review'
                && recording.processingStatus.providerOutcome !== 'unknown' ? 'failed' : 'needs_review',
        error: recording.transcriptionStatus === 'completed' ? '' : recording.transcriptionError || 'Provider processing failed. Review before retrying.',
        ...(recording.processingStatus ? { processingStatus: recording.processingStatus } : {}),
        leaseUntil: new Date(0),
    }, $unset: { leaseOwner: '' } }, { returnDocument: 'after' });
    if (job) {
        await clearQueuedRecording(db, job); await releaseSlot(db, job);
        if (job.state !== 'needs_review' || job.processingStatus?.providerOutcome !== 'unknown') {
            await settleProviderWait(db, { jobId, attemptId });
            await releaseRecordingProcessingLease(db, owner, recordingId, { jobId, attemptId });
        }
    }
    await reconcileTranscriptionBatches(db);
}

/** Current callbacks save a result and queue enrichment; they never consume a worker slot. */
export async function beginQueuedWebhookExecution(owner: string, recordingId: string, eventId: string, execution?: TranscriptionExecution, database?: Db) {
    const db = database || await integrationDb();
    if (execution) {
        const job = await db.collection<IngestionJob>(IntegrationCollections.jobs).findOne({ _id: execution.jobId, owner, recordingId });
        if (!job || job.attemptId !== execution.attemptId || job.state === 'completed') throw new Error('This callback no longer owns the transcription slot.');
        return undefined;
    }
    const renew = async () => {
        await db.collection<{ _id: string }>(Collections.TRANSCRIPTION_WEBHOOK_EVENTS).updateOne({ _id: eventId }, { $set: { updatedAt: new Date() } });
    };
    await renew();
    const timer = setInterval(() => { void renew().catch(() => {}); }, 30_000);
    timer.unref();
    return () => clearInterval(timer);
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
        await db.collection<TranscriptionBatch>('transcription_batches').updateOne({ _id: job.batchId, owner, status: 'needs_review' }, {
            $set: { status: 'running', updatedAt: new Date() }, $unset: { error: '' },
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

/** Respect already accepted work from deployments predating the shared dispatcher. */
async function recoverLegacyJobs(db: Db): Promise<boolean> {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    let busy = false;
    for await (const job of jobs.find({ state: { $in: ['running', 'submitted'] }, attemptId: { $exists: false } })) {
        if (job.kind === 'search_index') continue;
        const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
        if (recording?.transcriptionStatus === 'completed') await jobs.updateOne({ _id: job._id, attemptId: { $exists: false } }, { $set: { state: 'completed' } });
        else if (recording?.externalTranscriptionId && recording.transcriptionStatus === 'processing') busy = true;
        else if (job.state === 'running' && job.leaseUntil > new Date()) busy = true;
        else await jobs.updateOne({ _id: job._id, attemptId: { $exists: false } }, { $set: { state: 'needs_review', error: 'Previous execution may have reached a provider. Review before retrying.' } });
    }
    for await (const recording of db.collection<Recording>(Collections.RECORDINGS).find({ transcriptionStatus: 'processing', transcriptionAttemptId: { $exists: false } })) {
        if (recording.externalTranscriptionId || recording.updatedAt.getTime() > Date.now() - LEASE_MS) busy = true;
        else await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: recording._id, transcriptionStatus: 'processing', transcriptionAttemptId: { $exists: false } }, { $set: { transcriptionStatus: 'failed', transcriptionError: 'Previous execution was interrupted. Review the provider outcome before retrying.' } });
    }
    return busy;
}

async function recoverActiveSlot(db: Db) {
    const slot = await slots(db).findOne({ _id: SLOT });
    if (!slot?.jobId) return;
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const job = await jobs.findOne({ _id: slot.jobId, attemptId: slot.attemptId });
    if (!job) {
        if (slot.until <= new Date()) await slots(db).updateOne({ _id: SLOT, jobId: slot.jobId, attemptId: slot.attemptId }, { $unset: { jobId: '', attemptId: '' } });
        return;
    }
    if (job.kind === 'search_index') {
        if (['completed', 'failed', 'needs_review'].includes(job.state)) await releaseSlot(db, job);
        else if (slot.until <= new Date() && job.leaseUntil <= new Date()) {
            const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
            const work = recording?.searchIndexWork;
            const matchesSource = Boolean(recording?.fullTranscript && job.searchTranscriptRevision === transcriptRevision(recording.fullTranscript));
            const matchesWork = !work || work.profile.id === job.searchProfileId && work.transcriptRevision === job.searchTranscriptRevision;
            const { isSearchIndexRetrySafe } = await import('@/lib/search/reindex');
            const safe = matchesSource && matchesWork && await isSearchIndexRetrySafe(work, job.owner, job.recordingId);
            const message = safe ? 'Search indexing was interrupted. Retry to resume its saved progress.'
                : 'Search indexing was interrupted. Review the embedding provider outcome before retrying.';
            const status: ProcessingStatus = safe ? { stage: 'embedding', state: 'blocked', code: 'search_index_interrupted',
                retryAction: 'resume_enrichment', providerOutcome: work ? 'responded' : 'not_started' }
                : { stage: 'embedding', state: 'needs_review', code: 'search_index_review', retryAction: 'contact_admin', providerOutcome: 'unknown' };
            const recovered = await jobs.updateOne({ _id: job._id, owner: job.owner, attemptId: job.attemptId,
                state: { $in: ['running', 'submitted'] }, leaseUntil: job.leaseUntil }, {
                $set: { state: safe ? 'failed' : 'needs_review', error: message, processingStatus: status, leaseUntil: new Date(0) },
                $unset: { leaseOwner: '' },
            });
            if (recovered.matchedCount) {
                if (recording && work && matchesSource) {
                    await db.collection<Recording>(Collections.RECORDINGS).updateOne({
                        _id: recording._id, authSubject: job.owner, updatedAt: recording.updatedAt,
                        'searchIndexWork.id': work.id, 'searchIndexWork.profile.id': job.searchProfileId,
                        'searchIndexWork.transcriptRevision': job.searchTranscriptRevision,
                        'searchIndex.state': 'indexing', 'searchIndex.generation': work.id,
                        'searchIndex.transcriptRevision': job.searchTranscriptRevision, 'searchIndex.profileId': job.searchProfileId,
                    }, { $set: { 'searchIndex.state': 'failed', updatedAt: new Date() } });
                }
                await releaseSlot(db, job);
            }
        }
        return;
    }
    const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
    if (recording && ['completed', 'failed'].includes(recording.transcriptionStatus) && recording.transcriptionAttemptId === job.attemptId) {
        await settleQueuedTranscription(job.owner, job.recordingId, { jobId: job._id, attemptId: job.attemptId! }, db);
        // A callback can have settled the journal before releasing its slot.
        await releaseSlot(db, job);
    } else if (['completed', 'failed', 'needs_review'].includes(job.state)) {
        await releaseSlot(db, job);
    } else if (slot.until <= new Date() && job.leaseUntil <= new Date()) {
        if (recording?.externalTranscriptionId && recording.transcriptionAttemptId === job.attemptId && !recording.transcriptionEnrichmentPending && Date.now() - (job.submittedAt || job.startedAt || job.createdAt).getTime() < ASYNC_WAIT_MS) {
            await jobs.updateOne({ _id: job._id, attemptId: job.attemptId }, { $set: { state: 'submitted' } });
            return;
        }
        const message = recording?.externalTranscriptionId && !recording.transcriptionEnrichmentPending
            ? 'No provider completion arrived within 24 hours. Check the provider outcome before retrying.'
            : 'Execution was interrupted. The provider outcome may be uncertain; review before explicitly retrying.';
        const status = processingFailure(new Error(message), recording?.transcriptionEnrichmentPending ? 'summary' : 'transcription', 'unknown');
        const recovered = await jobs.updateOne({ _id: job._id, owner: job.owner, recordingId: job.recordingId,
            attemptId: job.attemptId, state: { $in: ['running', 'submitted'] }, leaseUntil: job.leaseUntil }, {
            $set: { state: 'needs_review', error: message, processingStatus: status, leaseUntil: new Date(0) }, $unset: { leaseOwner: '' },
        });
        if (!recovered.matchedCount) return;
        if (recording?.transcriptionStatus === 'processing') await db.collection<Recording>(Collections.RECORDINGS).updateOne(
            { _id: recording._id, authSubject: job.owner, transcriptionJobId: job._id, transcriptionAttemptId: job.attemptId,
                transcriptionStatus: 'processing', updatedAt: recording.updatedAt }, {
                $set: { transcriptionStatus: 'failed', transcriptionError: message, processingStatus: status, updatedAt: new Date() },
            },
        );
        // A queued request can fail before claiming the recording. Once an
        // attempt owns it, only the guarded update above may replace its result.
        const beforeClaim = recording?.transcriptionQueuedJobId === job._id && recording.transcriptionStatus !== 'processing'
            && (!recording.transcriptionAttemptId || job.startedAt && recording.updatedAt <= job.startedAt);
        await clearQueuedRecording(db, job, beforeClaim ? { status, message } : undefined);
        await releaseSlot(db, job);
    }
}

export async function resetBatchJobsForRetry(owner: string, batchId: string, recordingIds: string[], database?: Db) {
    const db = database || await integrationDb();
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const unsafe = await jobs.find({ owner, batchId, state: { $in: ['failed', 'needs_review'] } }).toArray();
    const pending = await jobs.find({ owner, batchId, state: 'pending', recordingId: { $in: recordingIds } }).toArray();
    const reviewed = [...unsafe, ...pending];
    if (!reviewed.length || reviewed.length !== new Set(recordingIds).size || reviewed.some(job => !recordingIds.includes(job.recordingId))) {
        throw new ApiError(409, 'review_all_failures', 'Review all failed or uncertain recordings in this batch before retrying.');
    }
    const histories = reviewed.map(archiveAttempt);
    for (const [index, job] of reviewed.entries()) {
        await releaseSlot(db, job);
        if (job.attemptId) {
            await settleProviderWait(db, { jobId: job._id, attemptId: job.attemptId });
            await releaseRecordingProcessingLease(db, owner, job.recordingId, { jobId: job._id, attemptId: job.attemptId });
        }
        const result = await jobs.updateOne({ _id: job._id, owner, batchId, state: job.state,
            ...(job.attemptId ? { attemptId: job.attemptId } : { attemptId: { $exists: false } }) }, {
            $set: { state: 'pending', leaseUntil: new Date(0), attemptHistory: histories[index] },
            $unset: { attemptId: '', leaseOwner: '', error: '', processingStatus: '', dispatchOptions: '', fundingWait: '' },
        });
        if (!result.matchedCount) throw new ApiError(409, 'transcription_conflict', 'This processing job changed. Refresh before retrying.');
        await db.collection<Recording>(Collections.RECORDINGS).updateOne({ _id: new ObjectId(job.recordingId), authSubject: owner, transcriptionBatchId: batchId }, {
            $set: { transcriptionStatus: 'pending', transcriptionError: '', transcriptionQueuedJobId: job._id, updatedAt: new Date() },
        });
    }
}

/** Recover every pool lease and detached provider wait, independently of the old singleton. */
async function cancelLocalAdmission(db: Db, slot: ProcessingSlot) {
    const { cancelUnsubmittedLocalAudio } = await import('@/lib/billing-runtime/transcription-receipt');
    await cancelUnsubmittedLocalAudio(slot.owner, slot.recordingId, slot.attemptId, db);
}

async function recoverProcessingPool(db: Db) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const recordings = db.collection<Recording>(Collections.RECORDINGS);
    const legacy = await slots(db).findOne({ _id: SLOT });
    if (legacy?.jobId && legacy.attemptId) {
        const job = await jobs.findOne({ _id: legacy.jobId, attemptId: legacy.attemptId, state: 'submitted' });
        const recording = job && await recordings.findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
        if (job && recording?.externalTranscriptionId && recording.transcriptionAttemptId === job.attemptId && !recording.transcriptionEnrichmentPending) {
            await adoptProviderWait(db, { jobId: job._id, attemptId: job.attemptId!, owner: job.owner, recordingId: job.recordingId,
                provider: recording.transcriptionProvider || 'legacy', state: 'submitted', until: new Date((job.submittedAt || job.startedAt || job.createdAt).getTime() + PROVIDER_WAIT_MS) });
            await slots(db).updateOne({ _id: SLOT, jobId: job._id, attemptId: job.attemptId }, { $set: { until: new Date(0) }, $unset: { jobId: '', attemptId: '' } });
        }
    }
    const pool = await readProcessingCoordinator(db);
    for (const observed of pool.slots) {
        const expired = observed.state !== 'quarantined' && observed.until <= new Date();
        const slot = expired ? await claimExpiredProcessingSlot(db, observed) : observed;
        if (!slot) continue;
        const execution = { jobId: slot.jobId, attemptId: slot.attemptId, slotId: slot.slotId };
        const interruptedAdmission = slot.state === 'quarantined' && slot.localAudioPhase === 'reserving';
        if (interruptedAdmission) await cancelLocalAdmission(db, slot);
        const job = await jobs.findOne({ _id: slot.jobId, attemptId: slot.attemptId });
        if (!job) {
            if (interruptedAdmission || slot.until <= new Date() && !slot.paidStarted) {
                await releaseProcessingSlot(db, execution, true);
                await releaseRecordingProcessingLease(db, slot.owner, slot.recordingId, execution);
            } else if (slot.until <= new Date() && slot.paidStarted) {
                if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
                else await quarantineProcessingSlot(db, execution);
            }
            continue;
        }
        const recording = await recordings.findOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner });
        const fundingWait = job.state === 'waiting_for_funding' || interruptedAdmission && await waitForTranscriptionFunding(db, job);
        if (fundingWait || ['completed', 'failed'].includes(job.state) && job.processingStatus?.providerOutcome !== 'unknown') {
            await releaseProcessingSlot(db, execution, true);
            await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution);
            continue;
        }
        if (!interruptedAdmission && (!expired && slot.state === 'quarantined' || slot.until > new Date())) continue;
        if (recording?.transcriptionCompletionPending?.attemptId === slot.attemptId) {
            await releaseProcessingSlot(db, execution);
            await settleProviderWait(db, execution);
            await queueDeferredTranscriptionCompletion(job.owner, job.recordingId, execution, db);
            continue;
        }
        if (recording?.externalTranscriptionId && recording.transcriptionAttemptId === slot.attemptId && !recording.transcriptionEnrichmentPending && slot.asyncProvider) {
            const changed = await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, leaseUntil: job.leaseUntil, state: { $in: ['running', 'submitted'] } }, { $set: { state: 'submitted', submittedAt: job.submittedAt || job.startedAt || new Date(), leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
            if (!changed.matchedCount) continue;
            await markProviderWait(db, execution, 'submitted');
            await releaseProcessingSlot(db, execution);
            continue;
        }
        const safe = interruptedAdmission || !slot.paidStarted || job.kind === 'search_index' && await import('@/lib/search/reindex').then(module => module.isSearchIndexRetrySafe(recording?.searchIndexWork, job.owner, job.recordingId));
        const status: ProcessingStatus = safe
            ? { stage: job.kind === 'search_index' ? 'embedding' : 'transcription', state: 'blocked', code: 'processing_interrupted', retryAction: job.kind === 'search_index' ? 'resume_enrichment' : 'retry_transcription', providerOutcome: 'not_started' }
            : processingFailure(new Error('Processing was interrupted. Review the provider outcome before retrying.'), recording?.transcriptionEnrichmentPending ? 'summary' : 'transcription', 'unknown');
        const changed = await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, leaseUntil: job.leaseUntil, state: { $in: ['running', 'submitted'] } }, { $set: { state: safe ? 'failed' : 'needs_review', processingStatus: status,
            error: 'Processing was interrupted. Review its saved progress before retrying.', leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
        if (!changed.matchedCount) continue;
        if (job.kind !== 'search_index') await recordings.updateOne({ _id: new ObjectId(job.recordingId), authSubject: job.owner, transcriptionAttemptId: slot.attemptId }, { $set: { transcriptionStatus: 'failed', processingStatus: status, updatedAt: new Date() } });
        await clearQueuedRecording(db, job, { status, message: 'Processing was interrupted. Review before retrying.' });
        if (safe) { await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); }
        else if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
        else await quarantineProcessingSlot(db, execution);
    }
    for (const wait of (await readProcessingCoordinator(db)).waits) {
        const job = await jobs.findOne({ _id: wait.jobId, attemptId: wait.attemptId });
        if (job?.state === 'completed' || job?.state === 'failed' && job.processingStatus?.providerOutcome !== 'unknown') { await settleProviderWait(db, wait); continue; }
        if (wait.state === 'unknown' || wait.until > new Date()) continue;
        const status = processingFailure(new Error('No provider completion arrived within 24 hours. Review before retrying.'), 'transcription', 'unknown');
        await jobs.updateOne({ _id: wait.jobId, attemptId: wait.attemptId, state: { $in: ['running', 'submitted'] } }, { $set: { state: 'needs_review', processingStatus: status, error: 'No provider completion arrived within 24 hours.' } });
        await recordings.updateOne({ _id: new ObjectId(wait.recordingId), authSubject: wait.owner, transcriptionAttemptId: wait.attemptId, transcriptionEnrichmentPending: { $ne: true } }, { $set: { transcriptionStatus: 'failed', processingStatus: status, updatedAt: new Date() } });
        await markProviderWait(db, wait, 'unknown');
    }
}

async function claimPoolJob(db: Db, retry = 0): Promise<{ job: IngestionJob; slot: ProcessingSlot; options: ManualTranscriptionOptions } | undefined> {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const pool = await readProcessingCoordinator(db);
    if (pool.slots.length >= pool.limits.active) return;
    // An old running worker must drain before the pool can admit another operation.
    if (await slots(db).findOne({ _id: SLOT, jobId: { $exists: true } })) return;
    const activeBatches = await db.collection<TranscriptionBatch>('transcription_batches').find({ status: 'running' }).project<{ _id: string }>({ _id: 1 }).toArray();
    const continuingBatches = await db.collection<TranscriptionBatch>('transcription_batches').find({ status: { $in: ['paused', 'needs_review'] } }).project<{ _id: string }>({ _id: 1 }).toArray();
    const pending = { state: 'pending' as const, $or: [{ batchId: { $exists: false } }, { batchId: { $in: activeBatches.map(batch => batch._id) } },
        { enrichmentContinuation: true, batchId: { $in: continuingBatches.map(batch => batch._id) } }] };
    const owners = (await jobs.distinct('owner', pending)).sort();
    const ordered = [...owners.filter(owner => owner > (pool.lastOwner || '')), ...owners.filter(owner => owner <= (pool.lastOwner || ''))];
    for (const owner of ordered) {
        const candidates = await jobs.find({ ...pending, owner }).sort({ readyAt: 1, createdAt: 1, _id: 1 }).toArray();
        for (const candidate of candidates) {
            const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: new ObjectId(candidate.recordingId), authSubject: owner });
            if (!recording) { await jobs.updateOne({ _id: candidate._id, state: 'pending' }, { $set: { state: 'failed', error: 'Recording unavailable.' } }); continue; }
            if (recording.processingLease?.kind === 'edit' && recording.processingLease.until > new Date()) continue;
            if (candidate.fundingWait?.resumedAt && candidate.fundingWait.expiresAt <= new Date()) {
                await failFundingWait(db, candidate, { _id: candidate._id, owner, state: 'pending', 'fundingWait.operationId': candidate.fundingWait.operationId });
                continue;
            }
            let options = candidate.fundingWait?.resumedAt ? candidate.dispatchOptions ?? candidate.options : candidate.options;
            if (candidate.automatic && !candidate.fundingWait?.resumedAt) {
                const user = await db.collection<User>(Collections.USERS).findOne({ authSubject: owner }), team = await getTeamSettings(db);
                options = { provider: team.enabled ? team.transcriptionProvider : user?.transcriptionSettings.defaultProvider,
                    model: team.enabled ? team.transcriptionModel : user?.transcriptionSettings.defaultModel };
            }
            let provider: string | undefined;
            if (candidate.kind !== 'search_index') {
                try {
                    const checked = await validateTranscriptionRequest(owner, candidate.recordingId, options);
                    provider = checked.providerId;
                    options = { ...options, ...(checked.providerId ? { provider: checked.providerId } : {}), ...(checked.model ? { model: checked.model } : {}) };
                } catch (error) {
                    const status = processingFailure(error, recording.transcriptionEnrichmentPending ? 'summary' : 'transcription', 'not_started');
                    await jobs.updateOne({ _id: candidate._id, state: 'pending' }, { $set: { state: 'failed', error: error instanceof Error ? error.message : 'Processing unavailable.', processingStatus: status } });
                    await clearQueuedRecording(db, candidate, { status, message: error instanceof Error ? error.message : 'Processing unavailable.' });
                    continue;
                }
            }
            const asyncProvider = !recording.transcriptionEnrichmentPending && recording.duration > 300 && (provider === 'soniox' || provider === 'elevenlabs') ? provider : undefined;
            const slot = await reserveProcessingSlot(db, { owner, recordingId: candidate.recordingId, jobId: candidate._id, attemptId: randomUUID(), asyncProvider });
            if (!slot) {
                const latest = await readProcessingCoordinator(db);
                if (retry < 10 && latest.lastOwner !== pool.lastOwner) return claimPoolJob(db, retry + 1);
                continue;
            }
            const execution = { jobId: candidate._id, attemptId: slot.attemptId, slotId: slot.slotId };
            if (!await acquireRecordingProcessingLease(db, owner, candidate.recordingId, slot, candidate.attemptId)) { await releaseProcessingSlot(db, execution, true); continue; }
            const job = await jobs.findOneAndUpdate({ _id: candidate._id, state: 'pending', ...(candidate.attemptId ? { attemptId: candidate.attemptId } : { attemptId: { $exists: false } }) }, {
                $set: { state: 'running', attemptId: slot.attemptId, slotId: slot.slotId, startedAt: new Date(), leaseOwner: slot.token, leaseUntil: slot.until, dispatchOptions: options },
            }, { returnDocument: 'after' });
            if (job) return { job, slot, options };
            await releaseRecordingProcessingLease(db, owner, candidate.recordingId, execution);
            await releaseProcessingSlot(db, execution, true);
        }
    }
}

async function runPoolJob(db: Db, claimed: NonNullable<Awaited<ReturnType<typeof claimPoolJob>>>) {
    const { job, slot, options } = claimed, jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const execution = { jobId: job._id, attemptId: slot.attemptId, slotId: slot.slotId,
        ...(job.fundingWait?.resumedAt ? { fundingResumption: true } : {}) };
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
        if (job.batchId && !await db.collection<TranscriptionBatch>('transcription_batches').findOne({ _id: job.batchId, owner: job.owner,
            status: job.enrichmentContinuation && recording.transcriptionEnrichmentPending ? { $in: ['running', 'paused', 'needs_review'] } : 'running' })) {
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId }, { $set: { state: 'pending', readyAt: new Date() }, $unset: { leaseOwner: '' } });
            await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return false;
        }
        if (job.automatic) {
            const team = await getTeamSettings(db);
            if (recording.bulkImportId || (team.enabled ? team.transcriptionMode !== 'automatic' : !user.transcriptionSettings.autoTranscribe)) throw new Error('Automatic transcription is disabled for this recording.');
        }
        if (!await renewProcessingSlot(db, execution, true)) throw new Error('This execution lease changed before processing.');
        uncertain = true;
        if (job.kind === 'search_index') {
            if (!job.searchProfileId || !job.searchTranscriptRevision) throw new Error('This search indexing request is incomplete.');
            const { runSearchIndexJob } = await import('@/lib/search/reindex');
            const outcome = await runSearchIndexJob(job.owner, job.recordingId, execution, job.searchProfileId, job.searchTranscriptRevision);
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: 'running' }, { $set: { state: outcome === 'continue' ? 'pending' : 'completed', readyAt: new Date(), leaseUntil: new Date(0) }, $unset: { leaseOwner: '', ...(outcome === 'continue' ? { attemptId: '' } : {}) } });
            await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return true;
        }
        if (recording.transcriptionStatus === 'completed' && !job.retranscribe && !recording.transcriptionEnrichmentPending) {
            await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId }, { $set: { state: 'completed' } });
            await clearQueuedRecording(db, job); await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); return false;
        }
        const result = await executeTranscription(job.owner, job.recordingId, options, execution);
        if (result.error) { uncertain = result.providerOutcomeUncertain === true; failureStatus = result.processingStatus; throw new Error(result.error); }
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
            const unsubmitted = await quarantineUnsubmittedLocalAudio(db, execution);
            if (unsubmitted) await cancelLocalAdmission(db, unsubmitted);
            if (unsubmitted && status.code === 'automatic_funding_pending' && status.fundingOperationId
                && await waitForTranscriptionFunding(db, job, status.fundingOperationId)) {
                await releaseProcessingSlot(db, execution, true);
                await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution);
                return true;
            }
        }
        await jobs.updateOne({ _id: job._id, attemptId: slot.attemptId, state: { $in: ['running', 'submitted'] } }, { $set: { state: status.state === 'needs_review' || status.providerOutcome === 'unknown' ? 'needs_review' : 'failed', error: message.slice(0, 500), processingStatus: status, leaseUntil: new Date(0) }, $unset: { leaseOwner: '' } });
        await clearQueuedRecording(db, job, { status, message });
        if (status.providerOutcome === 'unknown') {
            if (slot.asyncProvider) { await markProviderWait(db, execution, 'unknown'); await releaseProcessingSlot(db, execution); }
            else await quarantineProcessingSlot(db, execution);
        } else { await releaseProcessingSlot(db, execution, true); await releaseRecordingProcessingLease(db, job.owner, job.recordingId, execution); }
    } finally { clearInterval(heartbeat); await reconcileTranscriptionBatches(db); }
    return true;
}

export async function processTranscriptionJobs(limit = 5, database?: Db) {
    const db = database || await integrationDb();
    const { repairTranscriptionBatchReservations } = await import('@/lib/transcription/batches');
    await repairTranscriptionBatchReservations(db);
    await recoverProcessingPool(db);
    await recoverActiveSlot(db);
    await resumeFundedTranscription(db);
    await repairQueuedRecordingMarkers(db);
    await repairTerminalRecordingStatuses(db);
    await repairDeferredTranscriptionCompletions(db);
    await reconcileTranscriptionBatches(db);
    if (await recoverLegacyJobs(db)) return 0;
    for await (const batch of db.collection<TranscriptionBatch>('transcription_batches').find({ status: 'running' })) {
        for (const id of batch.recordingIds) await enqueueTranscription(batch.owner, id, { provider: batch.provider, ...(batch.model ? { model: batch.model } : {}) }, batchJobId(batch._id, id), false, db, batch._id);
    }
    let tickets = 0, processed = 0;
    const deadline = Date.now() + 270_000, concurrency = (await readProcessingCoordinator(db)).limits.active;
    await Promise.all(Array.from({ length: Math.min(limit, concurrency) }, async () => {
        while (tickets < limit && Date.now() < deadline) {
            tickets++;
            const claimed = await claimPoolJob(db);
            if (!claimed) break;
            if (await runPoolJob(db, claimed)) processed++;
        }
    }));
    return processed;
}

export async function recordingJobStatus(owner: string, recordingId: string) {
    const job = await (await integrationDb()).collection<IngestionJob>(IntegrationCollections.jobs).findOne({ owner, recordingId, kind: { $ne: 'search_index' } }, { sort: { createdAt: -1 } });
    return job ? { state: job.state, error: job.error ?? null, processingStatus: job.processingStatus } : null;
}
