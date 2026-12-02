import { TranscriptionSegment } from '@/lib/db/types';

export interface TranscriptionResult {
    text: string;
    languageCode: string;
    segments: TranscriptionSegment[];
    transcriptionId: string;

    // Metadata for debugging/storage
    provider: 'soniox' | 'elevenlabs' | 'gemini' | 'openai_compat';
    model: string;
    /** Provider-reported usage; absence is never treated as a zero-cost request. */
    usage?: { measured: boolean; inputTokens?: number; outputTokens?: number; thoughtTokens?: number;
        cachedInputTokens?: number; requestId?: string; actualModel?: string };
}

export interface TranscribeOptions {
    processingEnvelope?: import('@/lib/transcription/processing-policy').ProcessingTranscriptEnvelope;
    /** Financial correlation only; never audio, transcript, or personal data. */
    billingReceiptId?: string;
    /** Capture incurred usage even when parsing/truncation rejects the transcript. */
    onUsage?: (usage: NonNullable<TranscriptionResult['usage']>) => void | Promise<void>;
    durationSeconds?: number;
    model?: string;
}

export interface TranscribeAsyncOptions extends TranscribeOptions {
    callbackAttemptId?: string;
    webhookMetadata?: {
        recordingId: string;
        authSubject: string;
        jobId?: string;
        attemptId?: string;
    };
}

export interface TranscribeAsyncResult {
    requestId: string;
    transcriptionId?: string;
    message: string;
}

export interface ITranscriptionService {
    /**
     * Transcribe audio file from a URL.
     * @param fileUrl Accessible URL of the audio file (e.g. presigned S3/R2 url)
     */
    transcribe(fileUrl: string, options?: TranscribeOptions): Promise<TranscriptionResult>;

    /**
     * Delete transcription data from the provider (if applicable/required for privacy).
     * @param transcriptionId The ID returned in the TranscriptionResult
     */
    deleteTranscript(transcriptionId: string): Promise<void>;
}
