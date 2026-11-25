import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { registerHooks } from 'node:module';
import { MongoClient, ObjectId, type Db } from 'mongodb';
import type { Recording, User } from '@/lib/db/types';
import type { ManualTranscriptionOptions, TranscriptionExecution } from '@/lib/transcription/manual';
import type { TranscriptionBatch } from '@/lib/transcription/batch-types';
import type { IngestionJob } from './jobs';
import { createTranscriptionBatch, updateTranscriptionBatch } from '@/lib/transcription/batches';
import { advanceAudioAdmissionPhase, readProcessingCoordinator, releaseProcessingSlot, reserveProcessingSlot, updateProcessingLimits } from '@/lib/processing-coordinator';
import { automaticTopupDefaults } from '@/lib/billing/automatic-topup';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { sweepAutomaticTopups } from '@/lib/billing-runtime/automatic-topups';
import { creditPrepaidFunds } from '@/test/billing-fixtures';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { createTranscriptionReceipt, settleCanonicalTranscription } from '@/lib/billing-runtime/transcription-receipt';
import { fixtureUsageTariffs } from '@/test/billing-fixtures';
import { processingFailure, type ProcessingStatus } from '@/lib/transcription/processing-errors';

type RunnerResult = { success: true } | { error: string; processingStatus?: ProcessingStatus };
interface RunnerState {
    db: Db;
    calls: { owner: string; recordingId: string; execution: TranscriptionExecution }[];
    handler: (owner: string, recordingId: string, execution: TranscriptionExecution) => Promise<RunnerResult>;
    run: (owner: string, recordingId: string, options: ManualTranscriptionOptions, execution: TranscriptionExecution) => Promise<RunnerResult>;
}
const serialLimits = { active: 1, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 1 };
const key = Symbol.for('vosift.test.transcription-dispatcher');
const globalState = globalThis as typeof globalThis & { [key]: RunnerState };
// Keep the real MongoDB dispatcher and replace only the paid provider runner.
const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.endsWith('/integrations/jobs.ts') && specifier === '@/lib/transcription/manual') return {
            url: `data:text/javascript,${encodeURIComponent(`export async function validateTranscriptionRequest(_owner,_id,options){return {providerId:options?.provider||'gemini'};} export async function executeTranscription(...args) { return globalThis[Symbol.for('vosift.test.transcription-dispatcher')].run(...args); }`)}`,
            shortCircuit: true,
        };
        return nextResolve(specifier, context);
    },
});
const { batchJobId, enqueueTranscription, processTranscriptionJobs, queueDeferredTranscriptionCompletion, resetBatchJobsForRetry, settleQueuedTranscription } = await import('./jobs');
const { processIngestion } = await import('./worker');
hook.deregister();

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>(done => { resolve = done; });
    return { promise, resolve };
}

async function recordingFixture(db: Db, owner: string, count: number, bulk = false) {
    await db.collection('users').insertOne({ authSubject: owner, disabled: false, planKey: 'starter', transcriptionUsed: 0,
        transcriptionAllocation: 100_000, transcriptionSettings: { autoTranscribe: true, defaultProvider: 'gemini' }, billingSettings: { allowOverage: false } });
    const recordings = Array.from({ length: count }, (_, index): Recording => ({
        _id: new ObjectId(), authSubject: owner, contactId: null, contactName: null, phoneNumber: '', normalizedPhoneNumber: '',
        r2Key: `fixture/${owner}/${index}`, fileName: `call-${index}.mp3`, standardizedDisplayName: `Call ${index}`,
        fileSize: 100, mimeType: 'audio/mpeg', duration: 60, recordedAt: new Date(Date.UTC(2026, 9, 18, 10, index)),
        createdAt: new Date(), updatedAt: new Date(), transcriptionStatus: 'pending', tags: [], isStarred: false, isArchived: false,
        ...(bulk ? { bulkImportId: `import-${owner}`, recordingDateKey: '2026-10-18' } : {}),
    }));
    await db.collection<Recording>('recordings').insertMany(recordings);
    return recordings;
}

