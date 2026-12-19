import { logger } from '@/lib/logger';
import { getMongoDb, Collections } from '@/lib/mongodb';
import { Recording } from '@/lib/db/types';
import { settleRemovedRecording, settleFailedTranscription } from '@/lib/billing-runtime/transcription-receipt';
import { updateDeferredTranscriptionResult } from '@/lib/transcription/execution';
import { acceptTranscriptionResult, completeTranscriptionResult } from '@/lib/transcription/completion';
import { ProcessingError, processingFailure } from '@/lib/transcription/processing-errors';
import { settleQueuedTranscription, assertQueuedWebhookExecution, queueDeferredTranscriptionCompletion, type IngestionJob } from '@/lib/integrations/jobs';
import { IntegrationCollections } from '@/lib/integrations/database';
import { notifyProcessingOutcome } from '@/lib/transcription/notifications';
import { ObjectId, type Db } from 'mongodb';
import { settleRemovedProcessing } from '@/lib/processing-coordinator';
import {
    claimTranscriptionWebhookEvent,
    markTranscriptionWebhookFailed,
    markTranscriptionWebhookProcessed,
} from '@/lib/webhooks/transcription-events';
import { parseSonioxTranscript } from '@/services/transcription/soniox/processing';
import type { SonioxWebhookPayload } from '@/services/transcription/soniox/soniox-api-types';
import { serverEnv } from '@/lib/config';
import { defaultTranscriptEnvelope } from '@/lib/transcription/ai-work-plan';
import { readBoundedTranscriptionText, TranscriptionResponseTooLargeError } from '@/services/transcription/response';

import { transcriptionProviderV1Url } from '@/services/transcription/provider-url';

type CallbackResponse = { body: { success?: boolean; status?: string; error?: string }; httpStatus: number };

function json(body: CallbackResponse['body'], init?: { status: number }): CallbackResponse {
    return { body, httpStatus: init?.status ?? 200 };
}

export interface SonioxCallbackIdentity { recordingId: string; authSubject: string; jobId: string; attemptId: string }

