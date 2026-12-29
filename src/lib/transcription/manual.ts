
import { z } from 'zod';
import { claimRecordingForTranscription, getRecordingById } from '@/lib/db/recordings';
import { getTranscriptionAudioUrl } from '@/services/transcription/audio-url';
import { completeTranscriptionResult, continueSavedTranscription } from './completion';
import { Collections, getMongoDb } from '@/lib/mongodb';
import { ObjectId, type Db } from 'mongodb';
import { defaultTranscriptionModel } from './model';
import { updateTranscriptionAttempt } from './execution';
import { classifyExternalServiceError } from '@/lib/external-service-incident-classification';
import { SonioxService } from '@/services/transcription/soniox-service';
import { ElevenLabsService } from '@/services/transcription/elevenlabs-service';
import { TranscriptionFactory, type TranscriptionProviderId } from '@/services/transcription/factory';
import { checkUserAccess, checkTranscriptionAccess } from '@/lib/access-control';
import { resolveTranscriptionProvider } from '@/services/transcription';
import { calculateBilledDuration, isKnownAudioDuration } from '@/lib/utils/billing';
import { billingEnabled, serverEnv, transcriptionPricing } from '@/lib/config';
import { findUserByAuthSubject } from '@/lib/db/users';
import { logger } from '@/lib/logger';
import { createTranscriptionReceipt, rememberProviderReference, rememberProviderUsage, releaseTranscriptionReservation, type TranscriptionReceipt } from '@/lib/billing-runtime/transcription-receipt';
import { managedProvider, assertManagedTranscriptionLimits, weightedBlocks } from '@/lib/billing/catalog';
import { notifyProcessingOutcome } from './notifications';
import { buildTranscriptionFileSizeError, isTranscriptionFileSizeAllowed } from '@/lib/transcription-limits';
import { RecordingIdSchema } from '@/lib/schemas';
import { getProviderMultiplier } from '@/app/actions/transcription-providers';
import { logSystemEvent } from '@/lib/db/system-log';
import { toFailureDetails } from '@/services/transcription/failure-events';
import { ProcessingError, processingFailure, requiresTranscriptReview } from './processing-errors';
import { assertProcessingAvailable } from '@/lib/processing-availability';
import { getTeamSettings } from '@/lib/team-policy';
import { advanceAudioAdmissionPhase } from '@/lib/processing-coordinator';
import { asynchronousTranscriptionProvider } from './provider-dispatch';
import { assertLongRecordingTarget, automaticTranscriptionProvider, providerRecordingLimits } from './long-recordings';


const ManualTranscriptionOptionsSchema = z.object({
    provider: z.enum(['soniox', 'elevenlabs', 'gemini', 'openai_compat']).optional(),
    model: z.string().trim().min(1).max(120).optional(),
    acknowledgeProviderOutcome: z.boolean().optional(),
    replaceTranscriptEdits: z.object({ expectedRevision: z.string().regex(/^[a-f\d]{64}$/), expectedVersion: z.number().int().min(0) }).strict().optional(),
});

export type ManualTranscriptionOptions = z.infer<typeof ManualTranscriptionOptionsSchema>;

export interface TranscriptionExecution { jobId: string; attemptId: string; slotId?: number }
export interface TranscriptionRequestResult {
    success?: boolean; error?: string; jobId?: string; recordingId?: string; state?: 'queued';
    processingStatus?: import('./processing-errors').ProcessingStatus; providerOutcomeUncertain?: boolean; requiresReview?: boolean;
    continuation?: true; providerRetryAfterMs?: number;
}

