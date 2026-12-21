import 'server-only';
import { ObjectId, type Db } from 'mongodb';
import type { Recording } from '@/lib/db/types';
import type { IngestionJob } from '@/lib/integrations/jobs';
import { IntegrationCollections } from '@/lib/integrations/database';
import { Collections } from '@/lib/mongodb';
import { billingEnabled } from '@/lib/config';
import { requiresTranscriptReview, type ProcessingStatus } from './processing-errors';
import type { AiCallCheckpoint } from './ai-work-plan';

function unresolved(checkpoint: AiCallCheckpoint) {
    return (checkpoint.state === 'unknown' || checkpoint.state === 'started')
        && checkpoint.result === undefined && !checkpoint.resultRef;
}

/** A user acknowledgement cannot dispose of a managed hold or resolve a lost AI response. */
export function needsProviderReconciliation(recording: Recording, job: Pick<IngestionJob, 'kind' | 'attemptId'>) {
    if (job.kind === 'search_index') return Object.values(recording.searchIndexWork?.checkpoints ?? {}).some(unresolved);
    const receipt = recording.transcriptionReceipt;
    return Boolean(receipt && receipt.sourceAttemptId === job.attemptId && !receipt.readyAt && !receipt.queuedAt)
        || Boolean(recording.transcriptionEnrichmentPending && Object.values(recording.aiWorkCheckpoints ?? {}).some(unresolved));
}

const changed = () => new Error('This processing review changed. Refresh before continuing.');

/** Called only after an administrator verifies failure without delivery. Record
 * the disposition before releasing the guard. A retry still needs approval. */
export async function confirmUndeliveredProcessing(db: Db, { jobId, attemptId }: { jobId: string; attemptId: string }) {
    const jobs = db.collection<IngestionJob>(IntegrationCollections.jobs);
    const job = await jobs.findOne({ _id: jobId, attemptId });
    // Capacity may outlive its job after removal, or after a prior interrupted review.
    if (!job || job.state === 'failed' && job.processingStatus?.code === 'provider_failure_confirmed') return;
    if (job.state !== 'needs_review' && !(job.state === 'failed' && job.processingStatus?.providerOutcome === 'unknown')) throw changed();
    const rows = db.collection<Recording>(Collections.RECORDINGS);
    const guard = { _id: new ObjectId(job.recordingId), authSubject: job.owner,
        'processingLease.kind': 'processing' as const, 'processingLease.jobId': jobId, 'processingLease.attemptId': attemptId };
    const recording = await rows.findOne(guard);
    if (!recording) throw changed();

    const search = job.kind === 'search_index';
    const enrichment = search || Boolean(recording.transcriptionEnrichmentPending);
    if (!search && job.processingStatus?.stage === 'transcription'
        && (recording.transcriptionCompletionPending?.attemptId === attemptId || recording.transcriptionResultAttemptId === attemptId)) throw changed();
    const receipt = !enrichment && recording.transcriptionReceipt?.sourceAttemptId === attemptId ? recording.transcriptionReceipt : undefined;
    if (!enrichment && recording.transcriptionAttemptId && recording.transcriptionAttemptId !== attemptId) throw changed();
    if (!enrichment && (receipt?.readyAt || receipt?.queuedAt || recording.transcriptionResultAttemptId === attemptId)) throw changed();
    const checkpoints = search ? recording.searchIndexWork?.checkpoints : enrichment ? recording.aiWorkCheckpoints : undefined;
    const parent = search ? recording.searchIndexWork?.id : recording.aiWorkPlan?.parentReceiptId;
    const lost = Object.values(checkpoints ?? {}).filter(unresolved);
    for (const checkpoint of lost) {
        if (billingEnabled()) {
            if (!parent) throw changed();
            const { recordExecutionOutcome } = await import('./execution-policy');
            await recordExecutionOutcome(job.owner, parent, checkpoint.reservationId, 'completed', db);
        }
        // Keep the original attempt count and all responses. The next explicit
        // retry still checks the external passage store before spending.
        checkpoint.state = 'failed';
    }
    const processingStatus: ProcessingStatus = {
        stage: search ? 'embedding' : enrichment ? lost[0]?.request.step ?? job.processingStatus?.stage ?? 'summary' : 'transcription',
        state: 'failed', code: 'provider_failure_confirmed', providerOutcome: 'responded',
        retryAction: enrichment ? 'resume_enrichment' : 'retry_transcription',
    };
    const error = requiresTranscriptReview(job.processingStatus)
        ? 'An administrator confirmed that this attempt produced no usable transcript.'
        : 'An administrator confirmed the provider request failed without delivering a result.';
    const result = await rows.updateOne({
        ...guard, aiWorkRevision: recording.aiWorkRevision ?? { $exists: false },
        ...(!enrichment ? { transcriptionJobId: jobId, transcriptionAttemptId: recording.transcriptionAttemptId ?? { $exists: false },
            transcriptionResultAttemptId: { $ne: attemptId }, transcriptionEnrichmentPending: { $ne: true } } : {}),
        ...(receipt ? { 'transcriptionReceipt.id': receipt.id, 'transcriptionReceipt.readyAt': { $exists: false },
            'transcriptionReceipt.queuedAt': { $exists: false } } : {}),
    }, {
        $set: { updatedAt: new Date(),
            ...(search ? {} : { processingStatus, transcriptionStatus: 'failed' as const, transcriptionError: error }),
            ...(lost.length ? { [search ? 'searchIndexWork.checkpoints' : 'aiWorkCheckpoints']: checkpoints } : {}) },
        ...(lost.length ? { $inc: { aiWorkRevision: 1 } } : {}),
        // Fence delayed callbacks before releasing this exact audio reservation.
        ...(!enrichment ? { $unset: { transcriptionAttemptId: '', externalTranscriptionId: '' } } : {}),
    });
    if (!result.matchedCount) throw changed();
    if (receipt) {
        const { releaseTranscriptionReservation } = await import('@/lib/billing-runtime/transcription-receipt');
        await releaseTranscriptionReservation(job.owner, receipt, db);
    }
    const settled = await jobs.updateOne({ _id: jobId, owner: job.owner, state: job.state, attemptId },
        { $set: { state: 'failed', processingStatus, error } });
    if (!settled.matchedCount) throw changed();
}
