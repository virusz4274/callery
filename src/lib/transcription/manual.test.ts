import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { ObjectId } from 'mongodb';
import type { Recording, UpdateRecordingInput, User } from '@/lib/db/types';
import type { TranscriptionReceipt } from '@/lib/billing-runtime/transcription-receipt';
import { ProcessingError } from './processing-errors';
import type { TranscriptionResult, TranscribeOptions } from '@/services/transcription/types';
import type { TranscriptionProvider } from '@/lib/config';

type Fixture = {
    recording: Partial<Recording>;
    receipt: TranscriptionReceipt;
    receiptCalls: number;
    usageSettlements?: number;
    claims: number;
    providerCalls: number;
    releases: string[];
    writes: UpdateRecordingInput[];
    admissionError?: Error;
    configurationError?: Error;
    providerError?: Error;
    signingError?: Error;
    enrichmentError?: Error;
    enrichmentCalls?: number;
    providerResult?: TranscriptionResult;
    providerOptions?: TranscribeOptions;
    localBilling?: boolean;
    providerFenceLost?: boolean;
    phases?: string[];
    selfhost?: boolean;
    managedMultiplier?: number;
    checkedSeconds?: number;
    installationProvider?: TranscriptionProvider;
    preferences?: User['transcriptionSettings'];
    receiptProvider?: TranscriptionProvider;
    submittedTo?: TranscriptionProvider;
    unavailable?: TranscriptionProvider;
    team?: boolean;
};
const stateKey = Symbol.for('vosift.test.manual-transcription');
const shared = globalThis as typeof globalThis & { [stateKey]: Fixture };
const stateSource = `const state = () => globalThis[Symbol.for('vosift.test.manual-transcription')];`;

