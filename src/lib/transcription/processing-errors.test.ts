import test from 'node:test';
import assert from 'node:assert/strict';
import { ProcessingError, enrichmentNeedsResume, processingFailure } from './processing-errors';
import { BillingSyncPendingError } from '@/lib/billing/local-usage-errors';
import { PostpaidUsageBlockedError } from '@/lib/billing/postpaid-usage';

test('known pre-call funding or configuration blocks preserve the affected enrichment stage', () => {
    const error = new ProcessingError('The saved bundle cannot fund this call.', {
        stage: 'transliteration', state: 'blocked', code: 'processing_budget',
        retryAction: 'resume_enrichment', providerOutcome: 'not_started',
    });
    assert.deepEqual(processingFailure(error), error.processingStatus);
    assert.equal(enrichmentNeedsResume(processingFailure(error)), true);
});

test('unknown provider outcomes require review while known rejections remain retryable', () => {
    const unknown = processingFailure(new Error('Connection lost'), 'summary', 'unknown');
    assert.equal(unknown.state, 'needs_review');
    assert.equal(unknown.retryAction, 'review_provider');
    assert.equal(enrichmentNeedsResume(unknown), false);
    const rejected = processingFailure(new Error('Rejected'), 'summary', 'responded');
    assert.equal(rejected.state, 'failed');
    assert.equal(enrichmentNeedsResume(rejected), true);
    assert.equal(enrichmentNeedsResume({ stage: 'completed', state: 'completed', retryAction: 'none' }), false);
});

test('postpaid restrictions are safe local billing blocks', () => {
    const status = processingFailure(new PostpaidUsageBlockedError('Review billing to continue.'), 'transcription');
    assert.equal(status.code, 'postpaid_usage_blocked');
    assert.equal(status.providerOutcome, 'not_started');
    assert.equal(status.retryAction, 'retry_transcription');
});

test('billing synchronization and provider quota have distinct safe retry states', () => {
    assert.equal(processingFailure(new BillingSyncPendingError(), 'summary').code, 'billing_sync_pending');
    const quota = processingFailure(Object.assign(new Error('Rate limit'), { status: 429 }), 'transcription', 'responded');
    assert.equal(quota.code, 'provider_quota');
    assert.equal(quota.providerOutcome, 'responded');
    assert.equal(processingFailure(Object.assign(new Error('Invalid API key'), { status: 401 }), 'summary', 'responded').code, 'provider_configuration');
});