async function runManualTranscriptionJob({
    recordingId,
    authSubject,
    r2Key,
    duration,
    providerId,
    model,
    multiplier,
    execution,
    admissionDb,
}: {
    recordingId: string;
    authSubject: string;
    r2Key: string;
    duration: number;
    providerId: TranscriptionProviderId;
    model?: string;
    multiplier: number;
    execution: TranscriptionExecution;
    admissionDb?: Db;
}) {
    const saved = await getRecordingById(recordingId, authSubject);
    if (saved?.transcriptionEnrichmentPending && saved.fullTranscript) {
        const completion = await continueSavedTranscription(authSubject, recordingId, execution);
        if (completion.outcome === 'partial') throw new ProcessingError(completion.error, completion.processingStatus);
        return completion.outcome === 'continue' ? 'continue' as const : undefined;
    }
    await assertProcessingAvailable();
    let fileUrl: string;
    try { fileUrl = await getTranscriptionAudioUrl(providerId, r2Key); }
    catch (error) { throw new ProcessingError(error instanceof Error ? error.message : 'The recording audio URL is unavailable.',
        { stage: 'transcription', state: 'blocked', code: 'recording_audio_unavailable', retryAction: 'retry_transcription', providerOutcome: 'not_started' }); }
    const transcriptionService = TranscriptionFactory.getService(providerId);
    if (admissionDb && (!saved?.transcriptionReceipt || saved.transcriptionAttemptId !== execution.attemptId
        || !await advanceAudioAdmissionPhase(admissionDb, execution, 'submitting'))) {
        throw new ProcessingError('Transcription execution is no longer authorized.',
            { stage: 'transcription', state: 'blocked', code: 'processing_interrupted', retryAction: 'retry_transcription', providerOutcome: 'not_started' });
    }

    const asyncProvider = asynchronousTranscriptionProvider(providerId, duration);
    if (asyncProvider === 'elevenlabs' && transcriptionService instanceof ElevenLabsService) {
        const asyncResult = await transcriptionService.transcribeAsync(fileUrl, {
            durationSeconds: duration,
            billingReceiptId: saved?.transcriptionReceipt?.id,
            processingEnvelope: saved?.transcriptionReceipt?.executionPolicy?.transcriptEnvelope,
            onUsage: usage => saved?.transcriptionReceipt ? rememberProviderUsage(saved.transcriptionReceipt, usage) : Promise.resolve(),
            model,
            webhookMetadata: { recordingId, authSubject, ...execution },
        });

        await saveAsyncSubmission(authSubject, recordingId, execution, asyncResult.requestId || asyncResult.transcriptionId, saved?.transcriptionReceipt);
        return;
    }

    if (asyncProvider === 'soniox' && transcriptionService instanceof SonioxService) {
        const asyncResult = await transcriptionService.transcribeAsync(fileUrl, {
            durationSeconds: duration,
            billingReceiptId: saved?.transcriptionReceipt?.id,
            processingEnvelope: saved?.transcriptionReceipt?.executionPolicy?.transcriptEnvelope,
            onUsage: usage => saved?.transcriptionReceipt ? rememberProviderUsage(saved.transcriptionReceipt, usage) : Promise.resolve(),
            model,
            ...(billingEnabled() ? { callbackAttemptId: execution.attemptId } : { webhookMetadata: { recordingId, authSubject, ...execution } }),
        });

        await saveAsyncSubmission(authSubject, recordingId, execution, asyncResult.transcriptionId || asyncResult.requestId, saved?.transcriptionReceipt);
        return;
    }

    const result = await transcriptionService.transcribe(fileUrl, {
        durationSeconds: duration,
        billingReceiptId: saved?.transcriptionReceipt?.id,
        processingEnvelope: saved?.transcriptionReceipt?.executionPolicy?.transcriptEnvelope,
        onUsage: usage => saved?.transcriptionReceipt ? rememberProviderUsage(saved.transcriptionReceipt, usage) : Promise.resolve(),
        model,
    });

    if (saved?.transcriptionReceipt) {
        await rememberProviderReference(saved.transcriptionReceipt, result.transcriptionId);
        await rememberProviderUsage(saved.transcriptionReceipt, result.usage);
    }
    const completion = await completeTranscriptionResult(authSubject, recordingId, {
        segments: result.segments, text: result.text, languageCode: result.languageCode, provider: providerId, model: result.model,
        providerResultId: result.transcriptionId, multiplier,
    }, execution);
    if (completion.outcome === 'partial') throw new ProcessingError(completion.error, completion.processingStatus);

    try {
        await transcriptionService.deleteTranscript(result.transcriptionId);
    } catch (deleteError) {
        logger.error('Failed to delete transcript from provider:', deleteError);
    }
    return completion.outcome === 'continue' ? 'continue' as const : undefined;
}