// Run the production admission and execution sequence. Only I/O and policy
// boundaries are replaced; error classification and result handling stay real.
const sources: Record<string, string> = {
    '@/lib/db/recordings': `
        export async function getRecordingById() { return structuredClone(state().recording); }
        export async function claimRecordingForTranscription(id, owner, patch) {
            state().claims++;
            Object.assign(state().recording, patch, { transcriptionStatus: 'processing' });
            return structuredClone(state().recording);
        }
        export async function updateRecording(id,owner,patch){state().writes.push(structuredClone(patch));Object.assign(state().recording,patch);} export async function markTranscriptionUsageReported() {}`,
    '@/services/transcription/audio-url': `export async function getTranscriptionAudioUrl() { if(state().signingError)throw state().signingError;return 'https://storage.example.com/owned-audio'; }`,
    './enrichment': `export async function finishTranscriptionEnrichment() { state().enrichmentCalls=(state().enrichmentCalls||0)+1; if(state().enrichmentError)throw state().enrichmentError; }`,
    '@/lib/mongodb': `
        export const Collections = { RECORDINGS: 'recordings' };
        export async function getMongoDb() { return { collection() { return { async updateOne() { return { matchedCount: 1 }; } }; } }; }`,
    './model': `export function defaultTranscriptionModel(provider) { return state().selfhost ? provider + '-default' : 'approved-model'; }`,
    './execution': `export async function saveAcceptedTranscriptionResult(owner,id,previous,execution,patch){if(previous.transcriptionReceipt)patch={...patch,transcriptionReceipt:{...previous.transcriptionReceipt,readyAt:previous.transcriptionReceipt.readyAt??new Date()}};await updateTranscriptionAttempt(owner,id,execution,patch);return true;} export async function updateTranscriptionAttempt(owner, id, execution, patch) {
        state().writes.push(structuredClone(patch));
        Object.assign(state().recording, patch);
    }`,
    '@/services/transcription/soniox-service': `export class SonioxService { static [Symbol.hasInstance](service) { return service.provider === 'soniox'; } }`,
    '@/services/transcription/elevenlabs-service': `export class ElevenLabsService { static [Symbol.hasInstance](service) { return service.provider === 'elevenlabs'; } }`,
    '@/services/transcription/factory': `export const TranscriptionFactory = {
        isProviderAvailable(provider) { return provider !== state().unavailable; },
        getService(provider) { return {
            provider,
            async transcribeAsync(url, options) {
                state().providerCalls++;
                state().submittedTo = provider;
                state().providerOptions = options;
                if (state().providerError) throw state().providerError;
                return { transcriptionId: 'fixture-submission' };
            },
            async transcribe(url, options) {
                if (state().localBilling) state().phases.push('provider');
                state().providerCalls++;
                state().providerOptions=options;
                if (state().providerError) throw state().providerError;
                if (state().providerResult) return state().providerResult;
                throw new Error('Unexpected successful provider execution in failure regression');
            },
        }; },
    };`,
    '@/lib/access-control': `export function checkUserAccess() { return { allowed: true }; }
        export function checkTranscriptionAccess(user, seconds) { state().checkedSeconds = seconds; return { allowed: true }; }`,
    '@/services/transcription': `export function resolveTranscriptionProvider(user) { return user?.transcriptionSettings?.defaultProvider || state().installationProvider || 'gemini'; }`,
    '@/lib/config': `export function billingEnabled() { return !state().selfhost; }
        export function transcriptionPricing() { return { gemini: state().managedMultiplier ?? 3, elevenlabs: 2, soniox: 1 }; }
        export const serverEnv = { SONIOX_WEBHOOK_SECRET: 'fixture', ELEVENLABS_WEBHOOK_SECRET: 'fixture' };`,
    '@/lib/db/users': `export async function findUserByAuthSubject(authSubject) {
        return { _id: 'user', authSubject, planId: 'internal', transcriptionAllocation: 3600, localBilling: state().localBilling ? {} : undefined, transcriptionSettings: state().preferences };
    }
        export async function incrementTranscriptionUsed() {}`,
    '@/lib/logger': `export const logger = { info() {}, error() {} };`,
    '@/lib/billing-runtime/transcription-receipt': `
        export async function createTranscriptionReceipt(_user, _id, _attempt, provider) {
            state().receiptProvider = provider;
            if (state().localBilling) state().phases.push('receipt');
            state().receiptCalls++;
            if (state().admissionError) throw state().admissionError;
            return state().receipt;
        }
        export async function releaseTranscriptionReservation(owner, receipt) { state().releases.push(receipt.id); }
        export async function rememberProviderReference() {}
        export async function rememberProviderUsage() {}
        export async function settleCanonicalTranscription() { state().usageSettlements=(state().usageSettlements||0)+1; }`,
    '@/lib/billing/catalog': `
        export function managedProvider(provider, model) {
            if (state().configurationError) throw state().configurationError;
            if (model && model !== 'approved-model') throw new Error('This model is not in the priced managed catalog.');
            return { model: 'approved-model', multiplier: 3 };
        }
        export function assertManagedTranscriptionLimits() {}
        export function weightedBlocks(duration, multiplier) { return Math.ceil(duration / 15) * multiplier; }`,
    './notifications': `export async function notifyProcessingOutcome() {}`,
    '@/lib/notification-links': `export function buildRecordingNotificationLink() { return '/recordings'; }`,
    '@/app/actions/transcription-providers': `export async function getProviderMultiplier() { return 3; }`,
    '@/lib/db/system-log': `export async function logSystemEvent() {}`,
    '@/lib/processing-availability': `export async function assertProcessingAvailable() {}`,
    '@/lib/team-policy': `export async function getTeamSettings() { return { enabled: !!state().team, transcriptionMode: 'automatic', transcriptionProvider: 'gemini' }; }`,
    '@/lib/processing-coordinator': `export async function advanceAudioAdmissionPhase(db, execution, phase) {
        state().phases.push(phase); return !(state().providerFenceLost && phase === 'submitting');
    }`,
    '@/lib/integrations/jobs': `export async function isTranscriptionExecutionAuthorized() { return true; }`,
};
const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        const source = /\/transcription\/(manual|completion)\.ts$/.test(context.parentURL || '') ? sources[specifier] : undefined;
        if (source) return { url: `data:text/javascript,${encodeURIComponent(stateSource + source)}`, shortCircuit: true };
        return nextResolve(specifier, context);
    },
});

