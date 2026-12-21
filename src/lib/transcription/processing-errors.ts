import { ProcessingPausedError } from '@/lib/processing-pause';
import { BillingSyncPendingError, OperatingFundingUnavailableError } from '@/lib/billing/local-usage-errors';
import { PostpaidUsageBlockedError } from '@/lib/billing/postpaid-usage';
import { classifyExternalServiceError } from '@/lib/external-service-incident-classification';

export type ProcessingStage = 'transcription' | 'summary' | 'transliteration' | 'embedding' | 'completed';
export type ProcessingState = 'running' | 'blocked' | 'failed' | 'needs_review' | 'completed';
export type ProcessingRetryAction = 'retry_transcription' | 'resume_enrichment' | 'review_provider' | 'contact_admin' | 'none';
export type ProviderOutcome = 'not_started' | 'responded' | 'unknown';

/** Public processing metadata contains no provider payload, transcript or credentials. */
export interface ProcessingStatus {
    stage: ProcessingStage;
    state: ProcessingState;
    code?: string;
    retryAction?: ProcessingRetryAction;
    providerOutcome?: ProviderOutcome;
}

export class ProcessingError extends Error {
    readonly processingStatus: ProcessingStatus;
    constructor(message: string, details: ProcessingStatus) {
        super(message);
        this.name = 'ProcessingError';
        this.processingStatus = { ...details };
    }
}

export function emptyTranscriptError() {
    return new ProcessingError('The provider returned no transcript text. Review this recording before retrying.', {
        stage: 'transcription', state: 'needs_review', code: 'empty_transcript',
        retryAction: 'contact_admin', providerOutcome: 'responded',
    });
}

/** A provider responded, but no transcript could be accepted or billed. */
export function requiresTranscriptReview(status?: ProcessingStatus) {
    return status?.stage === 'transcription' && status.state === 'needs_review'
        && status.providerOutcome === 'responded' && status.retryAction === 'contact_admin';
}

export class EnrichmentSliceComplete extends Error {
    constructor() { super('This enrichment slice reached its work budget.'); }
}

/** Preserve an authoritative step outcome; only genuinely unknown calls need review. */
export function processingFailure(error: unknown, fallbackStage: ProcessingStage = 'transcription', fallbackOutcome: ProviderOutcome = 'unknown'): ProcessingStatus {
    if (error instanceof ProcessingError) return { ...error.processingStatus };
    if (error instanceof ProcessingPausedError) return { stage: fallbackStage, state: 'blocked', code: error.code,
        retryAction: fallbackStage === 'transcription' ? 'retry_transcription' : 'resume_enrichment', providerOutcome: 'not_started' };
    if (error instanceof OperatingFundingUnavailableError) return { stage: fallbackStage, state: 'blocked',
        code: error.code, retryAction: 'contact_admin', providerOutcome: 'not_started' };
    if (error instanceof BillingSyncPendingError || error instanceof PostpaidUsageBlockedError) return { stage: fallbackStage, state: 'blocked', code: error.code,
        retryAction: fallbackStage === 'transcription' ? 'retry_transcription' : 'resume_enrichment', providerOutcome: 'not_started' };
    const classification = classifyExternalServiceError(error);
    if (fallbackOutcome === 'responded' && (classification.errorKind === 'quota' || classification.errorKind === 'rate_limit')) {
        return { stage: fallbackStage, state: 'failed', code: 'provider_quota',
            retryAction: fallbackStage === 'transcription' ? 'retry_transcription' : 'resume_enrichment', providerOutcome: 'responded' };
    }
    if (fallbackOutcome !== 'unknown' && classification.errorKind === 'auth') return { stage: fallbackStage, state: 'blocked', code: 'provider_configuration', retryAction: 'contact_admin', providerOutcome: fallbackOutcome };
    const uncertain = fallbackOutcome === 'unknown';
    return { stage: fallbackStage, state: uncertain ? 'needs_review' : 'failed',
        code: uncertain ? 'provider_outcome_unknown' : fallbackOutcome === 'not_started' ? 'processing_not_started' : 'provider_rejected',
        retryAction: uncertain ? 'review_provider' : fallbackStage === 'transcription' ? 'retry_transcription' : 'resume_enrichment',
        providerOutcome: fallbackOutcome };
}

export function enrichmentNeedsResume(status?: ProcessingStatus): boolean {
    return Boolean(status && status.stage !== 'transcription' && status.stage !== 'completed'
        && status.state !== 'completed' && status.retryAction === 'resume_enrichment');
}
