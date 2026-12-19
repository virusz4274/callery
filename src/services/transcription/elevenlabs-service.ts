import { transcriptionProviderV1Url } from './provider-url';
import { readBoundedTranscriptionText } from './response';
import { submissionThrottle } from '@/lib/transcription/provider-cooldowns';

import { ITranscriptionService, TranscriptionResult, TranscribeOptions, TranscribeAsyncOptions, TranscribeAsyncResult } from './types';
import { TranscriptionSegment, TranscriptionWord } from '@/lib/db/types';
import { resolveExternalServiceIncident, safelyReportExternalServiceIncident } from '@/lib/external-service-incidents';
import { serverEnv } from '@/lib/config';
import { logger } from '@/lib/logger';

interface ElevenLabsWord {
    text: string;
    start: number;
    end: number;
    speaker_id?: string;
    type?: string;
    logprob?: number;
}

export class ElevenLabsService implements ITranscriptionService {
    private apiKey: string;
    private baseUrl: string;
    private model: string;
    public readonly provider = 'elevenlabs';

    constructor() {
        this.apiKey = serverEnv.ELEVENLABS_API_KEY;
        this.baseUrl = serverEnv.ELEVENLABS_API_BASE_URL;
        this.model = serverEnv.ELEVENLABS_MODEL_ID;
    }