const { executeTranscription, validateTranscriptionRequest } = await import('./manual');
after(() => hook.deregister());

function setup(): Fixture {
    return shared[stateKey] = {
        recording: { _id: new ObjectId(), authSubject: 'owner', transcriptionStatus: 'pending',
            standardizedDisplayName: 'Fictional demo', r2Key: 'owned/demo.mp3', duration: 60, fileSize: 1024 },
        receipt: { version: 2, id: 'operator-reservation', authSubject: 'owner', sourceAttemptId: 'attempt', provider: 'gemini',
            model: 'approved-model', multiplier: 3, consumedSeconds: 180, allowanceSeconds: 3600, acceptedAt: new Date(),
            tariffVersion: 'test', currency: 'usd', fileSize: 1024, usageTier: 'recurring', retailMicros: 0,
            includedSeconds: 180, reservationId: 'operator-reservation',
            executionPolicy: { id: 'operator-reservation' } as TranscriptionReceipt['executionPolicy'] },
        receiptCalls: 0, claims: 0, providerCalls: 0, releases: [], writes: [],
    };
}

async function run(state: Fixture, slotId?: number) {
    const result = await executeTranscription('owner', state.recording._id!.toHexString(), { provider: 'gemini' },
        { jobId: 'owned-job', attemptId: 'attempt', slotId });
    assert.ok('providerOutcomeUncertain' in result, 'The exercised failure must pass through the production error handler');
    return result;
}

test('synchronous silence keeps the unbilled receipt available for administrator review', async () => {
    const state = setup();
    state.providerResult = { text: ' ', segments: [], languageCode: 'en', provider: 'gemini', model: 'approved-model', transcriptionId: 'synthetic' };
    const result = await run(state);
    assert.equal(result.processingStatus?.code, 'empty_transcript');
    assert.equal(result.processingStatus?.retryAction, 'contact_admin');
    assert.equal(state.recording.transcriptionStatus, 'failed');
    assert.equal(state.recording.transcriptionReceipt?.readyAt, undefined);
    assert.equal(state.usageSettlements ?? 0, 0);
    assert.equal(state.enrichmentCalls ?? 0, 0);
    assert.deepEqual(state.releases, []);
});

test('operator funding admission rejection stays a known failure before any provider submission', async () => {
    const state = setup();
    state.admissionError = new Error('Verified customer billing or an explicit operator-funded entitlement is required before provider work.');

    const result = await run(state);

    assert.equal(result.error, state.admissionError.message);
    assert.equal(result.providerOutcomeUncertain, false);
    assert.equal(state.receiptCalls, 1);
    assert.equal(state.claims, 0);
    assert.equal(state.providerCalls, 0);
    assert.equal(state.recording.transcriptionStatus, 'pending');
    assert.deepEqual(state.releases, []);
    assert.deepEqual(state.writes, []);
});

test('configuration and admission network errors cannot imply a provider submission', async t => {
    for (const boundary of ['configurationError', 'admissionError'] as const) {
        await t.test(boundary, async () => {
            const state = setup();
            state[boundary] = new Error('Network connection lost while reading billing configuration');

            const result = await run(state);

            assert.equal(result.error, state[boundary].message);
            assert.equal(result.providerOutcomeUncertain, false);
            assert.equal(state.claims, 0);
            assert.equal(state.providerCalls, 0);
            assert.equal(state.recording.transcriptionStatus, 'pending');
        });
    }
});