/** Read-only request checks. Execution repeats them after queueing. */
export async function validateTranscriptionRequest(uid: string, recordingId: string, options?: ManualTranscriptionOptions, source: 'automatic' | 'requested' = 'requested') {
    const parseResult = RecordingIdSchema.safeParse(recordingId);
    if (!parseResult.success) {
        throw new Error('Invalid recording ID');
    }
    const validatedRecordingId = parseResult.data;

    const optionsResult = ManualTranscriptionOptionsSchema.safeParse(options || {});
    if (!optionsResult.success) {
        throw new Error('Invalid transcription options');
    }

    const team = await getTeamSettings();
    const managed = billingEnabled();
    const companyModel = team.enabled ? team.transcriptionModel || defaultTranscriptionModel(team.transcriptionProvider) : undefined;
    if (team.enabled && team.transcriptionMode === 'off') throw new Error('Transcription is disabled by your company administrator.');
    if (team.enabled && ((optionsResult.data.provider && optionsResult.data.provider !== team.transcriptionProvider) ||
        (optionsResult.data.model && optionsResult.data.model !== companyModel))) {
        throw new Error('Transcription settings are managed by your company administrator.');
    }
    if (!uid) {
        throw new Error('Unauthorized');
    }

    const user = await findUserByAuthSubject(uid);
    if (!user) {
        throw new Error('User not found');
    }

    const recording = await getRecordingById(validatedRecordingId, uid);
    if (!recording) throw new Error('Recording not found');
    const hasCorrections = Boolean(recording.transcriptEdit || Object.keys(recording.speakerNames || {}).length || recording.fullTranscript?.some(segment => segment.source));
    if (!recording.transcriptionEnrichmentPending && hasCorrections) {
        const confirmation = optionsResult.data.replaceTranscriptEdits;
        const { transcriptRevision } = await import('./ai-work-plan');
        if (!confirmation || confirmation.expectedVersion !== (recording.transcriptEdit?.version || 0)
            || confirmation.expectedRevision !== transcriptRevision(recording.fullTranscript || [])) {
            throw new Error('This transcript has saved corrections or speaker names. Open the recording in the app and confirm replacing the current edits before transcribing again.');
        }
    }
    const accountProvider = team.enabled ? team.transcriptionProvider : resolveTranscriptionProvider(user);
    let providerId = recording.transcriptionEnrichmentPending
        ? recording.transcriptionProvider || accountProvider
        : team.enabled ? accountProvider : optionsResult.data.provider || accountProvider;
    // Only the dispatcher can choose this path. Recompute before reservation and
    // reject a stale provider instead of using another provider's reserved slot.
    const automatic = source === 'automatic' && !recording.transcriptionEnrichmentPending;
    if (automatic) {
        const selected = team.enabled ? (team.transcriptionMode === 'automatic' ? accountProvider : undefined)
            : automaticTranscriptionProvider(accountProvider, user.transcriptionSettings, recording.duration, managed);
        if (!selected || recording.bulkImportId) throw new Error('Automatic transcription is disabled for this recording.');
        if (optionsResult.data.provider && optionsResult.data.provider !== selected) {
            throw new Error('Transcription settings changed. Review the recording before starting transcription.');
        }
        if (selected !== accountProvider) assertLongRecordingTarget(selected, recording.duration);
        providerId = selected;
    }
    const preferredModel = !managed && providerId === accountProvider ? user.transcriptionSettings?.defaultModel?.trim() : undefined;
    const requestedModel = team.enabled ? companyModel : automatic ? preferredModel : optionsResult.data.model || preferredModel;
    const model = recording.transcriptionEnrichmentPending ? recording.transcriptionModel
        : managed ? managedProvider(providerId, requestedModel).model : requestedModel || defaultTranscriptionModel(providerId);
    if (automatic && optionsResult.data.model && optionsResult.data.model !== model) {
        throw new Error('The transcription model changed. Review the recording before starting transcription.');
    }

    const access = checkUserAccess(user);
    if (!access.allowed) {
        throw new Error(access.reason || 'Account access is unavailable.');
    }

    if (!recording.transcriptionEnrichmentPending && !TranscriptionFactory.isProviderAvailable(providerId)) {
        throw new Error('Selected transcription provider is not configured');
    }
    if (!recording.transcriptionEnrichmentPending) {
        const asyncProvider = asynchronousTranscriptionProvider(providerId, recording.duration);
        if ((asyncProvider === 'soniox' && !serverEnv.SONIOX_WEBHOOK_SECRET) || (asyncProvider === 'elevenlabs' && !serverEnv.ELEVENLABS_WEBHOOK_SECRET)) {
            throw new ProcessingError('The transcription provider callback is not configured.', {
                stage: 'transcription', state: 'blocked', code: 'provider_configuration', retryAction: 'contact_admin', providerOutcome: 'not_started',
            });
        }
    }

    if (recording.transcriptionStatus === 'processing') {
        throw new Error('This recording is already being transcribed');
    }

    if (!isTranscriptionFileSizeAllowed(recording.fileSize)) {
        throw new Error(buildTranscriptionFileSizeError(recording.fileSize));
    }
    if (managed && !recording.transcriptionEnrichmentPending && !isKnownAudioDuration(recording.duration)) {
        throw new Error('The recording duration could not be verified. Re-upload a supported audio file before starting managed transcription.');
    }

    if (managed && !recording.transcriptionEnrichmentPending) assertManagedTranscriptionLimits(providerId, model, recording.duration, recording.fileSize);
    if (!managed && !recording.transcriptionEnrichmentPending && providerId === 'gemini') {
        const limit = providerRecordingLimits(providerId, false, model).maximumAudioSeconds;
        if (limit && recording.duration > limit) throw new Error(`This Gemini model supports recordings up to ${limit / 60} minutes. Choose another provider or split this recording.`);
    }
    const multiplier = recording.transcriptionEnrichmentPending
        ? recording.transcriptionReceipt?.multiplier ?? recording.transcriptionCostMultiplier ?? 1
        : managed ? transcriptionPricing(true)[providerId] : await getProviderMultiplier(providerId);
    const acceptedEnrichment = recording.transcriptionEnrichmentPending && !recording.transcriptRefresh
        && recording.transcriptionReceipt?.readyAt && recording.transcriptionResultAttemptId
        && recording.transcriptionReceipt.sourceAttemptId === recording.transcriptionResultAttemptId;
    if (!acceptedEnrichment) {
        const billableSeconds = recording.transcriptionEnrichmentPending ? 0 : managed
            ? weightedBlocks(recording.duration, multiplier) * 15 : Math.ceil(calculateBilledDuration(recording.duration) * multiplier);
        const transcriptionAccess = checkTranscriptionAccess(user, billableSeconds);
        if (!transcriptionAccess.allowed) throw new Error(transcriptionAccess.reason || 'Transcription limit exceeded');
    }

    return { user, recording, recordingId: validatedRecordingId, providerId, model, multiplier, options: optionsResult.data };
}

