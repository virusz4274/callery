import { transcriptionProviderV1Url } from '../provider-url';
import { submissionThrottle } from '@/lib/transcription/provider-cooldowns';
import { logger } from '@/lib/logger';
import { resolveExternalServiceIncident, safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import { getConfiguredPublicAppOrigin } from '@/lib/public-url';
import type { TranscribeAsyncOptions, TranscribeAsyncResult } from '../types';
import type { SonioxConfig } from './soniox-api-types';
import { env } from '@/lib/env';
import { readBoundedTranscriptionText } from '../response';

export async function startAsyncTranscription(
    config: SonioxConfig,
    fileUrl: string,
    options?: TranscribeAsyncOptions,
    model?: string
): Promise<TranscribeAsyncResult> {
    const modelToUse = options?.model || model;
    const appUrl = getConfiguredPublicAppOrigin();
    const webhookSecret = env.SONIOX_WEBHOOK_SECRET;

    if (!webhookSecret) {
        throw new Error('SONIOX_WEBHOOK_SECRET must be configured for async Soniox transcription');
    }

    let webhookUrl = `${appUrl}/api/webhooks/soniox`;
    if (options?.callbackAttemptId) {
        webhookUrl += `?${new URLSearchParams({ attempt: options.callbackAttemptId }).toString()}`;
    } else if (options?.webhookMetadata) {
        const params = new URLSearchParams();
        params.set('recordingId', options.webhookMetadata.recordingId);
        params.set('authSubject', options.webhookMetadata.authSubject);
        if (options.webhookMetadata.jobId) params.set('jobId', options.webhookMetadata.jobId);
        if (options.webhookMetadata.attemptId) params.set('attemptId', options.webhookMetadata.attemptId);
        webhookUrl += `?${params.toString()}`;
    }

    const reference = options?.callbackAttemptId ?? options?.billingReceiptId;
    const requestBody: Record<string, unknown> = {
        audio_url: fileUrl,
        ...(reference ? { client_reference_id: reference } : {}),
        model: modelToUse,
        enable_speaker_diarization: true,
        webhook_url: webhookUrl,
    };

    requestBody.webhook_auth_header_name = 'X-Soniox-Secret';
    requestBody.webhook_auth_header_value = webhookSecret;

    try {
        const response = await fetch(transcriptionProviderV1Url(config.baseUrl, 'transcriptions'), {
            method: 'POST',
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
                'Content-Type': 'application/json',
            },
            body: JSON.stringify(requestBody),
            signal: AbortSignal.timeout(20_000),
        });

        if (!response.ok) {
            await response.body?.cancel();
            const apiError = new Error(`Soniox submission returned HTTP ${response.status}.`) as Error & {
                status?: number;
                providerRetryAfterMs?: number;
                incidentReported?: boolean;
            };
            apiError.status = response.status;
            apiError.providerRetryAfterMs = submissionThrottle(response.status, response.headers.get('retry-after'));
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'start_async_transcription',
                error: apiError,
                context: {
                    model: modelToUse,
                },
                notifyAdmins: true,
            });
            apiError.incidentReported = true;
            throw apiError;
        }

        const data = JSON.parse(await readBoundedTranscriptionText(response, 32 * 1024));
        const transcriptionId = data?.id;
        if (typeof transcriptionId !== 'string' || !transcriptionId.trim()) throw new Error('Soniox returned no transcription identifier.');

        logger.info(`[Soniox] Async request submitted. Transcription ID: ${transcriptionId}`);
        await resolveExternalServiceIncident({
            provider: 'soniox',
            operation: 'start_async_transcription',
        }).catch(() => {});

        return {
            requestId: transcriptionId,
            transcriptionId,
            message: 'Transcription queued for processing',
        };
    } catch (error) {
        if (!(error instanceof Error && 'incidentReported' in error && error.incidentReported)) {
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'start_async_transcription',
                error,
                context: {
                    model: modelToUse,
                },
                notifyAdmins: true,
            });
        }
        throw error;
    }
}