test('unknown outcomes after a provider call still require review and keep its cost reservation', async t => {
    for (const message of ['Network connection lost during submission', 'Unexpected provider response']) {
        await t.test(message, async () => {
            const state = setup();
            state.providerError = new Error(message);

            const result = await run(state);

            assert.equal(result.error, message);
            assert.equal(result.providerOutcomeUncertain, true);
            assert.equal(state.providerCalls, 1);
            assert.equal(state.claims, 1);
            assert.equal(state.recording.transcriptionStatus, 'failed');
            assert.deepEqual(state.releases, []);
        });
    }
});

test('an authoritative provider rejection still releases the accepted reservation', async () => {
    const state = setup();
    state.providerError = Object.assign(new Error('Invalid credentials'), { status: 401 });

    const result = await run(state);

    assert.equal(result.providerOutcomeUncertain, false);
    assert.equal(state.providerCalls, 1);
    assert.equal(state.recording.transcriptionStatus, 'failed');
    assert.deepEqual(state.releases, [state.receipt.id]);
});

test('a known pre-call enrichment block resumes the saved transcript without an audio call or uncertain-review state', async () => {
    const state = setup();
    state.recording.transcriptionEnrichmentPending = true;
    state.recording.fullTranscript = [{ speakerId: 'A', text: 'Saved transcript', words: [] }];
    state.recording.transcriptionReceipt = state.receipt;
    state.configurationError = new Error('Audio model is no longer configured');
    state.enrichmentError = new ProcessingError('The accepted AI budget cannot fund summary.', {
        stage: 'summary', state: 'blocked', code: 'ai_budget_exhausted', retryAction: 'resume_enrichment', providerOutcome: 'not_started',
    });
    const original = structuredClone(state.recording.fullTranscript);
    const result = await run(state);
    assert.equal(result.providerOutcomeUncertain, false);
    assert.ok(state.enrichmentError instanceof ProcessingError);
    assert.deepEqual(result.processingStatus, state.enrichmentError.processingStatus);
    assert.equal(state.recording.processingStatus?.state, 'blocked');
    assert.equal(state.recording.processingStatus?.stage, 'summary');
    assert.equal(state.receiptCalls, 0);
    assert.equal(state.providerCalls, 0);
    assert.equal(state.enrichmentCalls, 1);
    assert.deepEqual(state.recording.fullTranscript, original);
    assert.equal(state.recording.transcriptionReceipt?.id, state.receipt.id);
    assert.deepEqual(state.releases, []);
});

test('an explicit reconciliation hold remains a review result even before provider submission', async () => {
    const state = setup();
    state.admissionError = Object.assign(new Error('Accepted prior transcription needs reconciliation.'), { code: 'transcription_review_required' });

    const result = await run(state);

    assert.equal(result.requiresReview, true);
    assert.equal(result.providerOutcomeUncertain, false);
    assert.equal(state.providerCalls, 0);
});

test('a saved processing envelope reaches the provider and rejects oversized output before storing or charging successful audio', async () => {
    const state = setup();
    state.receipt.executionPolicy = {
        version: 1, id: state.receipt.id, parentReceiptId: state.receipt.id, fundingSource: 'internal',
        provider: 'gemini', model: 'approved-model', promptVersion: 'fixture', plannerVersion: 2, maximumAttempts: 2,
        aiModels: { summary: { provider: 'gemini', model: 'test' }, transliteration: { provider: 'gemini', model: 'test' }, embedding: { provider: 'gemini', model: 'test' } },
        transcriptEnvelope: { maxResponseBytes: 1024, maxSourceTextBytes: 4, maxWords: 10, maxSegments: 10,
            maxSummaryLeaves: 10, maxReduceLevels: 10, maxTransliterationChunks: 10 },
        acceptedAt: new Date().toISOString(),
    };
    state.providerResult = { transcriptionId: 'transcript-fixture', provider: 'gemini', model: 'approved-model', text: 'Oversized transcript',
        segments: [{ speakerId: 'A', start: 0, end: 60, text: 'Oversized transcript', words: [] }], languageCode: 'en' };
    const result = await run(state);
    assert.deepEqual(state.providerOptions?.processingEnvelope, state.receipt.executionPolicy.transcriptEnvelope);
    assert.match(result.error!, /processing envelope/);
    assert.equal(state.recording.fullTranscript, undefined);
    assert.equal(state.recording.transcriptionReceipt?.readyAt, undefined);
    assert.equal(state.enrichmentCalls, undefined);
    assert.equal(state.providerCalls, 1);
});


