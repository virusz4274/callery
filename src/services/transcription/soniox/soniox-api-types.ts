export type SonioxConfig = {
    apiKey: string;
    baseUrl: string;
};

export type SonioxTranscriptionStatus = 'queued' | 'processing' | 'completed' | 'error';

export interface SonioxTranscriptToken {
    text: string;
    speaker?: string;
    language?: string;
    start_ms?: number;
    end_ms?: number;
    confidence?: number;
}

export interface SonioxTranscript {
    id: string;
    text: string;
    tokens?: SonioxTranscriptToken[];
}

export interface SonioxWebhookPayload {
    id: string;
    status: Extract<SonioxTranscriptionStatus, 'completed' | 'error'>;
}
