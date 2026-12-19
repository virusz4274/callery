import { transcriptionProviderV1Url } from '../provider-url';
import { logger } from '@/lib/logger';
import { resolveExternalServiceIncident, safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import type { SonioxConfig, SonioxTranscriptionStatus } from './soniox-api-types';
import { parseSonioxTranscript } from './processing';
import { defaultTranscriptEnvelope } from '@/lib/transcription/ai-work-plan';
import { readBoundedTranscriptionText } from '../response';
import { ProcessingError } from '@/lib/transcription/processing-errors';

export async function pollCompletedTranscript(
    config: SonioxConfig,
    transcriptionId: string,
    durationSeconds?: number,
    maximumResponseBytes?: number,
): Promise<ReturnType<typeof parseSonioxTranscript>> {
    const initialWaitMs = durationSeconds ? Math.min(durationSeconds * 0.3 * 1000, 30000) : 2000;
    const safeWaitMs = Math.max(initialWaitMs, 2000);

    logger.debug(
        `[Soniox] Smart Polling: Waiting ${safeWaitMs}ms before first check (Duration: ${durationSeconds || '?'}s)`
    );

    let resultData: ReturnType<typeof parseSonioxTranscript> | null = null;
    let attempts = 0;
    const maxAttempts = 500;
    let failures = 0;
    let delayMs = 2000;

    try {
        await new Promise((resolve) => setTimeout(resolve, safeWaitMs));

        while (attempts < maxAttempts) {
            if (attempts > 0) {
                await new Promise((resolve) => setTimeout(resolve, delayMs));
            }
            attempts++;

            const pollResponse = await fetch(transcriptionProviderV1Url(config.baseUrl, `transcriptions/${encodeURIComponent(transcriptionId)}`), {
                method: 'GET',
                signal: AbortSignal.timeout(60_000),
                headers: { Authorization: `Bearer ${config.apiKey}` },
            });

            if (!pollResponse.ok) {
                await pollResponse.body?.cancel();
                const status = pollResponse.status;
                const header = pollResponse.headers.get('retry-after');
                const requested = header && /^\d+$/.test(header) ? Number(header) * 1000 : header ? Date.parse(header) - Date.now() : NaN;
                const retryable = status === 408 || status === 429 || status >= 500;
                failures++;
                // A rejected status read does not establish what happened to the submitted audio.
                if (!retryable || failures >= 4 || requested > 30_000) {
                    throw new ProcessingError(`Soniox status check failed (HTTP ${status}). Review the existing submission before retrying.`, {
                        stage: 'transcription', state: 'needs_review', code: 'provider_status_unavailable',
                        retryAction: 'review_provider', providerOutcome: 'unknown',
                    });
                }
                delayMs = Math.max(2000 * 2 ** (failures - 1), Number.isFinite(requested) ? requested : 0);
                continue;
            }
            failures = 0;
            delayMs = 2000;

            const { status } = JSON.parse(await readBoundedTranscriptionText(pollResponse, 64 * 1024)) as { status: SonioxTranscriptionStatus };

            if (status === 'completed') {
                logger.info(`[Soniox] Transcription status is COMPLETED at attempt ${attempts}. Fetching full transcript...`);

                const transcriptResponse = await fetch(transcriptionProviderV1Url(config.baseUrl, `transcriptions/${encodeURIComponent(transcriptionId)}/transcript`), {
                    method: 'GET',
                    signal: AbortSignal.timeout(60_000),
                    headers: { Authorization: `Bearer ${config.apiKey}` },
                });

                if (!transcriptResponse.ok) {
                    await transcriptResponse.body?.cancel();
                    const apiError = new Error(`Failed to fetch Soniox transcript data: HTTP ${transcriptResponse.status}.`) as Error & {
                        status?: number;
                        incidentReported?: boolean;
                    };
                    apiError.status = transcriptResponse.status;
                    await safelyReportExternalServiceIncident({
                        provider: 'soniox',
                        service: 'Soniox API',
                        operation: 'poll_transcript',
                        error: apiError,
                        context: {
                            transcriptionId,
                        },
                        notifyAdmins: true,
                    });
                    apiError.incidentReported = true;
                    throw apiError;
                }

                const responseLimit = maximumResponseBytes || defaultTranscriptEnvelope(durationSeconds || 60).maxResponseBytes;
                resultData = parseSonioxTranscript(JSON.parse(await readBoundedTranscriptionText(transcriptResponse, responseLimit)), transcriptionId);
                logger.info(`[Soniox] Successfully fetched transcript data. Segments: ${resultData.segments.length}`);
                await resolveExternalServiceIncident({
                    provider: 'soniox',
                    operation: 'poll_transcript',
                }).catch(() => logger.warn('Could not clear the previous transcription incident.'));
                break;
            }

            if (status === 'error') {
                const pollingError = new ProcessingError('Soniox reported a terminal transcription error.', {
                    stage: 'transcription', state: 'failed', code: 'provider_rejected', retryAction: 'retry_transcription', providerOutcome: 'responded',
                }) as ProcessingError & { incidentReported?: boolean };
                await safelyReportExternalServiceIncident({
                    provider: 'soniox',
                    service: 'Soniox API',
                    operation: 'poll_transcript',
                    error: pollingError,
                    context: {
                        transcriptionId,
                        pollingStatus: status,
                    },
                    notifyAdmins: true,
                });
                pollingError.incidentReported = true;
                throw pollingError;
            }

            if (attempts % 10 === 0) {
                logger.debug(`[Soniox] Still waiting for ${transcriptionId}... (Status: ${status})`);
            }
        }

        if (!resultData) {
            logger.error(`[Soniox] Polling timed out or failed after ${attempts} attempts`);
            const timeoutError = new Error('Transcription timed out or did not complete successfully.') as Error & {
                incidentReported?: boolean;
            };
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'poll_transcript',
                error: timeoutError,
                context: {
                    transcriptionId,
                    attempts,
                },
                notifyAdmins: true,
            });
            timeoutError.incidentReported = true;
            throw timeoutError;
        }

        return resultData;
    } catch (error) {
        if (!(error instanceof Error && 'incidentReported' in error && error.incidentReported)) {
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'poll_transcript',
                error,
                context: {
                    transcriptionId,
                    attempts,
                },
                notifyAdmins: true,
            });
        }
        throw error;
    }
}