test('a separately requested new retail transcription settles despite delivery marks from older audio', async () => {
    const state = setup();
    Object.assign(state.recording, { transcriptionEnrichmentPending: true, transcriptionResultAttemptId: 'attempt', fullTranscript: [{ speakerId: 'A', text: 'New separately requested transcript', words: [] }],
        transcriptionUsageReportId: 'old-audio-delivery', transcriptionUsageReportedAt: new Date(0),
        transcriptionReceipt: { ...state.receipt, id: 'new-retail-audio', operatorReservationId: undefined, reservationId: 'new-retail-audio',
            accountingMode: 'retail_only', executionPolicy: { id: 'new-retail-audio' } } });
    const result = await executeTranscription('owner', state.recording._id!.toHexString(), undefined, { jobId: 'owned-job', attemptId: 'attempt' });
    assert.equal(result.error, undefined); assert.equal(state.usageSettlements, 1);
    assert.equal(state.providerCalls, 0); assert.equal(state.enrichmentCalls, 1);
});

test('a matching modern audio-delivery identity is reused without another settlement', async () => {
    const state = setup();
    Object.assign(state.recording, { transcriptionEnrichmentPending: true, transcriptionResultAttemptId: 'attempt', fullTranscript: [{ speakerId: 'A', text: 'Saved transcript', words: [] }],
        transcriptionUsageReportId: 'delivered-modern-audio', transcriptionUsageReportedAt: new Date(),
        transcriptionReceipt: { ...state.receipt, id: 'delivered-modern-audio', operatorReservationId: undefined, reservationId: 'delivered-modern-audio', queuedAt: new Date(),
            accountingMode: 'retail_only', executionPolicy: { id: 'delivered-modern-audio' } } });
    const result = await executeTranscription('owner', state.recording._id!.toHexString(), undefined, { jobId: 'owned-job', attemptId: 'attempt' });
    assert.equal(result.error, undefined); assert.equal(state.usageSettlements || 0, 0);
    assert.equal(state.providerCalls, 0); assert.equal(state.enrichmentCalls, 1);
});


test('request validation reads eligibility without claims, reservations, provider calls or recording writes', async () => {
    const state = setup();
    state.managedMultiplier = 2;
    const validated = await validateTranscriptionRequest('owner', state.recording._id!.toHexString(), { provider: 'gemini' });
    assert.equal(validated.providerId, 'gemini');
    assert.equal(validated.multiplier, 2);
    assert.equal(state.checkedSeconds, 120);
    assert.equal(state.claims, 0); assert.equal(state.receiptCalls, 0); assert.equal(state.providerCalls, 0);
    assert.deepEqual(state.writes, []);
});

test('accepted enrichment reuses the receipt weight without checking new audio quota', async () => {
    const state = setup();
    state.managedMultiplier = 2;
    const receipt = { ...state.receipt, multiplier: 5, consumedSeconds: 300, readyAt: new Date() };
    Object.assign(state.recording, {
        transcriptionProvider: 'gemini', transcriptionModel: 'approved-model', transcriptionCostMultiplier: 5,
        transcriptionEnrichmentPending: true, transcriptionResultAttemptId: 'attempt', transcriptionReceipt: receipt,
        fullTranscript: [{ speakerId: 'A', text: 'Saved fictional transcript', words: [] }],
    });
    const result = await executeTranscription('owner', state.recording._id!.toHexString(), undefined,
        { jobId: 'owned-job', attemptId: 'enrichment-retry' });
    assert.equal(result.success, true);
    assert.equal(state.recording.transcriptionCostMultiplier, 5);
    assert.deepEqual(state.recording.transcriptionReceipt, receipt);
    assert.equal(state.checkedSeconds, undefined);
    assert.equal(state.receiptCalls, 0);
    assert.equal(state.providerCalls, 0);
});

