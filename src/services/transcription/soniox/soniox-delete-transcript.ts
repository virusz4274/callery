import { transcriptionProviderV1Url } from '../provider-url';
import { logger } from '@/lib/logger';
import { resolveExternalServiceIncident, safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import type { SonioxConfig } from './soniox-api-types';

export async function deleteTranscript(config: SonioxConfig, transcriptionId: string): Promise<void> {
    if (!transcriptionId) {
        return;
    }

    try {
        const response = await fetch(transcriptionProviderV1Url(config.baseUrl, `transcriptions/${encodeURIComponent(transcriptionId)}`), {
            method: 'DELETE',
            signal: AbortSignal.timeout(5000),
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
            },
        });

        if (!response.ok) {
            await response.body?.cancel();
            if (response.status === 404) {
                logger.warn(`[Soniox] Transcript ${transcriptionId} not found (already deleted?)`);
                return;
            }
            logger.error(`[Soniox] Failed to delete transcript: ${response.status}`);
            const apiError = new Error(`Failed to delete Soniox transcript: ${response.status}`) as Error & { status?: number };
            apiError.status = response.status;
            await safelyReportExternalServiceIncident({
                provider: 'soniox',
                service: 'Soniox API',
                operation: 'delete_transcript',
                error: apiError,
                context: {
                    transcriptionId,
                },
                notifyAdmins: true,
            });
            return;
        }

        await resolveExternalServiceIncident({
            provider: 'soniox',
            operation: 'delete_transcript',
        }).catch(() => logger.warn('Could not clear the previous transcription incident.'));
    } catch (error) {
        logger.error('[Soniox] Delete Error:', error);
        await safelyReportExternalServiceIncident({
            provider: 'soniox',
            service: 'Soniox API',
            operation: 'delete_transcript',
            error,
            context: {
                transcriptionId,
            },
            notifyAdmins: true,
        });
    }
}