    async transcribe(fileUrl: string, options?: TranscribeOptions): Promise<TranscriptionResult> {
        if (!this.apiKey) {
            const configError = new Error('ELEVENLABS_API_KEY is not defined');
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'ElevenLabs',
                operation: 'transcribe',
                error: configError,
                notifyAdmins: true,
            });
            throw configError;
        }

        // Allow model override if passed, otherwise default
        const modelToUse = options?.model || this.model;

        try {
            logger.info(`[ElevenLabs] Requesting transcription (model: ${modelToUse})`);

            const formData = new FormData();
            formData.append('model_id', modelToUse);
            formData.append('source_url', fileUrl);
            formData.append('diarize', 'true');

            const response = await fetch(transcriptionProviderV1Url(this.baseUrl, 'speech-to-text'), {
                method: 'POST',
                headers: {
                    'xi-api-key': this.apiKey,
                },
                body: formData,
            });

            if (!response.ok) {
                await response.body?.cancel();

                if (response.status === 401) {
                    const authError = new Error('ElevenLabs API Auth failed') as Error & { status?: number };
                    authError.status = response.status;
                    throw authError;
                }

                const apiError = new Error(`ElevenLabs request returned HTTP ${response.status}.`) as Error & { status?: number; providerRetryAfterMs?: number };
                apiError.status = response.status;
                apiError.providerRetryAfterMs = submissionThrottle(response.status, response.headers.get('retry-after'));
                throw apiError;
            }

            const data = await response.json();

            // Map the response
            const segments = this.processWordsIntoSegments(data.words || []);
            if (!segments.some(segment => segment.text.trim()) && typeof data.text === 'string' && data.text.trim()) {
                segments.splice(0, segments.length, { speakerId: 'Unknown', text: data.text, words: [] });
            }
            const language = data.language_code || 'en'; // default if missing
            const transcriptionId = data.transcription_id || `el_${Date.now()}`; // Fallback ID if not returned in sync mode

            logger.info(`[ElevenLabs] Success. ${segments.length} segments. Language: ${language}`);
            await resolveExternalServiceIncident({
                provider: this.provider,
                operation: 'transcribe',
            }).catch(() => logger.warn('Could not clear the previous transcription incident.'));

            return {
                text: data.text || segments.map(s => s.text).join(' '),
                languageCode: language,
                segments: segments,
                transcriptionId,
                provider: 'elevenlabs',
                model: modelToUse
            };

        } catch (error) {
            logger.error('[ElevenLabs] Transcription Error:', error);
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'ElevenLabs',
                operation: 'transcribe',
                error,
                context: {
                    model: modelToUse,
                },
                notifyAdmins: true,
            });
            throw error;
        }
    }

    /**
     * Start an async transcription that will deliver results via webhook.
     * Returns immediately with a request ID for correlation.
     */
    async transcribeAsync(fileUrl: string, options?: TranscribeAsyncOptions): Promise<TranscribeAsyncResult> {
        if (!this.apiKey) {
            const configError = new Error('ELEVENLABS_API_KEY is not defined');
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'ElevenLabs',
                operation: 'transcribe_async',
                error: configError,
                notifyAdmins: true,
            });
            throw configError;
        }

        const modelToUse = options?.model || this.model;

        try {
            logger.info(`[ElevenLabs] Starting ASYNC transcription (model: ${modelToUse})`);

            const formData = new FormData();
            formData.append('model_id', modelToUse);
            formData.append('source_url', fileUrl);
            formData.append('diarize', 'true');
            formData.append('webhook', 'true');
            const webhookId = serverEnv.ELEVENLABS_WEBHOOK_ID;
            if (webhookId) formData.append('webhook_id', webhookId);

            // Include metadata for webhook correlation
            if (options?.webhookMetadata) {
                formData.append('webhook_metadata', JSON.stringify(options.webhookMetadata));
            }

            const response = await fetch(transcriptionProviderV1Url(this.baseUrl, 'speech-to-text'), {
                method: 'POST',
                headers: {
                    'xi-api-key': this.apiKey,
                },
                body: formData,
                signal: AbortSignal.timeout(20_000),
            });

            if (!response.ok) {
                await response.body?.cancel();
                const apiError = new Error(`ElevenLabs submission returned HTTP ${response.status}.`) as Error & { status?: number; providerRetryAfterMs?: number };
                apiError.status = response.status;
                apiError.providerRetryAfterMs = submissionThrottle(response.status, response.headers.get('retry-after'));
                throw apiError;
            }

            const data = JSON.parse(await readBoundedTranscriptionText(response, 32 * 1024));
            const requestId = typeof data?.request_id === 'string' ? data.request_id : '';
            const transcriptionId = typeof data?.transcription_id === 'string' ? data.transcription_id : undefined;
            if (!requestId && !transcriptionId) throw new Error('ElevenLabs returned no transcription identifier.');

            logger.info('[ElevenLabs] Async request submitted');
            await resolveExternalServiceIncident({
                provider: this.provider,
                operation: 'transcribe_async',
            }).catch(() => {});

            return {
                requestId,
                transcriptionId,
                message: data.message || 'Transcription queued for processing',
            };

        } catch (error) {
            logger.error('[ElevenLabs] Async Transcription Error:', error);
            await safelyReportExternalServiceIncident({
                provider: this.provider,
                service: 'ElevenLabs',
                operation: 'transcribe_async',
                error,
                context: {
                    model: modelToUse,
                },
                notifyAdmins: true,
            });
            throw error;
        }
    }

    async deleteTranscript(): Promise<void> {
        // Provider deletion requires a verified transcript ID. The local reference
        // can instead be an async request ID or a generated sync result ID.
    }

    private formatSpeakerId(speakerId: string | undefined): string {
        if (!speakerId) return 'Unknown';
        return speakerId.replace('_', ' ').replace(/\b\w/g, c => c.toUpperCase()); // "speaker_1" -> "Speaker 1"
    }

    private processWordsIntoSegments(words: ElevenLabsWord[]): TranscriptionSegment[] {
        const segments: TranscriptionSegment[] = [];
        if (!words || words.length === 0) return segments;

        let currentSegment: TranscriptionSegment | null = null;
        let currentSpeakerId: string | null = null;

        for (const word of words) {
            // ElevenLabs word: { text: "Hello", start: 0.1, end: 0.5, speaker_id: "speaker_1", type: "word" }
            const wordSpeakerId = word.speaker_id || 'unknown';

            // Start new segment when speaker changes
            if (!currentSegment || wordSpeakerId !== currentSpeakerId) {
                if (currentSegment) {
                    segments.push(currentSegment);
                }
                currentSpeakerId = wordSpeakerId;
                currentSegment = {
                    speakerId: this.formatSpeakerId(wordSpeakerId),
                    text: '',
                    start: word.start || 0,
                    end: word.end || 0,
                    words: [],
                };
            }

            // Map to internal structure
            const mappedWord: TranscriptionWord = {
                text: word.text,
                start: word.start,
                end: word.end,
                speakerId: wordSpeakerId,
                // confidence: word.logprob ? Math.exp(word.logprob) : undefined // optional mapping
            };

            currentSegment.words.push(mappedWord);
            currentSegment.text += (currentSegment.text ? ' ' : '') + word.text;
            currentSegment.end = word.end || currentSegment.end;
        }

        if (currentSegment) {
            segments.push(currentSegment);
        }

        return segments;
    }
}
