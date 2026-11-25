/** Immutable service limits shared by transcription and bundled AI execution.
 * These describe supported requests, independently of billing or provider prices.
 */
export interface ProcessingTranscriptEnvelope {
    maxResponseBytes: number;
    maxSourceTextBytes: number;
    maxSegments: number;
    maxWords: number;
    maxSummaryLeaves: number;
    maxReduceLevels: number;
    maxTransliterationChunks: number;
    maxAsrOutputTokens?: number;
}

export interface ProcessingAiModel {
    provider: string;
    model: string;
    embeddingProfile?: import('@/lib/search/types').EmbeddingProfile;
}

export type AiStep = 'summary' | 'transliteration' | 'embedding';
export const CURRENT_AI_PLANNER_VERSION = 2;
export type AiPlannerVersion = typeof CURRENT_AI_PLANNER_VERSION;