function requestFailure(error: unknown, providerExecutionMayHaveStarted = false) {
    const classified = classifyExternalServiceError(error);
    const processingStatus = processingFailure(error, 'transcription', !providerExecutionMayHaveStarted ? 'not_started'
        : ['network', 'timeout', 'upstream_5xx', 'unknown'].includes(classified.errorKind) ? 'unknown' : 'responded');
    return { error: error instanceof Error ? error.message : 'Internal Server Error', processingStatus,
        providerOutcomeUncertain: processingStatus.providerOutcome === 'unknown',
        ...((typeof error === 'object' && error && 'code' in error && error.code === 'transcription_review_required') ? { requiresReview: true } : {}) };
}

/** Public compatibility entry point: enqueue work, never execute a provider call. */
export async function startManualTranscription(uid: string, recordingId: string, options?: ManualTranscriptionOptions): Promise<TranscriptionRequestResult> {
    try {
        if (!uid) throw new Error('Unauthorized');
        const parsedId = RecordingIdSchema.safeParse(recordingId);
        const parsedOptions = ManualTranscriptionOptionsSchema.safeParse(options || {});
        if (!parsedId.success) throw new Error('Invalid recording ID');
        if (!parsedOptions.success) throw new Error('Invalid transcription options');
        const recording = await getRecordingById(parsedId.data, uid);
        if (!recording) throw new Error('Recording not found');
        const { requestTranscription } = await import('@/lib/integrations/jobs');
        return { success: true, ...await requestTranscription(uid, recording, parsedOptions.data, true) };
    } catch (error) { return requestFailure(error); }
}

