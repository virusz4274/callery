import { transcriptionProviderV1Url } from '../provider-url';
import { logSystemEvent } from '@/lib/db/system-log';
import { resolveExternalServiceIncident, safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import { logger } from '@/lib/logger';
import { submissionThrottle } from '@/lib/transcription/provider-cooldowns';
import { readBoundedTranscriptionText } from '../response';
import type { SonioxConfig } from './soniox-api-types';

export async function startTranscription(
    config: SonioxConfig,
    fileUrl: string,
    model: string,
    billingReceiptId?: string
): Promise<string> {
    try {
        const response = await fetch(transcriptionProviderV1Url(config.baseUrl, 'transcriptions'), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify({
                audio_url: fileUrl,
                ...(billingReceiptId ? { client_reference_id: billingReceiptId } : {}),
                model,
                enable_speaker_diarization: true,
                enable_language_identification: true,
            }),
            signal: AbortSignal.timeout(20_000),
        });

        if (!response.ok) {
            const quota = response.status === 402 || response.status === 429 || response.status === 403
                && /quota/i.test(await readBoundedTranscriptionText(response, 16 * 1024).catch(() => ''));
            if (response.status !== 403) await response.body?.cancel();
            logger.error(`[Soniox] Submission returned HTTP ${response.status}.`);
            const apiError = new Error(quota ? 'Transcription service temporarily unavailable due to quota limits.'
                : `Soniox submission returned HTTP ${response.status}.`) as Error & {
                status?: number;
                incidentReported?: boolean;
                providerRetryAfterMs?: number;
            };
            apiError.status = response.status;
            apiError.providerRetryAfterMs = submissionThrottle(response.status, response.headers.get('retry-after'));

            if (quota) {
                await logSystemEvent(
                    'SONIOX_BILLING_ERROR',
                    {
                        status: response.status,
                        error: 'Provider quota or throttling response.',
                        timestamp: new Date().toISOString(),
                    },
                    'SONIOX_SERVICE',
                    'SYSTEM'
                );

            }

            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'start_transcription',
                error: apiError,
                context: {
                    model,
                },
                notifyAdmins: true,
            });
            apiError.incidentReported = true;

            throw apiError;
        }

        const data = JSON.parse(await readBoundedTranscriptionText(response, 32 * 1024));
        if (typeof data?.id !== 'string' || !data.id.trim()) {
            logger.error('[Soniox] Submission did not return a transcription ID.');
            throw new Error('No transcription_id returned from Soniox');
        }

        await resolveExternalServiceIncident({
            provider: 'soniox',
            operation: 'start_transcription',
        }).catch(() => logger.warn('Could not clear the previous transcription incident.'));

        return data.id;
    } catch (error) {
        if (!(error instanceof Error && 'incidentReported' in error && error.incidentReported)) {
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'start_transcription',
                error,
                context: {
                    model,
                },
                notifyAdmins: true,
            });
        }
        throw error;
    }
}
