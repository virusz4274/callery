import { getRecordingById, markTranscriptionUsageReported } from '@/lib/db/recordings';
import { incrementTranscriptionUsed } from '@/lib/db/users';
import type { Recording, TranscriptionSegment, UpdateRecordingInput } from '@/lib/db/types';
import { billingEnabled } from '@/lib/config';
import { calculateBilledDuration } from '@/lib/utils/billing';
import { settleCanonicalTranscription } from '@/lib/billing-runtime/transcription-receipt';
import { assertTranscriptEnvelope, transcriptRevision } from './ai-work-plan';
import { updateDeferredTranscriptionResult, updateTranscriptionAttempt } from './execution';
import { finishTranscriptionEnrichment } from './enrichment';
import type { TranscriptionExecution } from './manual';
import { processingFailure, type ProcessingStatus } from './processing-errors';
import { notifyProcessingOutcome } from './notifications';
import { removePassageGeneration } from '@/lib/search/passages';

export interface AcceptedTranscriptResult {
    segments: TranscriptionSegment[];
    languageCode: string;
    provider: NonNullable<Recording['transcriptionProvider']>;
    providerResultId?: string;
    model?: string;
    multiplier: number;
}
export type TranscriptionCompletion = { outcome: 'completed'; transcriptAvailable: true }
    | { outcome: 'continue'; transcriptAvailable: true }
    | { outcome: 'partial'; transcriptAvailable: true; error: string; processingStatus: ProcessingStatus };

async function settleSavedAudioUsage(owner: string, recordingId: string, saved: Recording) {
    const attemptId = saved.transcriptionResultAttemptId;
    if (!attemptId) return;
    const receipt = saved.transcriptionReceipt;
    if (receipt) {
        if (receipt.queuedAt) return;
        await settleCanonicalTranscription(owner, receipt);
        await markTranscriptionUsageReported(recordingId, owner, attemptId, receipt.id);
        return;
    }
    if (billingEnabled()) throw new Error('The accepted transcription receipt is unavailable.');
    const reportId = `transcription:${owner}:${recordingId}:${attemptId}`;
    if (saved.transcriptionUsageReportId === reportId) return;
    const seconds = Math.ceil(calculateBilledDuration(saved.duration) * (saved.transcriptionCostMultiplier ?? 1));
    await incrementTranscriptionUsed(owner, seconds, reportId);
    await markTranscriptionUsageReported(recordingId, owner, attemptId, reportId);
}

/** Save and settle an authoritative result independently of paid AI execution. */
export async function acceptTranscriptionResult(owner: string, recordingId: string, result: AcceptedTranscriptResult,
    execution: TranscriptionExecution, deferEnrichment = false): Promise<{ recording: Recording; newlyAccepted: boolean }> {
    const recording = await getRecordingById(recordingId, owner);
    if (!recording) throw new Error('Recording unavailable before transcript acceptance.');
    const resultAttempt = execution.attemptId;
    if (recording.transcriptionResultAttemptId !== resultAttempt) {
        const envelope = recording.transcriptionReceipt?.executionPolicy?.transcriptEnvelope;
        if (envelope) assertTranscriptEnvelope(result.segments, envelope);
        const patch: UpdateRecordingInput = {
            fullTranscript: result.segments, languageCode: result.languageCode,
            transcriptRefresh: undefined, transcriptEdit: undefined, speakerNames: undefined,
            derivedContentStale: { summary: false, transliteration: false, embedding: false },
            transcriptionStatus: deferEnrichment ? 'pending' : 'processing', aiWorkPlan: null, aiWorkCheckpoints: {}, aiPlanningTokenCounts: undefined, summary: '',
            searchIndex: { generation: resultAttempt, transcriptRevision: transcriptRevision(result.segments), profileId: '', state: 'pending', totalPassages: 0, completedPassages: 0 },
            transcriptionEnrichmentPending: true, transcriptionResultAttemptId: resultAttempt,
            processingStatus: deferEnrichment ? { stage: 'summary', state: 'blocked', code: 'enrichment_queued', retryAction: 'none', providerOutcome: 'not_started' }
                : { stage: 'summary', state: 'running', providerOutcome: 'not_started' },
            transcriptionProvider: result.provider, transcriptionModel: result.model,
            transcriptionCostMultiplier: result.multiplier,
            ...(result.providerResultId ? { externalTranscriptionId: result.providerResultId } : {}),
            ...(recording.transcriptionReceipt ? { transcriptionReceipt: { ...recording.transcriptionReceipt, readyAt: new Date() } } : {}),
            ...(deferEnrichment ? { transcriptionCompletionPending: execution } : {}),
        };
        if (deferEnrichment) await updateDeferredTranscriptionResult(owner, recordingId, recording, execution, patch);
        else await updateTranscriptionAttempt(owner, recordingId, execution, patch);
        if (recording.searchIndex?.state === 'ready') await removePassageGeneration(owner, recordingId, recording.searchIndex.generation);
    }
    const saved = await getRecordingById(recordingId, owner);
    if (!saved) throw new Error('Recording unavailable after transcript acceptance.');
    if (saved.transcriptionResultAttemptId !== resultAttempt
        || saved.transcriptionReceipt?.id !== recording.transcriptionReceipt?.id
        || saved.transcriptionAttemptId !== execution.attemptId || saved.transcriptionJobId !== execution.jobId) {
        throw new Error('A newer transcription result owns this recording.');
    }
    await settleSavedAudioUsage(owner, recordingId, saved);
    return { recording: saved, newlyAccepted: recording.transcriptionResultAttemptId !== resultAttempt };
}