/** The dispatcher supplies the owned attempt; callers cannot bypass queue admission. */
export async function executeTranscription(uid: string, recordingId: string, options: ManualTranscriptionOptions | undefined, execution: TranscriptionExecution, source: 'automatic' | 'requested' = 'requested'): Promise<TranscriptionRequestResult> {
    let providerExecutionMayHaveStarted = false;
    let providerRetryAfterMs: number | undefined;
    try {
        const { user, recording, recordingId: validatedRecordingId, providerId, model, multiplier } = await validateTranscriptionRequest(uid, recordingId, options, source);
        const { isTranscriptionExecutionAuthorized } = await import('@/lib/integrations/jobs');
        if (!await isTranscriptionExecutionAuthorized(uid, recording, execution)) throw new Error('Transcription execution is no longer authorized');
        const db = await getMongoDb();
        // Remove old callback correlation before a new submission; saved enrichment keeps its provider result.
        if (!recording.transcriptionEnrichmentPending) {
            const cleared = await db.collection(Collections.RECORDINGS).updateOne({ _id: new ObjectId(validatedRecordingId), authSubject: uid,
                ...(execution.slotId !== undefined ? { 'processingLease.kind': 'processing', 'processingLease.jobId': execution.jobId,
                    'processingLease.attemptId': execution.attemptId, 'processingLease.until': { $gt: new Date() } } : {}),
            }, { $unset: { externalTranscriptionId: '', transcriptionResultAttemptId: '' } });
            if (!cleared.matchedCount) throw new Error('Transcription execution is no longer authorized.');
        }
        if (billingEnabled() && execution.slotId !== undefined && !recording.transcriptionEnrichmentPending
            && !await advanceAudioAdmissionPhase(db, execution, 'reserving')) throw new Error('Transcription execution is no longer authorized.');
        const receipt = billingEnabled() && !recording.transcriptionEnrichmentPending
            ? await createTranscriptionReceipt(user, validatedRecordingId, execution.attemptId, providerId, model, recording.duration, recording.fileSize, db)
            : undefined;
        const acceptedMultiplier = receipt?.multiplier ?? multiplier;
        const claimed = await claimRecordingForTranscription(validatedRecordingId, uid, {
            ...(!recording.fullTranscript ? { transcriptionProvider: providerId, transcriptionModel: model,
                transcriptionCostMultiplier: acceptedMultiplier } : {}),
            transcriptionAttemptConfig: { model, multiplier: acceptedMultiplier },
            transcriptionJobId: execution.jobId,
            transcriptionAttemptId: execution.attemptId,
            transcriptionError: '',
            processingStatus: { stage: recording.transcriptionEnrichmentPending ? recording.processingStatus?.stage || 'summary' : 'transcription',
                state: 'running', providerOutcome: 'not_started' },
            ...(receipt ? { transcriptionReceipt: receipt } : {}),
        }, execution.slotId === undefined ? undefined : execution);
        if (!claimed) {
            if (receipt) await releaseTranscriptionReservation(uid, receipt);
            return { error: 'This recording is already being transcribed' };
        }
        logger.info(`[Action/Transcribe] Starting ${providerId} background job for ${validatedRecordingId}`);

        const execute = async () => {
            try {
                const outcome = await runManualTranscriptionJob({
                    recordingId: validatedRecordingId,
                    authSubject: uid,
                    r2Key: recording.r2Key,
                    duration: recording.duration,
                    providerId,
                    model,
                    multiplier: acceptedMultiplier,
                    execution,
                    admissionDb: receipt && execution.slotId !== undefined ? db : undefined,
                });
                if (outcome === 'continue') return outcome;
                logger.info(`[Action/Transcribe] Job completed for ${validatedRecordingId}`);
            } catch (error) {
                const outcome = classifyExternalServiceError(error);
                const latest = await getRecordingById(validatedRecordingId, uid);
                const phase = latest?.transcriptionEnrichmentPending ? latest.processingStatus?.stage || 'summary' : 'transcription';
                if (phase === 'transcription' && error instanceof Error && 'providerRetryAfterMs' in error
                    && typeof error.providerRetryAfterMs === 'number') providerRetryAfterMs = error.providerRetryAfterMs;
                const processingStatus = processingFailure(error, phase,
                    ['auth', 'quota', 'rate_limit', 'validation'].includes(outcome.errorKind) ? 'responded' : 'unknown');
                const transcriptReview = requiresTranscriptReview(processingStatus);
                if (receipt && !transcriptReview && (processingStatus.providerOutcome === 'not_started' || ['auth', 'quota', 'rate_limit', 'validation'].includes(outcome.errorKind))
                    && !await getRecordingById(validatedRecordingId, uid).then(row => row?.transcriptionEnrichmentPending)) {
                    await releaseTranscriptionReservation(uid, receipt);
                }
                logger.error('[Action/Transcribe] Background job failed:', error);
                await logSystemEvent('TRANSCRIPTION_FAILED', toFailureDetails(error, {
                    provider: providerId, recordingId: validatedRecordingId, authSubject: uid, durationSeconds: recording.duration,
                }), validatedRecordingId);
                await updateTranscriptionAttempt(uid, validatedRecordingId, execution, {
                    transcriptionStatus: 'failed',
                    transcriptionError: latest?.transcriptionEnrichmentPending ? 'Transcript saved. AI enrichment needs attention.'
                        : transcriptReview && error instanceof ProcessingError ? error.message : 'Processing failed. Review the provider outcome before retrying.',
                    processingStatus,
                });

                await notifyProcessingOutcome(uid, validatedRecordingId, latest?.transcriptionEnrichmentPending ? 'partial' : 'failed', execution.attemptId);
                throw new ProcessingError(error instanceof Error ? error.message : 'Processing failed', processingStatus);
            }
        };
        // Admission and configuration failures cannot have submitted provider work.
        // After execution starts, preserve conservative handling of unknown outcomes.
        providerExecutionMayHaveStarted = true;
        const outcome = await execute();

        return { success: true, ...(outcome === 'continue' ? { continuation: true } : {}) };
    } catch (error) {
        logger.error('Transcription execution error:', error);
        return { ...requestFailure(error, providerExecutionMayHaveStarted), ...(providerRetryAfterMs ? { providerRetryAfterMs } : {}) };
    }
}

async function saveAsyncSubmission(owner: string, recordingId: string, execution: TranscriptionExecution, providerId: string | undefined, receipt?: TranscriptionReceipt) {
    if (!providerId) throw new Error('Provider submission returned no identifier. Review before retrying.');
    const db = await getMongoDb();
    const saved = await getRecordingById(recordingId, owner);
    if (saved?.transcriptionAttemptId === execution.attemptId) {
        const identified = await db.collection(Collections.RECORDINGS).updateOne({
            _id: new ObjectId(recordingId), authSubject: owner, transcriptionAttemptId: execution.attemptId,
            $or: [{ externalTranscriptionId: { $exists: false } }, { externalTranscriptionId: providerId }],
        }, { $set: { externalTranscriptionId: providerId } });
        if (!identified.matchedCount) throw new Error('The provider submission could not be correlated to this attempt. Review before retrying.');
    }
    if (receipt) await rememberProviderReference(receipt, providerId, db);
}