for (const [provider, weight] of [['elevenlabs', 2], ['soniox', 1]] as const) {
    test(`automatic long recordings check, reserve and submit once using ${provider}`, async () => {
        const state = setup();
        const id = state.recording._id!.toHexString();
        state.preferences = { autoTranscribe: true, defaultProvider: 'gemini', longRecordingProvider: provider };
        state.recording.duration = 1801;
        Object.assign(state.receipt, { provider, multiplier: weight });
        const checked = await validateTranscriptionRequest('owner', id, {}, 'automatic');
        assert.equal(checked.providerId, provider);
        assert.equal(state.checkedSeconds, 1815 * weight);
        assert.equal(state.receiptCalls, 0);
        const result = await executeTranscription('owner', id, { provider, model: checked.model },
            { jobId: 'auto:fixture', attemptId: 'attempt' }, 'automatic');
        assert.equal(result.success, true);
        assert.equal(state.receiptCalls, 1);
        assert.equal(state.receiptProvider, provider);
        assert.equal(state.submittedTo, provider);
        assert.equal(state.recording.transcriptionProvider, provider);
        assert.equal(state.recording.transcriptionCostMultiplier, weight);
        assert.equal(state.providerCalls, 1);
    });
}

test('automatic handoff cannot override manual, team or saved enrichment choices', async () => {
    const state = setup();
    const id = state.recording._id!.toHexString();
    state.preferences = { autoTranscribe: true, defaultProvider: 'gemini', longRecordingProvider: 'soniox', defaultModel: 'gemini-3.5-transcribe' };
    state.recording.duration = 1801;
    state.selfhost = true;
    await assert.rejects(validateTranscriptionRequest('owner', id, { provider: 'gemini' }), /30 minutes/);
    assert.equal((await validateTranscriptionRequest('owner', id, { provider: 'elevenlabs' })).providerId, 'elevenlabs');
    state.team = true;
    assert.equal((await validateTranscriptionRequest('owner', id, {}, 'automatic')).providerId, 'gemini');
    state.team = false;
    Object.assign(state.recording, { transcriptionEnrichmentPending: true, transcriptionProvider: 'elevenlabs', transcriptionModel: 'saved-model' });
    const resumed = await validateTranscriptionRequest('owner', id, {}, 'automatic');
    assert.equal(resumed.providerId, 'elevenlabs');
    assert.equal(resumed.model, 'saved-model');
});

for (const cause of ['revoked', 'unavailable', 'limit', 'spend', 'timeout'] as const) {
    test(`automatic handoff stops on ${cause} without trying another vendor`, async () => {
        const state = setup();
        state.preferences = { autoTranscribe: true, defaultProvider: 'gemini', longRecordingProvider: 'soniox' };
        state.recording.duration = 1801;
        if (cause === 'revoked') state.preferences.longRecordingProvider = 'none';
        if (cause === 'unavailable') state.unavailable = 'soniox';
        if (cause === 'limit') state.recording.duration = 18001;
        if (cause === 'spend') state.admissionError = new Error('Usage limit reached');
        if (cause === 'timeout') state.providerError = new Error('network timeout');
        const result = await executeTranscription('owner', state.recording._id!.toHexString(), { provider: 'soniox' },
            { jobId: 'auto:fixture', attemptId: 'attempt' }, 'automatic');
        assert.ok(result.error);
        assert.equal(state.receiptCalls, cause === 'timeout' || cause === 'spend' ? 1 : 0);
        assert.equal(state.providerCalls, cause === 'timeout' ? 1 : 0);
        if (cause === 'timeout') assert.equal(result.providerOutcomeUncertain, true);
    });
}