/** All transports share completion, while callback redelivery never retries failed AI. */
export async function completeTranscriptionResult(owner: string, recordingId: string, result: AcceptedTranscriptResult,
    execution: TranscriptionExecution): Promise<TranscriptionCompletion> {
    const accepted = await acceptTranscriptionResult(owner, recordingId, result, execution);
    const saved = accepted.recording;
    if (!accepted.newlyAccepted && saved.transcriptionStatus === 'failed' && saved.transcriptionEnrichmentPending) {
        const processingStatus = saved.processingStatus || processingFailure(new Error('Saved AI processing needs review.'), 'summary', 'unknown');
        await notifyProcessingOutcome(owner, recordingId, 'partial', execution.attemptId);
        return { outcome: 'partial', transcriptAvailable: true, error: saved.transcriptionError || 'AI enrichment needs attention.', processingStatus };
    }
    return finishSavedResult(owner, recordingId, saved, execution);
}

/** Resume owned saved content without replaying ASR or inventing historical usage. */
export async function continueSavedTranscription(owner: string, recordingId: string, execution: TranscriptionExecution): Promise<TranscriptionCompletion> {
    const saved = await getRecordingById(recordingId, owner);
    if (!saved?.fullTranscript) throw new Error('The saved transcript is unavailable.');
    if (!saved.transcriptRefresh) await settleSavedAudioUsage(owner, recordingId, saved);
    return finishSavedResult(owner, recordingId, saved, execution);
}

async function finishSavedResult(owner: string, recordingId: string, saved: Recording, execution: TranscriptionExecution): Promise<TranscriptionCompletion> {
    if (saved.transcriptionStatus !== 'completed' || saved.transcriptionEnrichmentPending) {
        try {
            const outcome = await finishTranscriptionEnrichment(owner, recordingId, execution, saved.transcriptionResultAttemptId);
            if (outcome === 'continue') return { outcome: 'continue', transcriptAvailable: true };
        }
        catch (error) {
            const processingStatus = processingFailure(error, saved.processingStatus?.stage === 'transcription' ? 'summary' : saved.processingStatus?.stage || 'summary', 'responded');
            // Preserve the transcript and exact resumable checkpoints. Only the
            // enrichment stage failed; successful audio remains settled once.
            await updateTranscriptionAttempt(owner, recordingId, execution, { transcriptionStatus: 'failed',
                transcriptionError: 'Transcript saved. AI enrichment needs attention.',
                processingStatus });
            await notifyProcessingOutcome(owner, recordingId, 'partial', execution.attemptId);
            return { outcome: 'partial', transcriptAvailable: true,
                error: error instanceof Error ? error.message : 'AI enrichment failed.', processingStatus };
        }
    }
    await notifyProcessingOutcome(owner, recordingId, 'completed', execution.attemptId);
    return { outcome: 'completed', transcriptAvailable: true };
}