export async function applySonioxCallback(identity: SonioxCallbackIdentity, payload: SonioxWebhookPayload,
    database?: Db): Promise<CallbackResponse> {
    const { recordingId, authSubject, jobId, attemptId } = identity;
    let claimedEventId: string | null = null;
    try {
        const db = database ?? await getMongoDb();
        // Verify the recording exists
        const recording = await db.collection<Recording>(Collections.RECORDINGS).findOne({
            _id: new ObjectId(recordingId),
            authSubject,
        });

        if (!recording) {
            if (['completed', 'error'].includes(payload.status) && await settleRemovedRecording(authSubject, recordingId, 'soniox', attemptId, payload.status === 'completed', db)) {
                if (jobId) await db.collection<IngestionJob>(IntegrationCollections.jobs).updateOne({ _id: jobId, owner: authSubject, recordingId, attemptId, state: 'submitted' }, {
                    $set: { state: payload.status === 'completed' ? 'completed' : 'failed' },
                });
                await settleRemovedProcessing(db, authSubject, recordingId, attemptId);
                return json({ success: true, status: 'financial_receipt_retained' });
            }
            logger.error(`[Soniox Webhook] Recording not found: ${recordingId}`);
            return json({ success: true, status: 'ignored_recording_not_found' });
        }

        if (attemptId !== recording.transcriptionAttemptId || jobId !== recording.transcriptionJobId) {
            return json({ success: true, status: 'ignored_stale_attempt' });
        }

        // The signed callback may beat the submission response. Its current
        // attempt identity can initialize correlation without waiting for redelivery.
        if (!recording.externalTranscriptionId && recording.transcriptionAttemptId && attemptId === recording.transcriptionAttemptId && jobId === recording.transcriptionJobId && payload.id) {
            const initialized = await db.collection<Recording>(Collections.RECORDINGS).findOneAndUpdate({
                _id: recording._id, authSubject, transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
                externalTranscriptionId: { $exists: false },
            }, { $set: { externalTranscriptionId: payload.id } }, { returnDocument: 'after' });
            const correlated = initialized || await db.collection<Recording>(Collections.RECORDINGS).findOne({ _id: recording._id, authSubject });
            recording.externalTranscriptionId = correlated?.externalTranscriptionId;
        }

        if (!recording.externalTranscriptionId) {
            logger.warn(
                `[Soniox Webhook] Missing externalTranscriptionId on recording ${recordingId}. Rejecting callback for safety.`
            );
            return json({ error: 'Correlation not initialized' }, { status: 409 });
        }

        if (recording.externalTranscriptionId !== payload.id) {
            logger.error(
                `[Soniox Webhook] Correlation mismatch for ${recordingId}. Expected ${recording.externalTranscriptionId}, got ${payload.id}`
            );
            return json(
                { success: false, status: 'correlation_mismatch' },
                { status: 409 }
            );
        }

        const eventId = `soniox:${recordingId}:${recording.externalTranscriptionId}:${payload.status}`;
        const claimStatus = await claimTranscriptionWebhookEvent({
            eventId,
            provider: 'soniox',
            recordingId,
            externalTranscriptionId: recording.externalTranscriptionId,
            deliveryStatus: payload.status,
        });

        if (claimStatus === 'already_processed') {
            return json({ success: true, status: 'already_processed' });
        }

        if (claimStatus === 'in_progress') {
            return json({ success: true, status: 'processing' });
        }

        claimedEventId = eventId;
        const execution = { jobId, attemptId };
        const resultAttempt = execution.attemptId;
        const alreadyEnriched = recording.transcriptionResultAttemptId === resultAttempt && recording.transcriptionStatus === 'completed' && !recording.transcriptionEnrichmentPending;
        if (!alreadyEnriched) await assertQueuedWebhookExecution(authSubject, recordingId, execution, db);
        const save = (patch: import('@/lib/db/types').UpdateRecordingInput) =>
            updateDeferredTranscriptionResult(authSubject, recordingId, recording, execution, patch);

        // Handle error status
        if (payload.status === 'error') {
            if (recording.transcriptionResultAttemptId === resultAttempt && recording.fullTranscript) {
                await markTranscriptionWebhookProcessed(eventId);
                return json({ success: true, status: 'ignored_obsolete_failure' });
            }
            if (recording.transcriptionReceipt) await settleFailedTranscription(authSubject, recording.transcriptionReceipt, undefined, 'failed');
            logger.error(`[Soniox Webhook] Transcription failed for ${payload.id}`);
            await save({
                transcriptionStatus: 'failed',
                transcriptionError: 'The transcription provider rejected this recording.',
                processingStatus: processingFailure(new Error('The transcription provider rejected this recording.'), 'transcription', 'responded'),
            });
            await settleQueuedTranscription(authSubject, recordingId, execution);
            await notifyProcessingOutcome(authSubject, recordingId, 'failed', attemptId);
            await markTranscriptionWebhookProcessed(eventId);
            return json({ success: true, status: 'error_recorded' });
        }

        // Fetch the actual transcript from Soniox
        const sonioxApiKey = serverEnv.SONIOX_API_KEY;
        const sonioxBaseUrl = serverEnv.SONIOX_API_BASE_URL;

        if (!sonioxApiKey) {
            logger.error('[Soniox Webhook] SONIOX_API_KEY not configured');
            throw new Error('SONIOX_API_KEY not configured');
        }

        logger.info(`[Soniox Webhook] Fetching transcript for ${payload.id}...`);

        const transcriptResponse = await fetch(transcriptionProviderV1Url(sonioxBaseUrl, `transcriptions/${encodeURIComponent(payload.id)}/transcript`), {
            method: 'GET',
            signal: AbortSignal.timeout(60_000),
            headers: {
                'Authorization': `Bearer ${sonioxApiKey}`,
            },
        });

        if (!transcriptResponse.ok) {
            await transcriptResponse.body?.cancel();
            throw new Error(`Failed to fetch transcript (${transcriptResponse.status})`);
        }

        const responseLimit = (recording.transcriptionReceipt?.executionPolicy?.transcriptEnvelope || defaultTranscriptEnvelope(recording.duration || 60)).maxResponseBytes;
        let normalizedTranscript;
        try {
            normalizedTranscript = parseSonioxTranscript(JSON.parse(await readBoundedTranscriptionText(transcriptResponse, responseLimit)), payload.id);
        }
        catch (error) {
            if (!(error instanceof TranscriptionResponseTooLargeError)) throw error;
            const processingStatus = { stage: 'transcription', state: 'needs_review', code: 'transcript_envelope_exceeded', retryAction: 'contact_admin', providerOutcome: 'responded' } as const;
            await save({ transcriptionStatus: 'failed', transcriptionError: error.message, processingStatus });
            await settleQueuedTranscription(authSubject, recordingId, execution);
            await markTranscriptionWebhookProcessed(eventId);
            return json({ success: true, status: 'needs_review' });
        }

        const { segments, languageCode } = normalizedTranscript;
        let completion;
        try {
            const normalizedResult = {
                segments, languageCode, provider: 'soniox', providerResultId: recording.externalTranscriptionId,
                multiplier: recording.transcriptionAttemptConfig?.multiplier ?? recording.transcriptionCostMultiplier ?? 1,
                model: recording.transcriptionAttemptConfig?.model ?? recording.transcriptionModel,
            } as const;
            if (!alreadyEnriched) {
                const accepted = await acceptTranscriptionResult(authSubject, recordingId, normalizedResult, execution, true);
                if (accepted.recording.transcriptionCompletionPending) {
                    await queueDeferredTranscriptionCompletion(authSubject, recordingId, execution, db);
                    completion = { outcome: 'queued' as const };
                } else completion = { outcome: accepted.recording.transcriptionStatus === 'completed' ? 'completed' as const : 'partial' as const };
            } else completion = await completeTranscriptionResult(authSubject, recordingId, normalizedResult, execution);
        } catch (error) {
            if (!(error instanceof ProcessingError) || error.processingStatus.code !== 'transcript_envelope_exceeded') throw error;
            await save({ transcriptionStatus: 'failed', transcriptionError: error.message, processingStatus: error.processingStatus });
            await settleQueuedTranscription(authSubject, recordingId, execution);
            await markTranscriptionWebhookProcessed(eventId);
            return json({ success: true, status: 'needs_review' });
        }
        if (completion.outcome !== 'queued') await settleQueuedTranscription(authSubject, recordingId, execution);
        await markTranscriptionWebhookProcessed(eventId);
        return json({ success: true, status: completion.outcome === 'partial' ? 'needs_review' : completion.outcome });

    } catch (error) {
        if (claimedEventId) {
            const errorMessage = 'Could not accept the Soniox result.';
            try {
                await markTranscriptionWebhookFailed(claimedEventId, errorMessage);
            } catch (markError) {
                logger.error('[Soniox Webhook] Failed to mark webhook event as failed:', markError);
            }
        }

        logger.error('[Soniox Webhook] Error processing webhook:', error);
        return json({ error: 'Internal server error' }, { status: 500 });
    }
}