test('manual self-host requests use the installation default and the matching account model', async () => {
    const state = setup();
    state.selfhost = true;
    state.installationProvider = 'elevenlabs';
    const id = state.recording._id!.toHexString();
    const installation = await validateTranscriptionRequest('owner', id);
    assert.equal(installation.providerId, 'elevenlabs');
    assert.equal(installation.model, 'elevenlabs-default');

    state.preferences = { autoTranscribe: true, defaultProvider: 'gemini', defaultModel: ' saved-gemini ' };
    const account = await validateTranscriptionRequest('owner', id);
    assert.equal(account.providerId, 'gemini');
    assert.equal(account.model, 'saved-gemini');

    const providerOverride = await validateTranscriptionRequest('owner', id, { provider: 'elevenlabs' });
    assert.equal(providerOverride.model, 'elevenlabs-default');
    const modelOverride = await validateTranscriptionRequest('owner', id, { model: 'requested-gemini' });
    assert.equal(modelOverride.model, 'requested-gemini');
});

test('manual managed requests use the approved model when the account carries a self-host model preference', async () => {
    const state = setup();
    state.preferences = { autoTranscribe: true, defaultProvider: 'gemini', defaultModel: 'custom-model' };
    const id = state.recording._id!.toHexString();
    assert.equal((await validateTranscriptionRequest('owner', id)).model, 'approved-model');
    await assert.rejects(validateTranscriptionRequest('owner', id, { model: 'custom-model' }), /not in the priced managed catalog/);
});


for (const boundary of ['signed URL', 'Gemini download']) test(`${boundary} failure releases unused retail allowance without provider outcome acknowledgement`, async () => {
    const state = setup();
    if (boundary === 'signed URL') state.signingError = new Error('Storage signing unavailable');
    else state.providerError = new ProcessingError('Failed to download audio for Gemini transcription: 503',
        { stage: 'transcription', state: 'blocked', code: 'recording_audio_unavailable', retryAction: 'retry_transcription', providerOutcome: 'not_started' });
    const result = await run(state);
    assert.equal(result.providerOutcomeUncertain, false); assert.equal(result.processingStatus?.providerOutcome, 'not_started');
    assert.equal(result.requiresReview, undefined); assert.deepEqual(state.releases, [state.receipt.id]);
    if (boundary === 'signed URL') assert.equal(state.providerCalls, 0);
});

for (const kind of ['transcript version', 'speaker aliases', 'original-source snapshot'] as const) test(`retranscribing ${kind} requires confirmation of the exact current correction revision`, async () => {
    const state = setup();
    state.recording.transcriptionStatus = 'completed';
    state.recording.fullTranscript = [{ speakerId: 'A', text: 'Corrected fictional sentence.', words: [],
        ...(kind === 'original-source snapshot' ? { source: { text: 'Original fictional sentence.', words: [] } } : {}) }];
    if (kind === 'transcript version') state.recording.transcriptEdit = { version: 3, updatedAt: new Date(), updatedBy: 'owner' };
    if (kind === 'speaker aliases') state.recording.speakerNames = { A: 'Fictional caller' };
    const revision = (await import('./ai-work-plan')).transcriptRevision(state.recording.fullTranscript);
    const version = state.recording.transcriptEdit?.version || 0, id = state.recording._id!.toHexString();
    const snapshot = structuredClone(state.recording);
    await assert.rejects(validateTranscriptionRequest('owner', id, { provider: 'gemini' }), /confirm replacing the current edits/);
    await assert.rejects(validateTranscriptionRequest('owner', id, { provider: 'gemini', replaceTranscriptEdits: { expectedRevision: revision, expectedVersion: version + 1 } }), /confirm replacing/);
    await assert.rejects(validateTranscriptionRequest('owner', id, { provider: 'gemini', replaceTranscriptEdits: { expectedRevision: 'a'.repeat(64), expectedVersion: version } }), /confirm replacing/);
    const accepted = await validateTranscriptionRequest('owner', id, { provider: 'gemini', replaceTranscriptEdits: { expectedRevision: revision, expectedVersion: version } });
    assert.equal(accepted.providerId, 'gemini');
    assert.deepEqual(structuredClone(state.recording), snapshot);
    assert.equal(state.claims + state.receiptCalls + state.providerCalls, 0);
});

