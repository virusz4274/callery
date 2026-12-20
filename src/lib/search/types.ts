/** Browser-safe search contracts. Times are present only when supplied by transcription. */
export interface SemanticSearchInput {
    archiveState?: import('@/lib/recording-metadata').ArchiveState;
    isStarred?: boolean;
    tags?: string[];
    query: string;
    page?: number;
    pageSize?: number;
    /** Keep the first page's ranking when moving through the same search. */
    expectedMode?: 'vector' | 'fallback';
    contactId?: string;
    startDate?: string;
    endDate?: string;
}

export interface SemanticSearchMatch {
    /** Each underlying segment span, so a reader can follow the entire passage. */
    sources?: PassageSource[];
    text: string;
    segmentIndex: number;
    /** UTF-16 offset of the match within the starting segment. */
    offset?: number;
    start?: number;
    end?: number;
    transcriptRevision: string;
}

export interface SearchCoverage {
    ready: number;
    pending: number;
    failed: number;
    total: number;
}

export class SearchModeChangedError extends Error {
    constructor() {
        super('Search by meaning is unavailable. Retry this page or run the search again to start with keyword matches.');
    }
}
export type SearchIndexingScope = Omit<SemanticSearchInput, 'query' | 'page' | 'pageSize' | 'expectedMode'>;
export interface SearchIndexingStatus {
    eligible: number;
    available?: number;
    queued: number;
    running: number;
    needsReview: number;
    ready: boolean;
    message: string;
    batchSize: number;
}

export interface RecordingSearchIndex {
    generation: string;
    transcriptRevision: string;
    profileId: string;
    state: 'pending' | 'indexing' | 'ready' | 'failed';
    totalPassages: number;
    completedPassages: number;
}

export interface PassageSource {
    segmentIndex: number;
    /** UTF-16 offsets in the original segment, end exclusive. */
    from: number;
    to: number;
}

export interface EmbeddingProfile {
    id: string;
    provider: 'gemini' | 'openai_compat';
    model: string;
    dimensions: number;
    adapterVersion: 1;
    chunkerVersion: 1;
    countBasis: 'provider_tokenizer' | 'utf8_byte_bound';
}

export interface TranscriptPassage {
    ordinal: number;
    text: string;
    sources: PassageSource[];
    start?: number;
    end?: number;
    inputTokens: number;
}
