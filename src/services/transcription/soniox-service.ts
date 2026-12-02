import {
    ITranscriptionService,
    TranscribeAsyncOptions,
    TranscribeAsyncResult,
    TranscribeOptions,
    TranscriptionResult,
} from './types';
import { safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import { serverEnv } from '@/lib/config';
import { logger } from '@/lib/logger';
import { deleteTranscript as deleteSonioxTranscript, pollCompletedTranscript, startAsyncTranscription, startTranscription } from '@/services/transcription/soniox/api';

export class SonioxService implements ITranscriptionService {
    private apiKey: string;
    private baseUrl: string;
    private model: string;
    public readonly provider = 'soniox';

    constructor() {
        this.apiKey = serverEnv.SONIOX_API_KEY;
        this.baseUrl = serverEnv.SONIOX_API_BASE_URL;
        this.model = serverEnv.SONIOX_MODEL_ID;
    }

    private getConfig() {
        return {
            apiKey: this.apiKey,
            baseUrl: this.baseUrl,
        };
    }

    async transcribe(fileUrl: string, options?: TranscribeOptions): Promise<TranscriptionResult> {
        if (!this.apiKey) {
            const configError = new Error('SONIOX_API_KEY is not defined');
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'Soniox API',
                operation: 'transcribe',
                error: configError,
                notifyAdmins: true,
            });
            throw configError;
        }

        const durationSeconds = options?.durationSeconds;
        const modelToUse = options?.model || this.model;

        try {
            logger.debug('[Soniox] Requesting transcription');

            const transcriptionId = await startTranscription(this.getConfig(), fileUrl, modelToUse, options?.billingReceiptId);
            logger.info(`[Soniox] Started transcription ID: ${transcriptionId}`);

            const result = await pollCompletedTranscript(this.getConfig(), transcriptionId, durationSeconds, options?.processingEnvelope?.maxResponseBytes);
            logger.info(`[Soniox] Processed ${result.segments.length} segments. Language: ${result.languageCode}`);

            return {
                ...result,
                transcriptionId,
                provider: 'soniox',
                model: modelToUse,
            };
        } catch (error) {
            logger.error('[Soniox] Transcription Error:', error);
            throw error;
        }
    }

    async transcribeAsync(fileUrl: string, options?: TranscribeAsyncOptions): Promise<TranscribeAsyncResult> {
        if (!this.apiKey) {
            const configError = new Error('SONIOX_API_KEY is not defined');
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'Soniox API',
                operation: 'transcribe_async',
                error: configError,
                notifyAdmins: true,
            });
            throw configError;
        }

        const modelToUse = options?.model || this.model;

        try {
            logger.info(`[Soniox] Starting ASYNC transcription (model: ${modelToUse})`);
            return await startAsyncTranscription(this.getConfig(), fileUrl, modelToUse, options);
        } catch (error) {
            logger.error('[Soniox] Async Transcription Error:', error);
            throw error;
        }
    }

    async deleteTranscript(transcriptionId: string): Promise<void> {
        await deleteSonioxTranscript(this.getConfig(), transcriptionId);
    }
}