test('saved corrected-source enrichment does not require permission to replace the transcript', async () => {
    const state = setup();
    state.recording.fullTranscript = [{ speakerId: 'A', text: 'Retained corrected source.', words: [] }];
    state.recording.transcriptEdit = { version: 1, updatedAt: new Date(), updatedBy: 'owner' };
    state.recording.speakerNames = { A: 'Fictional caller' };
    state.recording.transcriptionEnrichmentPending = true;
    state.recording.transcriptionProvider = 'soniox';
    state.recording.transcriptionModel = 'accepted-soniox-model';
    const checked = await validateTranscriptionRequest('owner', state.recording._id!.toHexString(), { provider: 'gemini' });
    assert.equal(checked.providerId, 'soniox');
    assert.equal(checked.model, 'accepted-soniox-model');
    assert.equal(state.providerCalls + state.claims + state.receiptCalls, 0);
});

test('a confirmed replacement preserves corrections if the provider fails before accepting a new result', async () => {
    const state = setup();
    state.recording.fullTranscript = [{ speakerId: 'A', text: 'Corrected source to retain.', words: [] }];
    state.recording.transcriptionProvider = 'soniox';
    state.recording.transcriptionCostMultiplier = 1;
    state.recording.transcriptionModel = 'saved-model';
    state.recording.transcriptEdit = { version: 4, updatedAt: new Date(), updatedBy: 'owner' };
    state.recording.speakerNames = { A: 'Fictional caller' };
    const source = structuredClone(state.recording.fullTranscript), edits = structuredClone(state.recording.transcriptEdit);
    const revision = (await import('./ai-work-plan')).transcriptRevision(source);
    state.providerError = new Error('Provider connection was interrupted.');
    const result = await executeTranscription('owner', state.recording._id!.toHexString(), { provider: 'gemini',
        replaceTranscriptEdits: { expectedRevision: revision, expectedVersion: 4 } }, { jobId: 'replacement', attemptId: 'new-audio' });
    assert.ok(result.error); assert.equal(state.providerCalls, 1);
    assert.deepEqual(state.recording.fullTranscript, source); assert.deepEqual(state.recording.transcriptEdit, edits);
    assert.equal(state.recording.transcriptionProvider, 'soniox');
    assert.equal(state.recording.transcriptionCostMultiplier, 1);
    assert.equal(state.recording.transcriptionModel, 'saved-model');
    assert.deepEqual(state.recording.speakerNames, { A: 'Fictional caller' });
});


for (const providerFenceLost of [false, true]) test(`local transcription ${providerFenceLost ? 'does not send after losing its provider fence' : 'fences reservation and provider submission in order'}`, async () => {
    const state = setup();
    state.localBilling = true;
    state.phases = [];
    state.providerFenceLost = providerFenceLost;
    state.providerError = new Error('Connection lost during submission');
    state.receipt.localUsage = { authSubject: 'owner', contractId: 'fixture-contract', periodId: 'fixture-period' };
    const result = await run(state, 0);
    assert.deepEqual(state.phases, ['reserving', 'receipt', 'submitting', ...(providerFenceLost ? [] : ['provider'])]);
    assert.equal(result.providerOutcomeUncertain, !providerFenceLost);
    assert.equal(state.providerCalls, providerFenceLost ? 0 : 1);
    assert.equal(state.releases.length, providerFenceLost ? 1 : 0);
});