async function reset(db: Db) {
    await db.dropDatabase();
    const state: RunnerState = {
        db, calls: [],
        handler: async (owner, recordingId) => {
            await db.collection<Recording>('recordings').updateOne({ _id: new ObjectId(recordingId), authSubject: owner }, { $set: { transcriptionStatus: 'completed', transcriptionEnrichmentPending: false } });
            return { success: true };
        },
        run: async (owner, recordingId, _options, execution) => {
            assert.ok(execution.jobId);
            assert.ok(execution.attemptId);
            state.calls.push({ owner, recordingId, execution });
            await db.collection<Recording>('recordings').updateOne({ _id: new ObjectId(recordingId), authSubject: owner }, { $set: {
                transcriptionStatus: 'processing', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
            } });
            return state.handler(owner, recordingId, execution);
        },
    };
    globalState[key] = state;
    return state;
}

test('the durable transcription dispatcher serializes approved work and reconciles its exact attempt', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async t => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
    await client.connect();
    const db = client.db(`vt_dispatch_${randomUUID().replaceAll('-', '').slice(0, 20)}`);
    try {
        await t.test('ingestion after restart resumes the same batch job exactly once after two confirmed wallet charges', async subtest => {
            const previousBilling = process.env.NEXT_PUBLIC_ENABLE_BILLING;
            process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
            subtest.after(() => {
                if (previousBilling === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
                else process.env.NEXT_PUBLIC_ENABLE_BILLING = previousBilling;
            });
            const fixture = await reset(db);
            await updateProcessingLimits(serialLimits, db);
            const owner = 'funding-fixture';
            const [recording] = await recordingFixture(db, owner, 1, true);
            const recordingId = recording._id.toHexString(), batchId = 'funding-batch', jobId = batchJobId(batchId, recordingId);
            const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'fixture' } as const;
            const customer = externalReference(scope, 'customer', 'customer'), offer = externalReference(scope, 'offer', 'offer');
            const authorization = externalReference(scope, 'authorization', 'mandate');
            const users = db.collection<User>('users'), jobs = db.collection<IngestionJob>('integration_jobs');
            const batches = db.collection<TranscriptionBatch>('transcription_batches');
            const now = new Date(), tick = (minutes: number) => new Date(+now + minutes * 60_000);
            await users.updateOne({ authSubject: owner }, { $set: {
                storageUsed: 0, billingSettings: { allowOverage: true },
                localBilling: { version: 1, state: 'active', source: 'lifetime', contractId: 'contract', customer, offer,
                    initialPayment: externalReference(scope, 'payment', 'initial'), activatedAt: new Date('2025-01-01'),
                    allowance: { storageBytes: 0, transcriptionSeconds: 0 },
                    terms: { planKey: 'lifetime', catalogVersion: 'fixture', interval: 'lifetime', price: { currency: 'USD', amountMinor: 10_000 } },
                    tariffs: fixtureUsageTariffs('lifetime', 'fixture', { transcription: '75' }) },
                localAutomaticTopup: { ...automaticTopupDefaults, enabled: true, coverRequestedUsage: true, authorization, revision: 1 },
            } });
            await creditPrepaidFunds(owner, { id: 'confirmed-opening', amountMicros: 2_000_000, source: 'fixture', reference: 'opening' }, db);
            await batches.insertOne({ _id: batchId, owner, name: 'Funding fixture', status: 'running', recordingIds: [recordingId],
                createdAt: now, updatedAt: now, provider: 'gemini', model: 'gemini-3.5-transcribe', dateKey: recording.recordingDateKey!, totalDuration: 60 });
            const recordings = db.collection<Recording>('recordings');
            await recordings.updateOne({ _id: recording._id }, { $set: { transcriptionBatchId: batchId } });
            let audioSubmissions = 0;
            fixture.run = async (subject, id, options, execution) => {
                assert.equal(subject, owner);
                assert.equal(id, recordingId);
                assert.equal(execution.jobId, jobId);
                assert.equal(options.provider, 'gemini');
                assert.equal(options.model, 'gemini-3.5-transcribe');
                fixture.calls.push({ owner: subject, recordingId: id, execution });
                assert.equal(await advanceAudioAdmissionPhase(db, execution, 'reserving'), true);
                let receipt;
                try {
                    receipt = await createTranscriptionReceipt((await users.findOne({ authSubject: owner }))!, id, execution.attemptId,
                        options.provider, options.model, recording.duration, recording.fileSize, db, execution);
                } catch (error) {
                    return { error: (error as Error).message, processingStatus: processingFailure(error, 'transcription', 'not_started') };
                }
                assert.equal(execution.fundingResumption, true);
                assert.equal(receipt.retailMicros, 9_000_000);
                assert.equal(await advanceAudioAdmissionPhase(db, execution, 'submitting'), true);
                audioSubmissions++;
                await settleCanonicalTranscription(owner, receipt, db);
                await recordings.updateOne({ _id: recording._id, authSubject: owner }, { $set: {
                    transcriptionStatus: 'completed', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
                } });
                return { success: true };
            };

            let submissions = 0;
            const evidence = new Map<string, PaymentSnapshot>();
            const adapter: PaymentProviderAdapter = {
                scope, startCheckout: async () => { throw new Error('Unexpected checkout'); },
                retrieveCheckout: async () => { throw new Error('Unexpected checkout'); },
                verifyWebhook: async () => { throw new Error('Unexpected webhook'); },
                retrievePayment: async ref => evidence.get(ref.id)!,
                automaticTopups: {
                    retrieve: async () => ({ authorization, customer, offer, status: 'ready' }), revoke: async () => {},
                    charge: async input => {
                        const payment = externalReference(scope, 'payment', `block-${++submissions}`);
                        evidence.set(payment.id, { payment, authorization, customer, kind: 'on_demand', status: 'pending',
                            correlation: { purpose: 'wallet_topup', operationId: input.operationId }, total: input.amount, netMinor: input.amount.amountMinor,
                            reversals: 'none', products: [], servicePeriods: [] });
                        return payment;
                    },
                },
            };
            const fund = (number: number) => { evidence.get(`block-${number}`)!.status = 'succeeded'; };
            const waitDue = () => jobs.updateOne({ _id: jobId, state: 'waiting_for_funding' }, { $set: { leaseUntil: new Date(0) } });
            assert.equal((await processIngestion(20, db)).transcriptionJobs, 1);
            const blocked = await jobs.findOne({ _id: jobId });
            assert.equal(blocked?.state, 'waiting_for_funding');
            assert.equal(blocked?.processingStatus?.code, 'automatic_funding_pending');
            assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
            assert.equal((await recordings.findOne({ _id: recording._id }))?.processingLease, undefined);
            assert.equal(audioSubmissions, 0);

            await sweepAutomaticTopups(db, adapter, true, tick(1));
            assert.equal(submissions, 1);
            assert.equal((await processIngestion(20, db)).transcriptionJobs, 0);
            assert.equal(audioSubmissions, 0);
            fund(1);
            await sweepAutomaticTopups(db, adapter, true, tick(2));
            await batches.updateOne({ _id: batchId }, { $set: { status: 'paused' } });
            await sweepAutomaticTopups(db, adapter, true, tick(3));
            await waitDue();
            assert.equal((await processIngestion(20, db)).transcriptionJobs, 0);
            assert.equal(submissions, 1);
            await batches.updateOne({ _id: batchId }, { $set: { status: 'running' } });
            await sweepAutomaticTopups(db, adapter, true, tick(4));
            assert.equal(submissions, 2);
            await waitDue();
            assert.equal((await processIngestion(20, db)).transcriptionJobs, 0);
            assert.equal(audioSubmissions, 0);
            fund(2);
            await sweepAutomaticTopups(db, adapter, true, tick(5));
            assert.equal(getPrepaidState((await users.findOne({ authSubject: owner }))!).availableMicros, 12_000_000);
            await waitDue();
            const restarted = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
            try {
                await restarted.connect();
                const fresh = restarted.db(db.databaseName);
                const results = await Promise.all([processIngestion(20, db), processIngestion(20, fresh)]);
                assert.equal(results.reduce((sum, result) => sum + result.transcriptionJobs, 0), 1);
            } finally { await restarted.close(); }
            assert.equal(audioSubmissions, 1);
            assert.equal(fixture.calls.length, 2);
            const completed = await jobs.findOne({ _id: jobId });
            assert.equal(completed?.state, 'completed');
            assert.equal(completed?.attemptHistory?.[0]?.attemptId, blocked?.attemptId);
            assert.notEqual(completed?.attemptId, blocked?.attemptId);
            assert.equal((await batches.findOne({ _id: batchId }))?.status, 'completed');
            assert.equal(getPrepaidState((await users.findOne({ authSubject: owner }))!).spentMicros, 9_000_000);
        });

        await t.test('a late result durably hands enrichment back to the queue without taking another account slot', async () => {
            const fixture = await reset(db);
            const [recording] = await recordingFixture(db, 'late-fixture', 1);
            const jobs = db.collection<IngestionJob>('integration_jobs');
            const execution = { jobId: `manual:${recording._id}`, attemptId: 'original-provider-attempt' };
            await enqueueTranscription(recording.authSubject, recording._id.toHexString(), {}, execution.jobId, false, db);
            await jobs.updateOne({ _id: execution.jobId }, { $set: { state: 'needs_review', attemptId: execution.attemptId, error: 'Original timeout' } });
            const source = [{ speakerId: 'A', text: 'Saved owned source', words: [] }];
            await db.collection<Recording>('recordings').updateOne({ _id: recording._id }, { $set: {
                transcriptionStatus: 'pending', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
                transcriptionResultAttemptId: execution.attemptId, transcriptionEnrichmentPending: true, fullTranscript: source, transcriptionCompletionPending: execution,
            } });
            const other = { jobId: 'another-account-job', attemptId: 'other-attempt', owner: 'other', recordingId: new ObjectId().toString() };
            assert.ok(await reserveProcessingSlot(db, other));
            await queueDeferredTranscriptionCompletion(recording.authSubject, recording._id.toHexString(), execution, db);
            assert.equal((await jobs.findOne({ _id: execution.jobId }))?.state, 'pending');
            assert.equal((await readProcessingCoordinator(db)).slots[0].jobId, 'another-account-job');
            assert.equal(await processTranscriptionJobs(1, db), 0);assert.equal(fixture.calls.length, 0);
            const saved = await db.collection<Recording>('recordings').findOne({ _id: recording._id });
            assert.deepEqual(saved?.fullTranscript, source);assert.equal(saved?.transcriptionCompletionPending, undefined);
            const job = await jobs.findOne({ _id: execution.jobId });
            assert.equal(job?.attemptHistory?.[0].error, 'Original timeout');
            // Model a crash immediately after transcript acceptance, before the
            // handoff above could finish. Cron repairs it without another ASR call.
            await releaseProcessingSlot(db, other);
            await jobs.updateOne({ _id: execution.jobId }, { $set: { state: 'needs_review' } });
            await db.collection<Recording>('recordings').updateOne({ _id: recording._id }, { $set: { transcriptionCompletionPending: execution } });
            fixture.handler = async (owner, id) => {
                const accepted = await db.collection<Recording>('recordings').findOne({ _id: new ObjectId(id), authSubject: owner });
                assert.equal(accepted?.transcriptionEnrichmentPending, true);assert.deepEqual(accepted?.fullTranscript, source);
                await db.collection<Recording>('recordings').updateOne({ _id: recording._id }, { $set: { transcriptionStatus: 'completed', transcriptionEnrichmentPending: false } });
                return { success: true };
            };
            assert.equal(await processTranscriptionJobs(1, db), 1);assert.equal(fixture.calls.length, 1);
        });

        await t.test('simultaneous workers share one slot and never overlap pipelines', async () => {
            const state = await reset(db);
            const recordings = await recordingFixture(db, 'parallel', 2);
            await updateProcessingLimits(serialLimits, db);
            for (const recording of recordings) await enqueueTranscription('parallel', recording._id.toHexString(), { provider: 'gemini' }, `manual:${recording._id}`, false, db);
            const entered = deferred();
            const finish = deferred();
            const complete = state.handler;
            state.handler = async (...args) => {
                assert.equal(state.calls.length, 1, 'Only the first runner may enter the held slot');
                entered.resolve();
                await finish.promise;
                return complete(...args);
            };
            const first = processTranscriptionJobs(1, db);
            try {
                await Promise.race([entered.promise, first.then(() => assert.fail('The first worker finished before entering the fixture'))]);
                assert.equal(await processTranscriptionJobs(1, db), 0);
                assert.equal(state.calls.length, 1);
            } finally { finish.resolve(); await first; }
            assert.equal(await first, 1);
            state.handler = complete;
            assert.equal(await processTranscriptionJobs(1, db), 1);
            assert.equal(state.calls.length, 2);
            assert.equal(await db.collection('integration_jobs').countDocuments({ state: 'completed' }), 2);
        });

        await t.test('paused batches submit no further recordings and a finished selection leaves drafts waiting', async () => {
            const state = await reset(db);
            const recordings = await recordingFixture(db, 'batches', 4, true);
            await updateProcessingLimits(serialLimits, db);
            const approved = await createTranscriptionBatch('batches', { recordingIds: recordings.slice(0, 2).map(recording => recording._id.toHexString()), provider: 'gemini' }, db);
            const later = await createTranscriptionBatch('batches', { recordingIds: [recordings[2]._id.toHexString()], provider: 'gemini' }, db);
            await updateTranscriptionBatch('batches', approved.id, { action: 'start' }, db);
            const complete = state.handler;
            state.handler = async (...args) => {
                await updateTranscriptionBatch('batches', approved.id, { action: 'pause' }, db);
                return complete(...args);
            };
            assert.equal(await processTranscriptionJobs(10, db), 1);
            assert.equal(state.calls.length, 1);
            assert.equal(await db.collection('integration_jobs').countDocuments({ batchId: approved.id, state: 'pending' }), 1);
            assert.equal(await processTranscriptionJobs(10, db), 0);
            state.handler = complete;
            await updateTranscriptionBatch('batches', approved.id, { action: 'resume' }, db);
            assert.equal(await processTranscriptionJobs(10, db), 1);
            const batch = await db.collection<TranscriptionBatch>('transcription_batches').findOne({ _id: approved.id });
            assert.equal(batch?.status, 'completed');
            assert.equal((await db.collection<TranscriptionBatch>('transcription_batches').findOne({ _id: later.id }))?.status, 'draft');
            assert.equal(await db.collection('integration_jobs').countDocuments({ batchId: later.id }), 0);
            assert.equal((await db.collection<Recording>('recordings').findOne({ _id: recordings[3]._id }))?.transcriptionStatus, 'pending');
        });

        await t.test('async submission holds provider capacity through the callback and stale callbacks cannot release a newer wait', async () => {
            const state = await reset(db);
            const recordings = await recordingFixture(db, 'async', 2);
            await updateProcessingLimits(serialLimits, db);
            await db.collection<Recording>('recordings').updateMany({}, { $set: { duration: 360 } });
            for (const recording of recordings) await enqueueTranscription('async', recording._id.toHexString(), { provider: 'soniox' }, `manual:${recording._id}`, false, db);
            state.handler = async (owner, recordingId) => {
                await db.collection<Recording>('recordings').updateOne({ _id: new ObjectId(recordingId), authSubject: owner }, { $set: { externalTranscriptionId: `external-${recordingId}` } });
                return { success: true };
            };
            assert.equal(await processTranscriptionJobs(10, db), 1);
            const first = state.calls[0];
            assert.equal((await db.collection<IngestionJob>('integration_jobs').findOne({ _id: first.execution.jobId }))?.state, 'submitted');
            const submitted = await readProcessingCoordinator(db);
            assert.equal(submitted.slots.length, 0);
            assert.equal(submitted.waits[0].attemptId, first.execution.attemptId);
            assert.equal(await processTranscriptionJobs(10, db), 0);
            assert.equal(state.calls.length, 1);
            await db.collection<Recording>('recordings').updateOne({ _id: new ObjectId(first.recordingId) }, { $set: { transcriptionStatus: 'completed' } });
            await settleQueuedTranscription('async', first.recordingId, first.execution, db);
            assert.equal(await processTranscriptionJobs(1, db), 1);
            const second = state.calls[1];
            await settleQueuedTranscription('async', first.recordingId, first.execution, db);
            const waiting = (await readProcessingCoordinator(db)).waits;
            assert.equal(waiting.length, 1);
            assert.equal(waiting[0].jobId, second.execution.jobId);
            assert.equal(waiting[0].attemptId, second.execution.attemptId);
            await db.collection<Recording>('recordings').updateOne({ _id: new ObjectId(second.recordingId) }, { $set: { transcriptionStatus: 'completed' } });
            await settleQueuedTranscription('async', second.recordingId, second.execution, db);
        });

        await t.test('expired uncertain executions stop for review and never silently resubmit', async () => {
            const state = await reset(db);
            const [recording] = await recordingFixture(db, 'uncertain', 1, true);
            const batch = await createTranscriptionBatch('uncertain', { recordingIds: [recording._id.toHexString()], provider: 'gemini' }, db);
            await updateTranscriptionBatch('uncertain', batch.id, { action: 'start' }, db);
            const jobId = batchJobId(batch.id, recording._id.toHexString());
            await enqueueTranscription('uncertain', recording._id.toHexString(), { provider: 'gemini', model: batch.model }, jobId, false, db, batch.id);
            await db.collection<IngestionJob>('integration_jobs').updateOne({ _id: jobId }, { $set: { state: 'running', attemptId: 'old-attempt', leaseUntil: new Date(0) } });
            await db.collection<Recording>('recordings').updateOne({ _id: recording._id }, { $set: { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: 'old-attempt' } });
            const attemptId = 'old-attempt';
            assert.ok(await reserveProcessingSlot(db, { owner: 'uncertain', recordingId: recording._id.toHexString(), jobId, attemptId }));
            await db.collection<{ _id: string }>('processing_coordinator').updateOne({ _id: 'pool' }, {
                $set: { 'slots.0.until': new Date(0), 'slots.0.paidStarted': true },
            });
            assert.equal(await processTranscriptionJobs(10, db), 0);
            assert.equal(state.calls.length, 0);
            assert.equal((await db.collection<IngestionJob>('integration_jobs').findOne({ _id: jobId }))?.state, 'needs_review');
            assert.equal((await db.collection<TranscriptionBatch>('transcription_batches').findOne({ _id: batch.id }))?.status, 'needs_review');
            assert.equal(await processTranscriptionJobs(10, db), 0);
        });

        await t.test('retry requires all failures and explicit acknowledgment while retaining transcript checkpoints', async () => {
            const state = await reset(db);
            const recordings = await recordingFixture(db, 'retry', 2, true);
            const batch = await createTranscriptionBatch('retry', { recordingIds: recordings.map(recording => recording._id.toHexString()), provider: 'gemini' }, db);
            await updateTranscriptionBatch('retry', batch.id, { action: 'start' }, db);
            for (const recording of recordings) {
                const jobId = batchJobId(batch.id, recording._id.toHexString());
                await enqueueTranscription('retry', recording._id.toHexString(), { provider: 'gemini', model: batch.model }, jobId, false, db, batch.id);
                await db.collection<IngestionJob>('integration_jobs').updateOne({ _id: jobId }, { $set: { state: 'needs_review', attemptId: 'old-attempt' } });
                await db.collection<Recording>('recordings').updateOne({ _id: recording._id }, { $set: {
                    transcriptionStatus: 'failed', transcriptionJobId: jobId, transcriptionAttemptId: 'old-attempt',
                    transcriptionEnrichmentPending: true,
                    fullTranscript: [{ speakerId: 'Speaker 1', text: 'Saved transcript', words: [] }], summary: 'Saved summary',
                } });
            }
            await db.collection<TranscriptionBatch>('transcription_batches').updateOne({ _id: batch.id }, { $set: { status: 'needs_review' } });
            const ids = recordings.map(recording => recording._id.toHexString());
            await assert.rejects(updateTranscriptionBatch('retry', batch.id, { action: 'retry', recordingIds: ids }, db), /Acknowledge/);
            await assert.rejects(resetBatchJobsForRetry('retry', batch.id, ids.slice(0, 1), db), /all failed/);
            assert.equal(await db.collection('integration_jobs').countDocuments({ state: 'pending' }), 0);
            const resumed = await updateTranscriptionBatch('retry', batch.id, { action: 'retry', recordingIds: ids, acknowledgeProviderOutcome: true }, db);
            assert.equal(resumed.batch?.status, 'running');
            for (const recording of recordings) {
                const saved = await db.collection<Recording>('recordings').findOne({ _id: recording._id });
                assert.equal(saved?.fullTranscript?.[0].text, 'Saved transcript');
                assert.equal(saved?.summary, 'Saved summary');
                assert.equal(saved?.transcriptionEnrichmentPending, true);
            }
            assert.equal(state.calls.length, 0);
        });
    } finally { await db.dropDatabase(); await client.close(); }
});
