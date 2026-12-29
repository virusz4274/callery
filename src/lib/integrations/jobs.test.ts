import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { MongoServerError, ObjectId, type Db } from 'mongodb';
import type { TranscriptionExecution } from '@/lib/transcription/manual';
import { ProcessingError } from '@/lib/transcription/processing-errors';
import type { Recording } from '@/lib/db/types';
import { recordingNeedsRefresh } from '@/lib/recording-refresh';
import { acquireRecordingMutationLease, advanceAudioAdmissionPhase, acquireRecordingProcessingLease, claimExpiredProcessingSlot, quarantineProcessingSlot, readProcessingCoordinator, renewProcessingSlot, releaseProcessingSlot, releaseRecordingMutationLease,
    reserveProcessingSlot, settleProviderWait, updateProcessingLimits } from '@/lib/processing-coordinator';
import { transcriptRevision } from '@/lib/transcription/ai-work-plan';

type Row = Record<string, unknown>;
// This stateful boundary double exercises dispatcher decisions and claim filters.
// Actual MongoDB atomicity, indexes and leases require jobs.integration.test.ts.
function copy<T>(value: T): T {
    if (value instanceof ObjectId) return new ObjectId(value.toHexString()) as T;
    if (value instanceof Date) return new Date(value) as T;
    if (Array.isArray(value)) return value.map(copy) as T;
    if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, copy(item)])) as T;
    return value;
}
function equal(left: unknown, right: unknown): boolean {
    if (left instanceof ObjectId || right instanceof ObjectId) return left instanceof ObjectId && right instanceof ObjectId && left.equals(right);
    if (left instanceof Date && right instanceof Date) return left.getTime() === right.getTime();
    if (Array.isArray(left) && !Array.isArray(right)) return left.some(item => equal(item, right));
    return left === right;
}
function compare(left: unknown, right: unknown): number {
    if (equal(left, right)) return 0;
    if (left === undefined) return -1;
    if (right === undefined) return 1;
    if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : 1;
    return Number(left) < Number(right) ? -1 : 1;
}
function matches(row: Row, filter: Row): boolean {
    return Object.entries(filter).every(([field, expected]) => {
        if (field === '$or') return (expected as Row[]).some(branch => matches(row, branch));
        if (field === '$and') return (expected as Row[]).every(branch => matches(row, branch));
        const actual = field.split('.').reduce<unknown>((value, part) => value && typeof value === 'object' ? (value as Row)[part] : undefined, row);
        if (Array.isArray(expected)) return JSON.stringify(actual) === JSON.stringify(expected);
        if (expected && typeof expected === 'object' && !(expected instanceof Date) && !(expected instanceof ObjectId)) {
            return Object.entries(expected as Row).every(([operator, operand]) => {
                if (operator === '$exists') return (actual !== undefined) === operand;
                if (operator === '$in') return (operand as unknown[]).some(item => equal(actual, item));
                if (operator === '$nin') return !(operand as unknown[]).some(item => equal(actual, item));
                if (operator === '$ne') return !equal(actual, operand);
                if (operator === '$type') return operand === 'string' && typeof actual === 'string' || operand === 'date' && actual instanceof Date;
                if (operator === '$lte') return actual !== undefined && compare(actual, operand) <= 0;
                if (operator === '$lt') return actual !== undefined && compare(actual, operand) < 0;
                if (operator === '$gte') return actual !== undefined && compare(actual, operand) >= 0;
                if (operator === '$gt') return actual !== undefined && compare(actual, operand) > 0;
                throw new Error(`Unsupported test query operator ${operator}`);
            });
        }
        return equal(actual, expected);
    });
}
function patch(row: Row, update: Row, inserting = false) {
    for (const [field, value] of Object.entries({ ...update.$set as Row || {}, ...(inserting ? update.$setOnInsert as Row || {} : {}) })) {
        const parts = field.split('.');
        let target = row;
        for (const part of parts.slice(0, -1)) {
            if (!target[part] || typeof target[part] !== 'object') target[part] = {};
            target = target[part] as Row;
        }
        target[parts.at(-1)!] = copy(value);
    }
    for (const field of Object.keys(update.$unset as Row || {})) {
        const parts = field.split('.');
        const target = parts.slice(0, -1).reduce<Row | undefined>((value, part) => value?.[part] as Row | undefined, row);
        if (target) delete target[parts.at(-1)!];
    }
    for (const [field, value] of Object.entries(update.$addToSet as Row || {})) {
        const entries = row[field] as unknown[] | undefined ?? [];
        if (!entries.some(entry => JSON.stringify(entry) === JSON.stringify(value))) row[field] = [...entries, copy(value)];
    }
    for (const [field, value] of Object.entries(update.$inc as Row || {})) row[field] = Number(row[field] || 0) + Number(value);
}
class Rows {
    values: Row[] = [];
    find(filter: Row = {}) {
        let values = this.values.filter(row => matches(row, filter));
        const cursor = {
            sort: (sort: Row) => {
                values.sort((left, right) => {
                    for (const [key, direction] of Object.entries(sort)) {
                        const order = compare(left[key], right[key]) * Number(direction);
                        if (order) return order;
                    }
                    return 0;
                });
                return cursor;
            },
            batchSize: (_limit: number) => cursor,
            limit: (limit: number) => { values = values.slice(0, limit); return cursor; },
            project: (_projection: Row) => cursor,
            toArray: async () => values.map(copy),
            async *[Symbol.asyncIterator]() { for (const row of values) yield copy(row); },
        };
        return cursor;
    }
    async findOne(filter: Row = {}, options?: { sort?: Row }) {
        if (!options?.sort) return copy(this.values.find(row => matches(row, filter)) || null);
        const [first] = await this.find(filter).sort(options.sort).limit(1).toArray();
        return first || null;
    }
    async countDocuments(filter: Row = {}) { return this.values.filter(row => matches(row, filter)).length; }
    async distinct(field: string, filter: Row = {}) { return [...new Set(this.values.filter(row => matches(row, filter)).map(row => row[field]))]; }
    async insertOne(row: Row) { this.values.push(copy(row)); return { insertedId: row._id }; }
    async findOneAndUpdate(filter: Row, update: Row, options: { upsert?: boolean; returnDocument?: string } = {}) {
        let row = this.values.find(candidate => matches(candidate, filter));
        const before = copy(row || null);
        if (!row && options.upsert) {
            if (this.values.some(candidate => equal(candidate._id, filter._id))) throw new MongoServerError({ message: 'duplicate', code: 11000 });
            row = Object.fromEntries(Object.entries(filter).filter(([, value]) => !value || typeof value !== 'object'));
            patch(row, update, true);
            this.values.push(row);
        } else if (row) patch(row, update);
        return options.returnDocument === 'after' ? copy(row || null) : before;
    }
    async updateOne(filter: Row, update: Row, options: { upsert?: boolean } = {}) {
        const matched = this.values.find(row => matches(row, filter));
        const before = matched ? JSON.stringify(matched) : undefined;
        await this.findOneAndUpdate(filter, update, options);
        return { matchedCount: matched ? 1 : 0, modifiedCount: matched && before !== JSON.stringify(matched) ? 1 : 0, upsertedCount: !matched && options.upsert ? 1 : 0 };
    }
    async updateMany(filter: Row, update: Row) {
        const matching = this.values.filter(row => matches(row, filter));
        for (const row of matching) patch(row, update);
        return { matchedCount: matching.length };
    }
    async deleteOne(filter: Row) { const index = this.values.findIndex(row => matches(row, filter)); if (index >= 0) this.values.splice(index, 1); }
}
class MemoryDatabase {
    tables = new Map<string, Rows>();
    collection(name: string) { let table = this.tables.get(name); if (!table) { table = new Rows(); this.tables.set(name, table); } return table; }
    asDb() { return this as unknown as Db; }
}

interface RunnerState {
    database: MemoryDatabase;
    calls: { owner: string; recordingId: string; execution: TranscriptionExecution }[];
    rejectId?: string;
    complete: boolean;
    continuation?: boolean;
    onRun?: () => Promise<void>;
    searchCalls: { owner: string; recordingId: string; execution: TranscriptionExecution; profileId: string; revision: string }[];
    onSearchRun?: () => Promise<void | 'continue'>;
    searchRecoverySafe?: boolean;
    cancelLocal?: (owner: string, id: string, attempt: string) => Promise<void>;
}
const stateKey = Symbol.for('vosift.test.queue-unit');
const shared = globalThis as typeof globalThis & { [stateKey]: RunnerState };
const hook = registerHooks({
    resolve(specifier, context, nextResolve) {
        if (context.parentURL?.endsWith('/transcription/execution.ts') && specifier === '@/lib/mongodb') return {
            url: `data:text/javascript,${encodeURIComponent(`export const Collections={RECORDINGS:'recordings'}; export async function getMongoDb(){return globalThis[Symbol.for('vosift.test.queue-unit')].database.asDb();}`)}`, shortCircuit: true,
        };
        if (context.parentURL?.endsWith('/integrations/jobs.ts') && specifier === './database') return {
            url: `data:text/javascript,${encodeURIComponent(`export const IntegrationCollections={jobs:'integration_jobs'}; export async function integrationDb(){return globalThis[Symbol.for('vosift.test.queue-unit')].database.asDb();}`)}`, shortCircuit: true,
        };
        if (context.parentURL?.endsWith('/integrations/jobs.ts') && specifier === '@/lib/transcription/manual') return {
            url: `data:text/javascript,${encodeURIComponent(`export async function validateTranscriptionRequest(owner,id,options){if(globalThis[Symbol.for('vosift.test.queue-unit')].rejectId===id)throw new Error('Fixture provider unavailable');return {success:true,providerId:options?.provider||'soniox'};} export async function executeTranscription(owner, recordingId, options, execution) {
                const state = globalThis[Symbol.for('vosift.test.queue-unit')];
                state.calls.push({ owner, recordingId, execution });
                const rows = state.database.collection('recordings').values;
                const row = rows.find(row => row._id.toString() === recordingId && row.authSubject === owner);
                Object.assign(row, { transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId, transcriptionStatus: state.complete ? 'completed' : 'processing', externalTranscriptionId: 'provider-' + recordingId });
                await state.onRun?.();
                return { success: true, ...(state.continuation ? { continuation: true } : {}) };
            }`)}`,
            shortCircuit: true,
        };
        if (context.parentURL?.endsWith('/integrations/jobs.ts') && specifier === '@/lib/billing-runtime/transcription-receipt') return {
            url: `data:text/javascript,${encodeURIComponent(`export async function cancelUnsubmittedAudio(owner, id, attempt) {
                await globalThis[Symbol.for('vosift.test.queue-unit')].cancelLocal?.(owner, id, attempt);
            }`)}`, shortCircuit: true,
        };
        if (context.parentURL?.endsWith('/integrations/jobs.ts') && specifier === '@/lib/search/reindex') return {
            url: `data:text/javascript,${encodeURIComponent(`export async function runSearchIndexJob(owner, recordingId, execution, profileId, revision) {
                const state = globalThis[Symbol.for('vosift.test.queue-unit')];
                state.searchCalls.push({ owner, recordingId, execution, profileId, revision });
                return await state.onSearchRun?.();
            }
            export async function isSearchIndexRetrySafe() {
                return globalThis[Symbol.for('vosift.test.queue-unit')].searchRecoverySafe ?? true;
            }`)}`, shortCircuit: true,
        };
        return nextResolve(specifier, context);
    },
});
const { batchJobId, recordingJobStatus, reconcileTranscriptionBatches, assertQueuedWebhookExecution, dispatchTranscriptionJobs, enqueueSearchIndex, enqueueTranscriptRefresh, resumeTranscriptRefresh, enqueueTranscription, isTranscriptionExecutionAuthorized, processTranscriptionJobs, queueDeferredTranscriptionCompletion, requestTranscription, resetBatchJobsForRetry, settleQueuedTranscription } = await import('./jobs');
const { saveAcceptedTranscriptionResult, updateEnrichmentCheckpoint, updateTranscriptionAttempt } = await import('@/lib/transcription/execution');
after(() => hook.deregister());

function setup(count: number) {
    const database = new MemoryDatabase();
    const state: RunnerState = { database, calls: [], searchCalls: [], complete: true };
    shared[stateKey] = state;
    database.collection('users').values.push({ authSubject: 'owner', transcriptionSettings: { autoTranscribe: true } });
    database.collection('processing_coordinator').values.push({ _id: 'pool', version: 2, revision: 0, limits: { active: 1, asyncGlobal: 4, asyncPerProvider: 1, asyncPerOwner: 1 }, slots: [], waits: [] });
    const recordings = Array.from({ length: count }, () => ({ _id: new ObjectId(), authSubject: 'owner', duration: 600, transcriptionStatus: 'pending', updatedAt: new Date() }));
    database.collection('recordings').values.push(...recordings);
    return { state, database, db: database.asDb(), recordings };
}

function processingSlotFixture(database: MemoryDatabase, recordingId: string, jobId: string, attemptId: string, until = new Date(0)) {
    const slot = { slotId: 0, token: 'fixture-worker', state: 'running', paidStarted: true,
        owner: 'owner', recordingId, jobId, attemptId, until };
    const pool = database.collection('processing_coordinator').values[0];
    (pool.slots as Row[]).push(slot);
    return slot;
}

test('an unusable synchronous result remains visible for administrator review without consuming a slot', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const id = recording._id.toString();
    await enqueueTranscription('owner', id, { provider: 'gemini' }, `manual:${id}`, false, db);
    const details = { stage: 'transcription', state: 'needs_review', code: 'empty_transcript', retryAction: 'contact_admin', providerOutcome: 'responded' } as const;
    state.complete = false;
    state.onRun = async () => { throw new ProcessingError('No transcript text.', details); };
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'needs_review');
    assert.deepEqual(job.processingStatus, details);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    assert.equal(recording.processingLease?.attemptId, job.attemptId);
    assert.ok(recording.processingLease?.reviewAt instanceof Date);
    await assert.rejects(requestTranscription('owner', recording, { acknowledgeProviderOutcome: true }), /administrator review/);
});

test('a deterministic summary funding block is failed with a resume action, not an uncertain provider review', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    const details = { stage: 'summary', state: 'blocked', code: 'ai_budget_exhausted', retryAction: 'resume_enrichment', providerOutcome: 'not_started' } as const;
    state.onRun = async () => { throw new ProcessingError('The accepted AI budget is insufficient.', details); };
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'failed');
    assert.deepEqual(job.processingStatus, details);
});

test('saved audio and a local-looking message never hide another uncertain AI or audio attempt', async () => {
    const { database, db, recordings } = setup(1);
    const recording = recordings[0] as unknown as Recording;
    Object.assign(recording, { transcriptionStatus: 'failed', transcriptionEnrichmentPending: true,
        fullTranscript: [{ speakerId: 'A', text: 'Saved', words: [] }], transcriptionReceipt: { readyAt: new Date() } });
    const id = recording._id.toString();
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'needs_review', attemptId: 'legacy-budget', error: 'Fixture provider outcome unknown' });
    await enqueueTranscription('owner', id, {}, `auto:${id}`, true, db);
    Object.assign(database.collection('integration_jobs').values[1], { state: 'needs_review', attemptId: 'uncertain', error: 'Provider connection lost' });
    await assert.rejects(requestTranscription('owner', recording, {}), /provider outcome is uncertain/);
    assert.equal(database.collection('integration_jobs').values[0].state, 'needs_review');
    assert.equal(database.collection('integration_jobs').values[1].state, 'needs_review');
});

test('retry history is bounded by refusing more attempts instead of discarding prior outcomes', async () => {
    const { database, db, recordings } = setup(1);
    const recording = recordings[0] as unknown as Recording;
    recording.transcriptionStatus = 'failed';
    const id = recording._id.toString();
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'failed', attemptId: 'last-attempt', error: 'Known rejection',
        attemptHistory: Array.from({ length: 32 }, (_, n) => ({ attemptId: `prior-${n}`, state: 'failed' })) });
    await assert.rejects(requestTranscription('owner', recording, {}), /history is full/);
    assert.equal(job.state, 'failed'); assert.equal(job.attemptId, 'last-attempt');
    assert.equal((job.attemptHistory as unknown[]).length, 32);
});

test('callback/job reconciliation preserves a known blocked enrichment outcome', async () => {
    const { database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString(), jobId = `manual:${id}`, attemptId = 'accepted';
    await enqueueTranscription('owner', id, {}, jobId, false, db);
    const details = { stage: 'transliteration', state: 'blocked', code: 'ai_budget_exhausted', retryAction: 'resume_enrichment', providerOutcome: 'not_started' } as const;
    Object.assign(database.collection('integration_jobs').values[0], { state: 'running', attemptId });
    Object.assign(recordings[0], { transcriptionStatus: 'failed', transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
        transcriptionEnrichmentPending: true, processingStatus: details });
    await settleQueuedTranscription('owner', id, { jobId, attemptId }, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'failed'); assert.deepEqual(job.processingStatus, details);
    const [event] = job.webhookEvents as Row[];
    assert.equal(event.type, 'recording.processing_failed');
    assert.equal(event.recordingId, id);
    assert.equal(event.status, 'failed');
});

test('simultaneous worker calls cannot enter a second recording pipeline', async () => {
    const { state, db, recordings } = setup(2);
    for (const recording of recordings) await enqueueTranscription('owner', recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    let entered!: () => void;
    let finish!: () => void;
    const running = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    state.complete = false;
    state.onRun = async () => { entered(); await gate; };
    const first = processTranscriptionJobs(1, db);
    await running;
    assert.equal(await processTranscriptionJobs(1, db), 0);
    assert.equal(state.calls.length, 1);
    finish();
    assert.equal(await first, 1);
});

test('detached async work observes the configured per-owner bound until its callback completes', async () => {
    const { state, database, db, recordings } = setup(2);
    state.complete = false;
    for (const recording of recordings) await enqueueTranscription('owner', recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    const first = state.calls[0];
    assert.equal(await processTranscriptionJobs(10, db), 0);
    assert.equal(state.calls.length, 1);
    database.collection('recordings').values.find(row => row._id!.toString() === first.recordingId)!.transcriptionStatus = 'completed';
    await settleQueuedTranscription('owner', first.recordingId, first.execution, db);
    assert.equal(await processTranscriptionJobs(1, db), 1);
    const second = state.calls[1];
    await settleQueuedTranscription('owner', first.recordingId, first.execution, db);
    assert.equal((database.collection('processing_coordinator').values[0].slots as Row[]).length, 0);
    assert.equal((database.collection('processing_coordinator').values[0].waits as Row[])[0].jobId, second.execution.jobId);
});

test('queue observes pause between recordings and never starts unapproved dates or saved batches', async () => {
    const { state, database, db, recordings } = setup(4);
    const ids = recordings.map(recording => recording._id.toString());
    const batch = { _id: 'approved', owner: 'owner', status: 'running', provider: 'gemini', model: 'test', recordingIds: ids.slice(0, 2) };
    database.collection('transcription_batches').values.push(batch, { _id: 'saved', owner: 'owner', status: 'draft', recordingIds: [ids[2]] });
    state.onRun = async () => { batch.status = 'paused'; };
    assert.equal(await processTranscriptionJobs(10, db), 1);
    assert.equal(state.calls.length, 1);
    assert.equal(await processTranscriptionJobs(10, db), 0);
    batch.status = 'running';
    state.onRun = undefined;
    assert.equal(await processTranscriptionJobs(10, db), 1);
    assert.equal(batch.status, 'completed');
    assert.deepEqual(new Set(state.calls.map(call => call.recordingId)), new Set(ids.slice(0, 2)));
    assert.equal(database.collection('integration_jobs').values.some(job => [ids[2], ids[3]].includes(String(job.recordingId))), false);
});

test('interrupted unknown provider outcomes require review and preserve saved enrichment on retry', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    const jobId = batchJobId('review', id);
    database.collection('transcription_batches').values.push({ _id: 'review', owner: 'owner', status: 'running', provider: 'gemini', model: 'test', recordingIds: [id] });
    await enqueueTranscription('owner', id, { provider: 'gemini', model: 'test' }, jobId, false, db, 'review');
    Object.assign(database.collection('integration_jobs').values[0], { state: 'running', attemptId: 'old', leaseUntil: new Date(0) });
    Object.assign(recordings[0], { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: 'old', transcriptionEnrichmentPending: true, fullTranscript: ['Saved transcript'], summary: 'Saved summary' });
    processingSlotFixture(database, id, jobId, 'old');
    assert.equal(await processTranscriptionJobs(10, db), 0);
    assert.equal(state.calls.length, 0);
    assert.equal(database.collection('integration_jobs').values[0].state, 'needs_review');
    assert.equal(database.collection('transcription_batches').values[0].status, 'needs_review');
    await resetBatchJobsForRetry('owner', 'review', [id], db);
    assert.equal(database.collection('integration_jobs').values[0].state, 'pending');
    assert.equal(database.collection('integration_jobs').values[0].attemptId, undefined);
    assert.equal((database.collection('integration_jobs').values[0].attemptHistory as Row[])[0].attemptId, 'old');
    assert.deepEqual((recordings[0] as Row).fullTranscript, ['Saved transcript']);
    assert.equal((recordings[0] as Row).summary, 'Saved summary');
    assert.equal(state.calls.length, 0);
});

test('already queued automatic and manual jobs for one recording make only one paid submission', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    await enqueueTranscription('owner', id, {}, `auto:${id}`, true, db);
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    assert.equal(state.calls.length, 1);
    assert.equal(database.collection('integration_jobs').values.filter(job => job.state === 'completed').length, 2);
    assert.equal(database.collection('integration_jobs').values.flatMap(job => job.webhookEvents ?? []).length, 1);
});

test('a persisted explicit retranscription approval can process an already completed recording', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    recordings[0].transcriptionStatus = 'completed';
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db, undefined, true);
    assert.equal(database.collection('integration_jobs').values[0].retranscribe, true);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    assert.equal(state.calls.length, 1);
});

test('a current callback hands its saved result to the queue without acquiring an execution lease', async () => {
    const { state, database, db, recordings } = setup(2);
    state.complete = false;
    for (const recording of recordings) await enqueueTranscription('owner', recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    const current = state.calls[0];
    assert.equal(await assertQueuedWebhookExecution('owner', current.recordingId, current.execution, db), undefined);
    assert.equal((database.collection('processing_coordinator').values[0].slots as Row[]).length, 0);
    assert.equal((database.collection('processing_coordinator').values[0].waits as Row[]).length, 1);
});

test('a stale callback cannot renew or release a different execution attempt', async () => {
    const { state, database, db, recordings } = setup(2);
    state.complete = false;
    for (const recording of recordings) await enqueueTranscription('owner', recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    const old = state.calls[0];
    recordings[0].transcriptionStatus = 'completed';
    await settleQueuedTranscription('owner', old.recordingId, old.execution, db);
    assert.equal(await processTranscriptionJobs(10, db), 1);
    const current = state.calls[1];
    const slot = (database.collection('processing_coordinator').values[0].waits as Row[])[0];
    const until = (slot.until as Date).getTime();
    await assert.rejects(assertQueuedWebhookExecution('owner', old.recordingId, old.execution, db), /no longer owns/);
    assert.equal(slot.jobId, current.execution.jobId);
    assert.equal(slot.attemptId, current.execution.attemptId);
    assert.equal((slot.until as Date).getTime(), until);
    await settleQueuedTranscription('owner', old.recordingId, old.execution, db);
    assert.equal(slot.jobId, current.execution.jobId);
});


test('late saved completion requeues only enrichment while another account keeps its global slot', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString(), execution = { jobId: `manual:${id}`, attemptId: 'original-paid-attempt' };
    await enqueueTranscription('owner', id, {}, execution.jobId, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'needs_review', attemptId: execution.attemptId, error: 'No callback within 24 hours' });
    Object.assign(recordings[0], { transcriptionStatus: 'pending', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        transcriptionResultAttemptId: execution.attemptId, transcriptionEnrichmentPending: true, fullTranscript: ['Saved original source'], transcriptionCompletionPending: execution });
    processingSlotFixture(database, new ObjectId().toString(), 'other-job', 'other-attempt', new Date(Date.now() + 600_000));
    await queueDeferredTranscriptionCompletion('owner', id, execution, db);
    assert.equal(database.collection('integration_jobs').values[0].state, 'pending');
    assert.equal((await readProcessingCoordinator(db)).slots[0].jobId, 'other-job');
    assert.equal((recordings[0] as Row).transcriptionCompletionPending, undefined);
    assert.equal(state.calls.length, 0);
    assert.equal(await processTranscriptionJobs(1, db), 0, 'Queued enrichment must wait for the existing slot');
    assert.equal(state.calls.length, 0);
});

test('cron repairs a crash between late transcript persistence and queue handoff without losing the old outcome', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString(), execution = { jobId: `manual:${id}`, attemptId: 'original-paid-attempt' };
    await enqueueTranscription('owner', id, {}, execution.jobId, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'needs_review', attemptId: execution.attemptId, error: 'Original timeout' });
    Object.assign(recordings[0], { transcriptionStatus: 'pending', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        transcriptionResultAttemptId: execution.attemptId, transcriptionEnrichmentPending: true, fullTranscript: ['Saved original source'], transcriptionCompletionPending: execution });
    await processTranscriptionJobs(1, db);
    assert.equal(state.calls.length, 1);assert.deepEqual((recordings[0] as Row).fullTranscript, ['Saved original source']);
    assert.equal((recordings[0] as Row).transcriptionCompletionPending, undefined);
    const history = database.collection('integration_jobs').values[0].attemptHistory as Row[];
    assert.equal(history[0].attemptId, execution.attemptId);assert.equal(history[0].error, 'Original timeout');
});

test('accepted pending work is visible on its recording without changing provider outcome evidence', async () => {
    const { state, database, db, recordings } = setup(2);
    const id = recordings[0]._id.toString();
    const prior = { stage: 'transcription', state: 'failed', providerOutcome: 'responded' };
    Object.assign(recordings[0], { processingStatus: prior });
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, `manual:${id}`);
    assert.deepEqual((recordings[0] as Row).processingStatus, prior);
    assert.equal((recordings[1] as Row).transcriptionQueuedJobId, undefined, 'An unrequested recording must not look queued');
    assert.equal(state.calls.length, 0);
    delete (recordings[0] as Row).transcriptionQueuedJobId;
    await requestTranscription('owner', recordings[0] as Recording, {});
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, `manual:${id}`, 'Reusing a pending request repairs its presentation marker');
    await processTranscriptionJobs(1, db);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, undefined);
    assert.equal(database.collection('integration_jobs').values[0].state, 'completed');
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, undefined, 'A completed journal cannot recreate a queued marker');
});

test('a policy rejection before provider execution clears the marker and publishes a terminal failure', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    await enqueueTranscription('owner', id, {}, `auto:${id}`, true, db);
    Object.assign(database.collection('users').values[0], { transcriptionSettings: { autoTranscribe: false } });
    await processTranscriptionJobs(1, db);
    assert.equal(state.calls.length, 0);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, undefined);
    assert.equal(recordings[0].transcriptionStatus, 'failed');
    assert.equal(((recordings[0] as Row).processingStatus as Row).providerOutcome, 'not_started');
    const [event] = database.collection('integration_jobs').values[0].webhookEvents as Row[];
    assert.equal(event.type, 'recording.processing_failed');
});

test('cron repairs a marker left behind by terminal queue settlement', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    await enqueueTranscription('owner', id, {}, `manual:${id}`, false, db);
    const status = { stage: 'transcription', state: 'blocked', code: 'provider_configuration', providerOutcome: 'not_started' };
    Object.assign(database.collection('integration_jobs').values[0], { state: 'failed', processingStatus: status, error: 'Provider configuration changed.' });
    await processTranscriptionJobs(1, db);
    assert.equal(state.calls.length, 0);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, undefined);
    assert.deepEqual((recordings[0] as Row).processingStatus, status);
    assert.equal(recordings[0].transcriptionStatus, 'failed');
});

test('a dispatcher crash before recording claim stops queued presentation for explicit outcome review', async () => {
    const { state, database, db, recordings } = setup(1);
    const id = recordings[0]._id.toString(), jobId = `manual:${id}`;
    await enqueueTranscription('owner', id, {}, jobId, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'running', attemptId: 'interrupted-before-claim', leaseUntil: new Date(0) });
    processingSlotFixture(database, id, jobId, 'interrupted-before-claim');
    await processTranscriptionJobs(1, db);
    assert.equal(state.calls.length, 0);
    assert.equal((recordings[0] as Row).transcriptionQueuedJobId, undefined);
    assert.equal(recordings[0].transcriptionStatus, 'failed');
    assert.equal(((recordings[0] as Row).processingStatus as Row).state, 'needs_review');
});

test('recovery parks a rejected callback if settlement stopped between the job update and the recording lease', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording, id = recording._id.toString();
    state.complete = false;
    await enqueueTranscription('owner', id, { provider: 'soniox' }, `manual:${id}`, false, db);
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    const processingStatus = { stage: 'transcription', state: 'needs_review', code: 'transcript_envelope_exceeded',
        retryAction: 'contact_admin', providerOutcome: 'responded' } as const;
    Object.assign(job, { state: 'needs_review', processingStatus });
    Object.assign(recording, { transcriptionStatus: 'failed', processingStatus });
    assert.equal((await readProcessingCoordinator(db)).waits.length, 1);
    await processTranscriptionJobs(0, db);
    const reviewAt = recording.processingLease?.reviewAt;
    assert.ok(reviewAt instanceof Date);
    assert.equal((await readProcessingCoordinator(db)).waits.length, 0);
    await settleQueuedTranscription('owner', id, state.calls[0].execution, db);
    assert.deepEqual(recording.processingLease?.reviewAt, reviewAt);
    assert.equal(state.calls.length, 1);
});

test('a submitted callback timeout publishes terminal recording status after its queue marker was cleared', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    state.complete = false;
    state.onRun = async () => { Object.assign(recording, {
        processingStatus: { stage: 'transcription', state: 'running', providerOutcome: 'not_started' }, updatedAt: new Date(0),
    }); };
    await enqueueTranscription('owner', recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    await processTranscriptionJobs(1, db);
    assert.equal(recording.transcriptionQueuedJobId, undefined);
    assert.equal(recordingNeedsRefresh(recording), true);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'submitted');
    job.submittedAt = new Date(Date.now() - 25 * 60 * 60_000);
    (database.collection('processing_coordinator').values[0].waits as Row[])[0].until = new Date(0);

    await processTranscriptionJobs(0, db);

    assert.equal(job.state, 'needs_review');
    assert.equal(recording.transcriptionStatus, 'failed');
    assert.equal(recording.processingStatus?.state, 'needs_review');
    assert.equal(recording.processingStatus?.retryAction, 'review_provider');
    assert.equal(recording.processingStatus?.providerOutcome, 'unknown');
    assert.ok(recording.updatedAt.getTime() > 0);
    assert.equal(recordingNeedsRefresh(recording), false);
    assert.equal(state.calls.length, 1, 'Recovery must not repeat the provider call');
    await requestTranscription('owner', recording, { acknowledgeProviderOutcome: true });
    assert.equal(job.state, 'pending', 'Explicit provider-outcome review permits retry');
});

function previousTimeout(database: MemoryDatabase, recording: Row) {
    const id = (recording._id as ObjectId).toString(), jobId = `manual:${id}`;
    Object.assign(recording, { transcriptionStatus: 'failed', transcriptionJobId: jobId, transcriptionAttemptId: 'timed-out-attempt',
        processingStatus: { stage: 'transcription', state: 'running' }, transcriptionError: 'Original timeout explanation',
        fullTranscript: [{ speakerId: 'A', text: 'Retained source', words: [] }], summary: 'Retained summary', updatedAt: new Date(0) });
    const job: Row = { _id: jobId, owner: 'owner', recordingId: id, automatic: false, options: {}, state: 'needs_review',
        attemptId: 'timed-out-attempt', createdAt: new Date(0), leaseUntil: new Date(0),
        processingStatus: { stage: 'transcription', state: 'needs_review', code: 'provider_outcome_unknown', retryAction: 'review_provider', providerOutcome: 'unknown' } };
    database.collection('integration_jobs').values.push(job);
    return job;
}

test('a user acknowledgement does not orphan an uncertain audio receipt or a lost summary checkpoint', async () => {
    const { database, recordings } = setup(1);
    const row = recordings[0] as Row;
    const job = previousTimeout(database, row);
    row.transcriptionReceipt = { sourceAttemptId: job.attemptId };
    await assert.rejects(requestTranscription('owner', row as unknown as Recording, { acknowledgeProviderOutcome: true }), /administrator review/);
    delete row.transcriptionReceipt;
    Object.assign(row, { transcriptionEnrichmentPending: true, aiWorkCheckpoints: { summary: { state: 'unknown' } } });
    await assert.rejects(requestTranscription('owner', row as unknown as Recording, { acknowledgeProviderOutcome: true }), /administrator review/);
    assert.equal(job.state, 'needs_review');
});

test('cron repairs an existing failed recording left running after its terminal journal released the slot', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const job = previousTimeout(database, recording as unknown as Row);
    const snapshot = copy(recording);
    assert.equal(recording.transcriptionQueuedJobId, undefined);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    assert.equal(recordingNeedsRefresh(recording), true);

    await processTranscriptionJobs(0, db);

    assert.deepEqual(recording.processingStatus, job.processingStatus);
    assert.ok(recording.updatedAt.getTime() > 0);
    Object.assign(snapshot, { processingStatus: job.processingStatus, updatedAt: recording.updatedAt });
    assert.deepEqual(recording, snapshot, 'Repair preserves the original transcript, summary, error and failed ASR status');
    assert.equal(recordingNeedsRefresh(recording), false);
    assert.equal(state.calls.length, 0);
    await requestTranscription('owner', recording, { acknowledgeProviderOutcome: true });
    assert.equal(job.state, 'pending');
});

for (const mismatch of ['attempt', 'owner', 'recording', 'search_job', 'nonterminal_status', 'pending_request'] as const) test(`terminal presentation repair ignores ${mismatch} evidence`, async () => {
    const { state, database, db, recordings } = setup(1);
    const source = recordings[0] as Row;
    const job = previousTimeout(database, source);
    if (mismatch === 'attempt') job.attemptId = 'other-attempt';
    if (mismatch === 'owner') job.owner = 'other-owner';
    if (mismatch === 'recording') job.recordingId = new ObjectId().toString();
    if (mismatch === 'search_job') job.kind = 'search_index';
    if (mismatch === 'nonterminal_status') job.processingStatus = { stage: 'transcription', state: 'running' };
    if (mismatch === 'pending_request') {
        job.state = 'pending';
        source.transcriptionQueuedJobId = job._id;
    }
    const snapshot = copy(source);

    await processTranscriptionJobs(0, db);

    assert.deepEqual(source, snapshot);
    assert.equal(state.calls.length, 0);
});

for (const race of ['new_attempt', 'new_queue_marker', 'completed_result', 'newer_revision'] as const) test(`terminal presentation repair preserves a concurrent ${race}`, async () => {
    const { state, database, db, recordings } = setup(1);
    const source = recordings[0] as Row;
    previousTimeout(database, source);
    const rows = database.collection('recordings');
    const update = rows.updateOne.bind(rows);
    let snapshot: Row | undefined;
    rows.updateOne = async (filter, patch, options) => {
        if (filter['processingStatus.state'] === 'running' && !snapshot) {
            if (race === 'new_attempt') source.transcriptionAttemptId = 'new-attempt';
            if (race === 'new_queue_marker') source.transcriptionQueuedJobId = 'new-queued-job';
            if (race === 'completed_result') {
                source.transcriptionStatus = 'completed';
                source.processingStatus = { stage: 'completed', state: 'completed' };
            }
            if (race === 'newer_revision') source.updatedAt = new Date();
            snapshot = copy(source);
        }
        return update(filter, patch, options);
    };

    await processTranscriptionJobs(0, db);

    assert.ok(snapshot);
    assert.deepEqual(source, snapshot);
    assert.equal(state.calls.length, 0);
});

test('terminal presentation repair drains at most 100 existing stuck records per invocation', async () => {
    const { state, database, db, recordings } = setup(101);
    for (const recording of recordings) previousTimeout(database, recording);

    await processTranscriptionJobs(0, db);

    assert.equal(recordings.filter(recording => ((recording as Row).processingStatus as Row).state === 'needs_review').length, 100);
    await processTranscriptionJobs(0, db);
    assert.equal(recordings.filter(recording => ((recording as Row).processingStatus as Row).state === 'needs_review').length, 101);
    assert.equal(state.calls.length, 0);
});

test('interrupted claimed enrichment publishes terminal status without losing the saved result', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const jobId = `manual:${recording._id}`;
    await enqueueTranscription('owner', recording._id.toString(), {}, jobId, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'running', attemptId: 'interrupted', leaseUntil: new Date(0) });
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: 'interrupted',
        transcriptionEnrichmentPending: true, fullTranscript: ['Saved transcript'], summary: 'Saved summary',
        processingStatus: { stage: 'summary', state: 'running' }, updatedAt: new Date(0) });
    delete recording.transcriptionQueuedJobId;
    processingSlotFixture(database, recording._id.toString(), jobId, 'interrupted');

    await processTranscriptionJobs(0, db);

    assert.equal(recording.processingStatus?.stage, 'summary');
    assert.equal(recording.processingStatus?.state, 'needs_review');
    assert.equal(recording.transcriptionStatus, 'failed');
    assert.ok(recording.updatedAt.getTime() > 0);
    assert.equal(recordingNeedsRefresh(recording), false);
    assert.deepEqual(recording.fullTranscript, ['Saved transcript']);
    assert.equal(recording.summary, 'Saved summary');
    assert.equal(state.calls.length, 0);
});

test('a checkpoint delayed past timeout recovery cannot overwrite the terminal recording status', async () => {
    const { database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const id = recording._id.toString(), jobId = `manual:${id}`, attemptId = 'late-checkpoint';
    const until = new Date(Date.now() + 60_000);
    const slot = processingSlotFixture(database, id, jobId, attemptId, until);
    await enqueueTranscription('owner', id, {}, jobId, false, db);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'running', attemptId, leaseUntil: until });
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
        transcriptionEnrichmentPending: true, fullTranscript: [{ speakerId: 'A', text: 'Saved transcript', words: [] }],
        processingStatus: { stage: 'summary', state: 'running' }, processingLease: { kind: 'processing', token: slot.token, jobId, attemptId, until } });
    delete recording.transcriptionQueuedJobId;
    const execution = { jobId, attemptId, slotId: 0 };
    assert.equal(await updateEnrichmentCheckpoint('owner', id, copy(recording), { summary: 'Saved checkpoint' }, execution), 1);
    const previous = copy(recording);
    const rows = database.collection('recordings'), write = rows.updateOne.bind(rows);
    let recovered = false;
    rows.updateOne = async (filter, update, options) => {
        if (update.$inc && !recovered) {
            recovered = true;
            slot.until = new Date(0);
            await processTranscriptionJobs(0, db);
            assert.equal(recording.transcriptionStatus, 'failed');
            assert.equal(job.state, 'needs_review');
        }
        return write(filter, update, options);
    };
    await assert.rejects(updateEnrichmentCheckpoint('owner', id, previous,
        { summary: 'Delayed summary', processingStatus: { stage: 'summary', state: 'running', providerOutcome: 'responded' } },
        execution), /newer processing checkpoint or transcript/);
    assert.equal(recovered, true);
    assert.equal(recording.transcriptionStatus, 'failed');
    assert.equal(recording.processingStatus?.state, 'needs_review');
    assert.equal(recording.summary, 'Saved checkpoint');
    assert.equal(recording.aiWorkRevision, 1);
    assert.deepEqual(recording.fullTranscript, previous.fullTranscript);
});

test('terminal recovery fences ordinary transcription results while allowing deferred acceptance of the exact provider result', async () => {
    const { database, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const id = recording._id.toString(), jobId = `manual:${id}`, attemptId = 'late-result';
    const until = new Date(Date.now() + 60_000);
    const slot = processingSlotFixture(database, id, jobId, attemptId, until);
    const execution = { jobId, attemptId, slotId: 0 };
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
        externalTranscriptionId: 'accepted-provider-result', processingLease: { kind: 'processing', token: slot.token, jobId, attemptId, until } });
    const previous = copy(recording), rows = database.collection('recordings'), write = rows.updateOne.bind(rows);
    let recovered = false;
    rows.updateOne = async (filter, update, options) => {
        if (!recovered) {
            recovered = true;
            recording.transcriptionStatus = 'failed';
            recording.processingStatus = { stage: 'transcription', state: 'needs_review', providerOutcome: 'unknown' };
            // The journal can be terminal before the recording lease is parked.
        }
        return write(filter, update, options);
    };
    const fullTranscript = [{ speakerId: 'A', text: 'Exact provider response', words: [] }];
    const patch = { fullTranscript, transcriptionStatus: 'pending' as const, transcriptionResultAttemptId: attemptId };
    assert.equal(await saveAcceptedTranscriptionResult('owner', id, previous, execution, patch, false), false);
    assert.equal(recording.transcriptionStatus, 'failed');
    assert.equal(recording.fullTranscript, undefined);
    recording.processingLease!.reviewAt = new Date();
    assert.equal(await saveAcceptedTranscriptionResult('owner', id, previous, execution, patch, true), true);
    assert.deepEqual(recording.fullTranscript, fullTranscript);
    assert.equal(recording.transcriptionStatus, 'pending');
});

for (const stopped of ['review', 'expired'] as const) test(`a worker cannot update an attempt whose recording lease entered ${stopped} after the slot check`, async () => {
    const { database, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const id = recording._id.toString(), jobId = `manual:${id}`, attemptId = 'stopped-attempt';
    const until = new Date(Date.now() + 60_000);
    const slot = processingSlotFixture(database, id, jobId, attemptId, until);
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: attemptId,
        processingLease: { kind: 'processing', token: slot.token, jobId, attemptId, until } });
    const rows = database.collection('recordings'), write = rows.updateOne.bind(rows);
    rows.updateOne = async (filter, update, options) => {
        // Simulate a timeout or review transition after assertProcessingLease returns.
        if (stopped === 'review') recording.processingLease!.reviewAt = new Date();
        else recording.processingLease!.until = new Date(0);
        return write(filter, update, options);
    };
    await assert.rejects(updateTranscriptionAttempt('owner', id, { jobId, attemptId, slotId: 0 }, { transcriptionError: 'Late worker error' }), /newer transcription attempt/);
    assert.equal(recording.transcriptionError, undefined);
});

test('a stale slot cannot fail a newer recording attempt', async () => {
    const { database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const oldJobId = `old:${recording._id}`;
    await enqueueTranscription('owner', recording._id.toString(), {}, oldJobId, false, db);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'running', attemptId: 'old-attempt', leaseUntil: new Date(0) });
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: 'new-job', transcriptionAttemptId: 'new-attempt',
        processingStatus: { stage: 'transcription', state: 'running' }, updatedAt: new Date(1234) });
    recording.transcriptionQueuedJobId = oldJobId;
    const snapshot = copy(recording);
    processingSlotFixture(database, recording._id.toString(), oldJobId, 'old-attempt');

    await processTranscriptionJobs(0, db);

    delete snapshot.transcriptionQueuedJobId;
    assert.deepEqual(recording, snapshot, 'Only the abandoned old presentation marker may be removed');
    assert.equal(database.collection('integration_jobs').values[0].state, 'needs_review');
});

for (const race of ['renewed', 'new_attempt', 'completed'] as const) test(`timeout recovery preserves a concurrently ${race} execution`, async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    const jobId = `manual:${recording._id}`;
    await enqueueTranscription('owner', recording._id.toString(), {}, jobId, false, db);
    const jobs = database.collection('integration_jobs');
    const job = jobs.values[0];
    Object.assign(job, { state: 'running', attemptId: 'initial-attempt', leaseUntil: new Date(0) });
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: 'initial-attempt',
        processingStatus: { stage: 'transcription', state: 'running' }, updatedAt: new Date(0) });
    delete recording.transcriptionQueuedJobId;
    const slot = processingSlotFixture(database, recording._id.toString(), jobId, 'initial-attempt');
    const originalUpdate = jobs.updateOne.bind(jobs);
    let snapshot: Recording | undefined;
    jobs.updateOne = async (filter, update, options) => {
        if ((update.$set as Row)?.state === 'needs_review' && !snapshot) {
            if (race === 'completed') {
                Object.assign(job, { state: 'completed' });
                Object.assign(recording, { transcriptionStatus: 'completed', processingStatus: { stage: 'completed', state: 'completed' },
                    fullTranscript: ['Newly completed result'], updatedAt: new Date() });
            } else {
                Object.assign(job, { leaseUntil: new Date(Date.now() + 600_000) });
                slot.until = new Date(Date.now() + 600_000);
                if (race === 'new_attempt') {
                    job.attemptId = 'new-attempt';
                    slot.attemptId = 'new-attempt';
                    recording.transcriptionAttemptId = 'new-attempt';
                }
            }
            snapshot = copy(recording);
        }
        return originalUpdate(filter, update, options);
    };

    await processTranscriptionJobs(0, db);

    assert.ok(snapshot);
    assert.deepEqual(recording, snapshot);
    assert.equal(job.state, race === 'completed' ? 'completed' : 'running');
    assert.equal(state.calls.length, 0);
    if (race !== 'completed') assert.equal(slot.jobId, jobId, 'A stale recovery cannot release the renewed slot');
});

function savedTranscript(recording: Row) {
    Object.assign(recording, { transcriptionStatus: 'completed', fullTranscript: [{ speakerId: 'A', text: 'Saved source text', words: [] }],
        summary: 'Original summary', processingStatus: { stage: 'completed', state: 'completed' },
        transcriptionAttemptId: 'original-asr-attempt', transcriptionJobId: 'original-asr-job' });
}

test('search-only jobs are idempotent for a transcript revision and do not change transcription presentation', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    const snapshot = copy(recording);
    const [first, duplicate] = await Promise.all([
        enqueueSearchIndex('owner', recording._id.toString(), 'profile', db),
        enqueueSearchIndex('owner', recording._id.toString(), 'profile', db),
    ]);
    assert.equal(first.jobId, duplicate.jobId);
    assert.equal(database.collection('integration_jobs').values.length, 1);
    assert.deepEqual(recording, snapshot);

    assert.equal(await processTranscriptionJobs(1, db), 1);

    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.kind, 'search_index');
    assert.equal(job.state, 'completed');
    assert.equal(state.calls.length, 0, 'Search indexing must never submit audio or generate a summary');
    assert.deepEqual(recording, snapshot);
    assert.equal(state.searchCalls.length, 1);
    assert.equal(state.searchCalls[0].profileId, 'profile');
    assert.equal(state.searchCalls[0].revision, job.searchTranscriptRevision);
    assert.equal(state.searchCalls[0].execution.jobId, job._id);
    // The runner boundary double records execution; publish its successful live
    // index explicitly before checking completed-request idempotency.
    recording.searchIndex = { state: 'ready', profileId: 'profile', transcriptRevision: String(job.searchTranscriptRevision),
        generation: 'published', totalPassages: 1, completedPassages: 1 };
    assert.equal((await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db)).state, 'completed');
    assert.equal(await processTranscriptionJobs(1, db), 0);

    recording.fullTranscript![0].text = 'Corrected source text';
    const changed = await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db);
    assert.notEqual(changed.jobId, first.jobId, 'Changed source text must receive fresh indexing work');
    const nextProfile = await enqueueSearchIndex('owner', recording._id.toString(), 'new-profile', db);
    assert.notEqual(nextProfile.jobId, changed.jobId, 'Embedding profiles have separate identities');
});

for (const liveIndex of ['other_profile', 'failed', 'other_revision', 'missing'] as const) test(`a completed indexing journal can rebuild its ${liveIndex} live index`, async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    const first = await enqueueSearchIndex('owner', recording._id.toString(), 'profile-a', db);
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    if (liveIndex !== 'missing') recording.searchIndex = {
        state: liveIndex === 'failed' ? 'failed' : 'ready',
        profileId: liveIndex === 'other_profile' ? 'profile-b' : 'profile-a',
        transcriptRevision: liveIndex === 'other_revision' ? 'older-source' : String(job.searchTranscriptRevision),
        generation: 'current-generation', totalPassages: 1, completedPassages: 1,
    };
    const snapshot = copy(recording);

    const rebuild = await enqueueSearchIndex('owner', recording._id.toString(), 'profile-a', db);

    assert.equal(rebuild.state, 'queued');
    assert.equal(rebuild.jobId, first.jobId);
    assert.equal(job.state, 'pending');
    assert.equal((job.attemptHistory as Row[])[0].state, 'completed');
    assert.deepEqual(recording, snapshot, 'Explicit admission must not publish or alter an index itself');
    assert.equal(state.searchCalls.length, 1, 'Enqueue does not run another provider call');
});

test('search indexing and transcription share one execution slot while retaining separate journals', async () => {
    const { state, database, db, recordings } = setup(2);
    savedTranscript(recordings[0]);
    const search = await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    await enqueueTranscription('owner', recordings[1]._id.toString(), {}, `manual:${recordings[1]._id}`, false, db);
    let entered!: () => void;
    let finish!: () => void;
    const running = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    state.onSearchRun = async () => { entered(); await gate; };
    const worker = processTranscriptionJobs(1, db);
    await running;
    assert.equal((database.collection('processing_coordinator').values[0].slots as Row[])[0].jobId, search.jobId);
    assert.equal(await processTranscriptionJobs(1, db), 0);
    assert.equal(state.calls.length, 0);
    finish();
    assert.equal(await worker, 1);
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.calls.length, 1);
    assert.equal(state.searchCalls.length, 1);
});

test('bounded search continuations retain saved work and resume with a fresh attempt in the shared slot', async () => {
    const { state, database, db, recordings } = setup(2);
    const source = recordings[0] as Row;
    savedTranscript(recordings[0]);
    const request = await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    const checkpoint = { id: 'same-funded-work', checkpoints: { 'passage-0': { state: 'completed', resultRef: 'saved-vector' } } };
    state.onSearchRun = async () => {
        source.searchIndexWork = copy(checkpoint);
        return 'continue';
    };

    assert.equal(await processTranscriptionJobs(1, db), 1);

    const job = database.collection('integration_jobs').values[0];
    const firstAttempt = state.searchCalls[0].execution.attemptId;
    assert.equal(job.state, 'pending');
    assert.equal(job.attemptId, firstAttempt, 'A pending slice retains proof of ownership until its successor claims the recording');
    assert.equal(job.leaseOwner, undefined);
    assert.equal((job.leaseUntil as Date).getTime(), 0);
    assert.equal((database.collection('processing_coordinator').values[0].slots as Row[]).length, 0);
    assert.deepEqual(source.searchIndexWork, checkpoint);
    assert.equal(recordings[0].transcriptionStatus, 'completed');
    assert.equal(state.calls.length, 0);
    await enqueueTranscription('owner', recordings[1]._id.toString(), {}, `manual:${recordings[1]._id}`, false, db);
    database.collection('integration_jobs').values.find(item => item._id === `manual:${recordings[1]._id}`)!.readyAt = new Date(+(job.readyAt as Date) + 1);
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.calls.length, 1, 'A pending transcription gets a turn before the next indexing slice');
    assert.equal(state.searchCalls.length, 1);
    state.onSearchRun = async () => {
        assert.deepEqual(source.searchIndexWork, checkpoint, 'Continuation must reuse committed passage progress');
    };
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.searchCalls[1].execution.jobId, request.jobId);
    assert.notEqual(state.searchCalls[1].execution.attemptId, firstAttempt);
    assert.equal(job.state, 'completed');
    assert.equal(state.calls.length, 1);
});

test('a stale search continuation cannot reset or release a newer execution attempt', async () => {
    const { state, database, db, recordings } = setup(1);
    savedTranscript(recordings[0]);
    await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    state.onSearchRun = async () => {
        const job = database.collection('integration_jobs').values[0];
        job.attemptId = 'newer-owned-attempt';
        (database.collection('processing_coordinator').values[0].slots as Row[])[0].attemptId = 'newer-owned-attempt';
        return 'continue';
    };

    await processTranscriptionJobs(1, db);

    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'running');
    assert.equal(job.attemptId, 'newer-owned-attempt');
    assert.equal((database.collection('processing_coordinator').values[0].slots as Row[])[0].attemptId, 'newer-owned-attempt');
    assert.equal(state.calls.length, 0);
});

test('search continuation respects the dispatcher work limit instead of looping until the archive is indexed', async () => {
    const { state, database, db, recordings } = setup(1);
    savedTranscript(recordings[0]);
    await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    state.onSearchRun = async () => 'continue';

    assert.equal(await processTranscriptionJobs(3, db), 3);

    assert.equal(state.searchCalls.length, 3);
    assert.equal(new Set(state.searchCalls.map(call => call.execution.attemptId)).size, 3);
    assert.equal(database.collection('integration_jobs').values[0].state, 'pending');
    assert.equal(state.calls.length, 0);
});

for (const slotReleased of [false, true]) test(`a yielded search resumes after interruption ${slotReleased ? 'after' : 'before'} slot release`, async () => {
    const { database, state, db, recordings: [row] } = setup(1);
    savedTranscript(row);
    const recording = row as Recording, id = recording._id.toHexString();
    const revision = transcriptRevision(recording.fullTranscript!);
    const { jobId } = await enqueueSearchIndex('owner', id, 'profile', db);
    const journal = database.collection('integration_jobs').values[0];
    let savedLease: Recording['processingLease'];
    let savedPool: Row = {};
    let completed = 0;
    state.onSearchRun = async () => {
        savedLease = copy(recording.processingLease);
        savedPool = copy(database.collection('processing_coordinator').values[0]);
        completed += 20;
        return 'continue';
    };
    await processTranscriptionJobs(1, db);
    assert.ok(savedLease);
    assert.equal(journal.attemptId, savedLease.attemptId);
    recording.processingLease = { ...savedLease, until: new Date(0) };
    if (!slotReleased) {
        (savedPool.slots as Row[])[0].until = new Date(0);
        database.collection('processing_coordinator').values[0] = savedPool;
    }
    state.onSearchRun = async () => { assert.equal(completed, 20); completed++; };
    await processTranscriptionJobs(1, db);
    await processTranscriptionJobs(1, db);
    assert.equal(completed, 21);
    assert.equal(journal._id, jobId);
    assert.equal(journal.state, 'completed');
    assert.equal(recording.processingLease, undefined);
    assert.equal(state.calls.length, 0);
    const token = await acquireRecordingMutationLease('owner', id, revision, db);
    await releaseRecordingMutationLease('owner', id, token, db);
});

test('an uncertain search-only attempt requires acknowledgement and never contaminates transcription retry', async () => {
    const { state, database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    const snapshot = copy(recording);
    const request = await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db);
    state.onSearchRun = async () => { throw new Error('Embedding response was lost'); };
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'needs_review');
    assert.equal((job.processingStatus as Row).stage, 'embedding');
    const retained = copy(recording); delete retained.processingLease;
    assert.deepEqual(retained, snapshot);
    assert.equal(recording.processingLease?.kind, 'processing');
    assert.equal((await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db)).state, 'needs_review');
    assert.equal(await processTranscriptionJobs(1, db), 0);
    assert.equal(state.searchCalls.length, 1, 'An uncertain outcome cannot automatically spend another embedding attempt');
    const retry = await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db, true);
    assert.equal(retry.state, 'queued');
    assert.equal(retry.jobId, request.jobId);
    assert.equal((job.attemptHistory as Row[])[0].state, 'needs_review');
    await requestTranscription('owner', recording, { provider: 'gemini' }, true);
    assert.equal(database.collection('integration_jobs').values.length, 2, 'A pending search job must not impersonate an ASR request');
    state.onSearchRun = undefined;
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.calls.length, 1);
    assert.equal(job.state, 'pending');
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(job.state, 'completed');
    assert.equal(state.calls.length, 1);
});

test('a known search-only failure can be explicitly retried without ASR or recording mutations', async () => {
    const { state, database, db, recordings } = setup(1);
    savedTranscript(recordings[0]);
    const snapshot = copy(recordings[0]);
    await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    state.onSearchRun = async () => { throw new ProcessingError('Embedding quota exhausted', {
        stage: 'embedding', state: 'failed', code: 'provider_quota', retryAction: 'resume_enrichment', providerOutcome: 'responded',
    }); };
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'failed');
    assert.equal((await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db)).state, 'queued');
    state.onSearchRun = undefined;
    await processTranscriptionJobs(1, db);
    assert.equal(job.state, 'completed');
    assert.deepEqual(recordings[0], snapshot);
    assert.equal(state.calls.length, 0);
});

test('expired search-only work with no provider checkpoint permits explicit resume without touching ASR', async () => {
    const { state, database, db, recordings } = setup(1);
    savedTranscript(recordings[0]);
    const snapshot = copy(recordings[0]);
    const request = await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'running', attemptId: 'expired-search', leaseUntil: new Date(0) });
    processingSlotFixture(database, job.recordingId as string, request.jobId, 'expired-search');

    await processTranscriptionJobs(0, db);

    assert.equal(job.state, 'failed');
    assert.equal((job.processingStatus as Row).stage, 'embedding');
    assert.equal((job.processingStatus as Row).providerOutcome, 'not_started');
    assert.equal((job.processingStatus as Row).retryAction, 'resume_enrichment');
    assert.deepEqual(recordings[0], snapshot);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    assert.equal(state.calls.length, 0);
    assert.equal(state.searchCalls.length, 0);
});

for (const version of ['matching', 'new_profile', 'new_revision', 'new_generation'] as const) test(`expired search work updates only its ${version} index generation`, async () => {
    const { database, db, recordings } = setup(1);
    const recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    const request = await enqueueSearchIndex('owner', recording._id.toString(), 'profile', db);
    const job = database.collection('integration_jobs').values[0];
    const revision = String(job.searchTranscriptRevision);
    Object.assign(job, { state: 'running', attemptId: 'expired-search', leaseUntil: new Date(0) });
    Object.assign(recording, {
        searchIndex: { state: 'indexing', generation: version === 'new_generation' ? 'new-generation' : 'work', profileId: 'profile', transcriptRevision: revision },
        searchIndexWork: { id: 'work', profile: { id: version === 'new_profile' ? 'new-profile' : 'profile' }, transcriptRevision: revision },
        updatedAt: new Date(0),
    });
    if (version === 'new_revision') recording.fullTranscript![0].text = 'A newer source revision';
    const snapshot = copy(recording);
    processingSlotFixture(database, job.recordingId as string, request.jobId, 'expired-search');

    await processTranscriptionJobs(0, db);

    assert.equal(job.state, ['matching', 'new_generation'].includes(version) ? 'failed' : 'needs_review');
    if (version === 'matching') {
        assert.equal(recording.searchIndex?.state, 'failed');
        assert.ok(recording.updatedAt.getTime() > 0);
        Object.assign(snapshot.searchIndex!, { state: 'failed' });
        snapshot.updatedAt = recording.updatedAt;
    }
    assert.deepEqual(recording, snapshot, 'Search recovery may not change an unrelated generation or transcription result');
});

test('an expired search attempt with an unresolved provider response remains held for operator review', async () => {
    const { state, database, db, recordings } = setup(1);
    savedTranscript(recordings[0]);
    const request = await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db);
    const job = database.collection('integration_jobs').values[0];
    state.searchRecoverySafe = false;
    Object.assign(recordings[0], { searchIndexWork: { id: 'work', profile: { id: 'profile' }, transcriptRevision: job.searchTranscriptRevision,
        checkpoints: { passage: { state: 'unknown' } } } });
    const snapshot = copy(recordings[0]);
    Object.assign(job, { state: 'running', attemptId: 'expired-search', leaseUntil: new Date(0) });
    processingSlotFixture(database, job.recordingId as string, request.jobId, 'expired-search');

    await processTranscriptionJobs(0, db);

    assert.equal(job.state, 'needs_review');
    assert.equal((job.processingStatus as Row).providerOutcome, 'unknown');
    assert.equal((job.processingStatus as Row).retryAction, 'contact_admin');
    assert.equal((await enqueueSearchIndex('owner', recordings[0]._id.toString(), 'profile', db)).state, 'needs_review');
    assert.deepEqual(recordings[0], snapshot);
    assert.equal(state.searchCalls.length, 0);
});

test('search enqueue requires an owned saved transcript', async () => {
    const { db, recordings } = setup(1);
    const id = recordings[0]._id.toString();
    await assert.rejects(enqueueSearchIndex('owner', id, 'profile', db), /saved transcript/i);
    savedTranscript(recordings[0]);
    await assert.rejects(enqueueSearchIndex('other-owner', id, 'profile', db), /saved transcript/i);
});

test('two execution lanes run concurrently, release async waits, and skip capacity-blocked ASR', async () => {
    const { state, database, db, recordings } = setup(4);
    await updateProcessingLimits({ active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }, db);
    recordings[3].duration = 30;
    for (const [index, recording] of recordings.entries()) await enqueueTranscription('owner', recording._id.toString(), index === 3 ? { provider: 'gemini' } : {}, `manual:${recording._id}`, false, db);
    let entered!: () => void, finish!: () => void;
    const running = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    state.complete = false;
    state.onRun = async () => { if (state.calls.length === 2) entered(); await gate; };
    const worker = processTranscriptionJobs(2, db);
    await running;
    try {
        assert.equal((await readProcessingCoordinator(db)).slots.length, 2);
        assert.equal(await processTranscriptionJobs(1, db), 0);
        assert.equal(state.calls.length, 2);
    } finally { finish(); }
    assert.equal(await worker, 2);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    assert.equal((await readProcessingCoordinator(db)).waits.length, 2);
    state.onRun = undefined; state.complete = true;
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.calls[2].recordingId, recordings[3]._id.toString());
    assert.equal(database.collection('integration_jobs').values[2].state, 'pending');
});

test('concurrent admission rotates eligible owners and never executes one recording twice', async () => {
    const { state, database, db, recordings } = setup(3);
    await updateProcessingLimits({ active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }, db);
    recordings[2].authSubject = 'other';
    database.collection('users').values.push({ authSubject: 'other', transcriptionSettings: { autoTranscribe: true } });
    for (const recording of recordings) await enqueueTranscription(recording.authSubject, recording._id.toString(), {}, `manual:${recording._id}`, false, db);
    let entered!: () => void, finish!: () => void;
    const running = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { finish = resolve; });
    state.onRun = async () => { if (state.calls.length === 2) entered(); await gate; };
    const worker = processTranscriptionJobs(2, db);
    await running;
    try { assert.deepEqual(new Set(state.calls.map(call => call.owner)), new Set(['owner', 'other'])); }
    finally { finish(); }
    await worker;
    const duplicate = recordings[0];
    await enqueueTranscription('owner', duplicate._id.toString(), {}, `duplicate:${duplicate._id}`, false, db);
    state.onRun = undefined;
    await processTranscriptionJobs(5, db);
    assert.equal(state.calls.filter(call => call.recordingId === duplicate._id.toString()).length, 1);
});

test('concurrent wakeups materialize a bounded window from an approved batch', async () => {
    const { database, db, recordings } = setup(40);
    database.collection('transcription_batches').values.push({ _id: 'large-batch', owner: 'owner', status: 'running',
        provider: 'gemini', recordingIds: recordings.map(recording => recording._id.toHexString()) });
    await Promise.all([dispatchTranscriptionJobs(0, db), dispatchTranscriptionJobs(0, db)]);
    const jobs = database.collection('integration_jobs');
    assert.equal(jobs.values.length, 16);
    assert.equal(await dispatchTranscriptionJobs(2, db), 2);
    await dispatchTranscriptionJobs(0, db);
    assert.equal(jobs.values.length, 18);
    assert.equal(jobs.values.filter(job => job.state === 'pending').length, 16);
});

test('a larger instance limit expands the batch window before Cloudflare publishes the initial wakes', async t => {
    const previous = process.env.CALLERY_MAX_ACTIVE_JOBS;
    process.env.CALLERY_MAX_ACTIVE_JOBS = '24';
    t.after(() => { if (previous === undefined) delete process.env.CALLERY_MAX_ACTIVE_JOBS; else process.env.CALLERY_MAX_ACTIVE_JOBS = previous; });
    const { database, db, recordings } = setup(40);
    await updateProcessingLimits({ active: 24 }, db);
    database.collection('transcription_batches').values.push({ _id: 'larger-batch', owner: 'owner', status: 'running',
        provider: 'gemini', recordingIds: recordings.map(recording => recording._id.toHexString()) });
    const { materializeBatchJobs } = await import('./jobs');
    await materializeBatchJobs(db, (await readProcessingCoordinator(db)).limits.active);
    assert.equal(database.collection('integration_jobs').values.length, 24);
});

test('a Node dispatcher wake can start more than five jobs when the saved capacity allows it', async t => {
    const previous = process.env.CALLERY_MAX_ACTIVE_JOBS;
    process.env.CALLERY_MAX_ACTIVE_JOBS = '8';
    t.after(() => { if (previous === undefined) delete process.env.CALLERY_MAX_ACTIVE_JOBS; else process.env.CALLERY_MAX_ACTIVE_JOBS = previous; });
    const { db, recordings, state } = setup(8);
    await updateProcessingLimits({ active: 8 }, db);
    for (const recording of recordings) await enqueueTranscription('owner', recording._id.toHexString(), { provider: 'gemini' }, `manual:${recording._id}`, false, db);
    let releaseJobs!: () => void, allStarted!: () => void;
    const gate = new Promise<void>(resolve => { releaseJobs = resolve; });
    const started = new Promise<void>(resolve => { allStarted = resolve; });
    state.onRun = async () => { if (state.calls.length === 8) allStarted(); await gate; };
    const wake = processTranscriptionJobs(undefined, db);
    try {
        await Promise.race([started, wake.then(() => assert.fail('The wake ended with unused capacity'))]);
        assert.equal((await readProcessingCoordinator(db)).slots.length, 8);
    } finally { releaseJobs(); }
    assert.equal(await wake, 8);
});

test('pausing new audio keeps saved enrichment runnable and preserves first processing time', async t => {
    const { state, database, db, recordings } = setup(2);
    const previous = process.env.CALLERY_PAUSE_RECORDING_ADMISSION;
    process.env.CALLERY_PAUSE_RECORDING_ADMISSION = 'true';
    t.after(() => { if (previous === undefined) delete process.env.CALLERY_PAUSE_RECORDING_ADMISSION; else process.env.CALLERY_PAUSE_RECORDING_ADMISSION = previous; });
    const [audio, saved] = recordings;
    savedTranscript(saved);
    Object.assign(saved, { transcriptionEnrichmentPending: true });
    await enqueueTranscription('owner', audio._id.toHexString(), { provider: 'gemini' }, `manual:${audio._id}`, false, db);
    await enqueueTranscription('owner', saved._id.toHexString(), { provider: 'gemini' }, `manual:${saved._id}`, false, db);
    const first = new Date('2026-11-24T04:00:00Z');
    const job = database.collection('integration_jobs').values[1];
    job.startedAt = first;
    assert.equal(await dispatchTranscriptionJobs(1, db), 1);
    assert.deepEqual(state.calls.map(call => call.recordingId), [saved._id.toHexString()]);
    assert.deepEqual(job.firstStartedAt, first);
    assert.equal(database.collection('integration_jobs').values[0].state, 'pending');
});

test('a yielded enrichment slice is requeued with its saved result and frees the active slot', async () => {
    const { state, db, database, recordings: [recording] } = setup(1);
    savedTranscript(recording);
    Object.assign(recording, { transcriptionEnrichmentPending: true, transcriptionResultAttemptId: 'original-audio' });
    const id = recording._id.toHexString();
    const jobId = `manual:${id}`;
    await enqueueTranscription('owner', id, { provider: 'gemini' }, jobId, false, db);
    state.complete = false;
    state.continuation = true;
    state.onRun = async () => { Object.assign(recording, { transcriptionStatus: 'pending' }); };

    assert.equal(await dispatchTranscriptionJobs(1, db), 1);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'pending');
    assert.equal(job.enrichmentContinuation, true);
    assert.equal(recording.transcriptionStatus, 'pending');
    assert.equal((recording as Row).transcriptionResultAttemptId, 'original-audio');
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    const firstStartedAt = job.firstStartedAt;
    state.complete = true;
    state.continuation = false;
    state.onRun = async () => { Object.assign(recording, { transcriptionEnrichmentPending: false }); };
    assert.equal(await dispatchTranscriptionJobs(1, db), 1);
    assert.notEqual(state.calls[0].execution.attemptId, state.calls[1].execution.attemptId);
    assert.deepEqual(job.firstStartedAt, firstStartedAt);
    assert.equal(job.state, 'completed');
});

test('expired recovery safely requeues a persisted enrichment yield without executing new audio', async () => {
    const { state, db, database, recordings: [recording] } = setup(1);
    savedTranscript(recording);
    const id = recording._id.toHexString(), jobId = `manual:${id}`, attemptId = 'yielded-attempt';
    Object.assign(recording, { transcriptionStatus: 'pending', transcriptionEnrichmentPending: true,
        transcriptionJobId: jobId, transcriptionAttemptId: attemptId, transcriptionResultAttemptId: 'original-audio',
        processingStatus: { stage: 'summary', state: 'blocked', code: 'enrichment_continuation', providerOutcome: 'not_started' },
    });
    await enqueueTranscription('owner', id, { provider: 'gemini' }, jobId, false, db);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'running', attemptId });
    processingSlotFixture(database, id, jobId, attemptId);

    await processTranscriptionJobs(0, db);
    assert.equal(state.calls.length, 0);
    assert.equal(job.state, 'pending');
    assert.equal(job.enrichmentContinuation, true);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
});

test('capacity reservations are atomic, stale releases are fenced, and reduced limits drain', async () => {
    const { db } = setup(0);
    await updateProcessingLimits({ active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }, db);
    const requests = Array.from({ length: 12 }, (_, index) => ({ owner: 'owner', recordingId: `recording-${index}`, jobId: `job-${index}`, attemptId: `attempt-${index}`, asyncProvider: 'soniox' }));
    const admitted = (await Promise.all(requests.map(input => reserveProcessingSlot(db, input)))).filter(slot => slot !== undefined);
    assert.equal(admitted.length, 2);
    await releaseProcessingSlot(db, { jobId: admitted[0].jobId, attemptId: 'stale' }, true);
    assert.equal((await readProcessingCoordinator(db)).slots.length, 2);
    await updateProcessingLimits({ active: 1, asyncGlobal: 1, asyncPerProvider: 1, asyncPerOwner: 1 }, db);
    assert.equal(await reserveProcessingSlot(db, requests[4]), undefined);
    for (const slot of admitted) await releaseProcessingSlot(db, slot);
    assert.equal(await reserveProcessingSlot(db, requests[4]), undefined, 'Detached provider work still consumes its admission bounds');
    for (const slot of admitted) await settleProviderWait(db, slot);
    assert.ok(await reserveProcessingSlot(db, requests[4]));
});

test('editor and worker activation share a recording CAS, and corrected refresh has no audio identity', async () => {
    const { database, db, recordings } = setup(1), recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    const id = recording._id.toString(), revision = transcriptRevision(recording.fullTranscript!);
    const token = await acquireRecordingMutationLease('owner', id, revision, db);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: id, jobId: 'edit-race', attemptId: 'worker' });
    assert.ok(slot);
    assert.equal(await acquireRecordingProcessingLease(db, 'owner', id, slot), false);
    await releaseRecordingMutationLease('owner', id, token, db);
    await releaseProcessingSlot(db, slot, true);
    const receipt = { id: 'original-audio', sourceAttemptId: 'old-asr' };
    Object.assign(recording, { transcriptionReceipt: receipt, derivedContentStale: { summary: true, embedding: true } });
    const queued = await enqueueTranscriptRefresh('owner', id, revision, { summary: true, embedding: true }, 'corrected-source', db);
    assert.equal(queued.state, 'queued');
    assert.equal(database.collection('integration_jobs').values[0].kind, 'enrichment');
    assert.deepEqual(recording.transcriptionReceipt, receipt);
    assert.equal(recording.transcriptRefresh?.id, 'corrected-source');
    assert.equal(recording.processingLease, undefined);
    await assert.rejects(acquireRecordingMutationLease('owner', id, revision, db), /processing before editing/);
});

test('pausing a batch holds new ASR while its already accepted result can finish queued enrichment', async () => {
    const { state, database, db, recordings } = setup(2);
    const ids = recordings.map(recording => recording._id.toString()), batchId = 'paused-accepted';
    database.collection('transcription_batches').values.push({ _id: batchId, owner: 'owner', status: 'paused', provider: 'soniox', recordingIds: ids });
    for (const id of ids) await enqueueTranscription('owner', id, { provider: 'soniox' }, batchJobId(batchId, id), false, db, batchId);
    const execution = { jobId: batchJobId(batchId, ids[0]), attemptId: 'accepted-provider-result' };
    Object.assign(database.collection('integration_jobs').values[0], { state: 'submitted', attemptId: execution.attemptId });
    Object.assign(recordings[0], { transcriptionStatus: 'pending', transcriptionJobId: execution.jobId, transcriptionAttemptId: execution.attemptId,
        transcriptionResultAttemptId: execution.attemptId, fullTranscript: [{ speakerId: 'A', text: 'Already accepted source', words: [] }],
        transcriptionEnrichmentPending: true, transcriptionCompletionPending: execution });
    await queueDeferredTranscriptionCompletion('owner', ids[0], execution, db);
    assert.equal(await processTranscriptionJobs(5, db), 1);
    assert.equal(state.calls.length, 1); assert.equal(state.calls[0].recordingId, ids[0]);
    assert.equal(database.collection('integration_jobs').values[1].state, 'pending');
    assert.equal(database.collection('transcription_batches').values[0].status, 'paused');
});

test('corrected-source enrichment remains authorized after the original bulk import batch completed', async () => {
    const { state, db, recordings } = setup(1), recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    recording.bulkImportId = 'finished-bulk-import'; recording.transcriptionBatchId = 'finished-batch';
    const revision = transcriptRevision(recording.fullTranscript!);
    await enqueueTranscriptRefresh('owner', recording._id.toString(), revision, { summary: true }, 'bulk-correction', db);
    state.onRun = async () => {
        assert.equal(await isTranscriptionExecutionAuthorized('owner', recording, state.calls[0].execution), true);
        recording.transcriptRefresh!.transcriptRevision = 'changed';
        assert.equal(await isTranscriptionExecutionAuthorized('owner', recording, state.calls[0].execution), false);
        recording.transcriptRefresh!.transcriptRevision = revision;
    };
    assert.equal(await processTranscriptionJobs(1, db), 1);
    assert.equal(state.calls.length, 1);
});

test('a failed correction refresh on a finished bulk import resumes the saved operation once', async () => {
    const { database, state, db, recordings: [row] } = setup(1);
    savedTranscript(row);
    const recording = row as Recording, id = recording._id.toHexString();
    const source = copy(recording.fullTranscript), revision = transcriptRevision(source!);
    const receipt = { id: 'saved-audio', sourceAttemptId: 'original-asr-attempt' };
    Object.assign(recording, { bulkImportId: 'bulk', transcriptionBatchId: 'finished', transcriptionReceipt: receipt });
    const { jobId } = await enqueueTranscriptRefresh('owner', id, revision, { summary: true }, 'corrected', db);
    const failure = { stage: 'summary', state: 'failed', code: 'provider_quota', retryAction: 'resume_enrichment', providerOutcome: 'responded' } as const;
    const checkpoints = { summary: { state: 'failed', attempts: 1 } };
    state.onRun = async () => {
        Object.assign(recording, { transcriptionStatus: 'failed', processingStatus: failure, aiWorkCheckpoints: checkpoints });
        throw new ProcessingError('Summary refused', failure);
    };
    await processTranscriptionJobs(1, db);
    const job = database.collection('integration_jobs').values[0];
    assert.equal(job.state, 'failed');
    await assert.rejects(requestTranscription('owner', recording, {}), /batch/);
    await assert.rejects(resumeTranscriptRefresh('owner', id, 'different', db), /changed/);
    job.state = 'needs_review';
    await assert.rejects(resumeTranscriptRefresh('owner', id, revision, db), /Review/);
    job.state = 'failed';
    await resumeTranscriptRefresh('owner', id, revision, db);
    await assert.rejects(resumeTranscriptRefresh('owner', id, revision, db));
    state.onRun = async () => {
        assert.equal(await isTranscriptionExecutionAuthorized('owner', recording, state.calls[1].execution), true);
        assert.deepEqual(recording.aiWorkCheckpoints, checkpoints);
        recording.transcriptionEnrichmentPending = false;
    };
    await processTranscriptionJobs(2, db);
    assert.deepEqual(state.calls.map(call => call.execution.jobId), [jobId, jobId]);
    assert.equal(job.state, 'completed');
    assert.deepEqual(recording.transcriptionReceipt, receipt);
    assert.deepEqual(recording.fullTranscript, source);
    const token = await acquireRecordingMutationLease('owner', id, revision, db);
    await releaseRecordingMutationLease('owner', id, token, db);
});

test('expired recovery cannot release a slot whose worker renewed and marked paid work after the recovery snapshot', async () => {
    const { database, db, recordings } = setup(1), recording = recordings[0] as Recording;
    const id = recording._id.toString(), jobId = `manual:${id}`;
    await enqueueTranscription('owner', id, { provider: 'gemini' }, jobId, false, db);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: id, jobId, attemptId: 'renewal-race' });
    assert.ok(slot); await acquireRecordingProcessingLease(db, 'owner', id, slot);
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: slot.attemptId });
    const job = database.collection('integration_jobs').values[0]; Object.assign(job, { state: 'running', attemptId: slot.attemptId, leaseUntil: new Date(0) });
    const rows = database.collection('processing_coordinator'); (rows.values[0].slots as Row[])[0].until = new Date(0);
    const find = rows.findOne.bind(rows); let raced = false;
    rows.findOne = async filter => {
        const observed = await find(filter);
        if (!raced && observed && ((observed.slots as Row[])[0].until as Date).getTime() === 0) {
            raced = true; await renewProcessingSlot(db, { jobId, attemptId: slot.attemptId }, true);
            job.leaseUntil = new Date(Date.now() + 600_000);
        }
        return observed;
    };
    await processTranscriptionJobs(0, db);
    const current = (await readProcessingCoordinator(db)).slots[0];
    assert.equal(raced, true); assert.equal(current.paidStarted, true); assert.equal(current.state, 'running');
    assert.equal(job.state, 'running'); assert.equal(recording.transcriptionStatus, 'processing');
    assert.equal(recording.processingLease?.attemptId, slot.attemptId);
});

test('recovery claims an expired slot atomically before a worker can activate another paid call', async () => {
    const { database, db } = setup(0);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: 'recording', jobId: 'job', attemptId: 'attempt' });
    assert.ok(slot); (database.collection('processing_coordinator').values[0].slots as Row[])[0].until = new Date(0);
    const observed = (await readProcessingCoordinator(db)).slots[0];
    assert.ok(await claimExpiredProcessingSlot(db, observed));
    assert.equal(await renewProcessingSlot(db, slot, true), false);
    assert.equal((await readProcessingCoordinator(db)).slots[0].state, 'quarantined');
});

async function twoCallBatch() {
    const { database, db, recordings } = setup(2);
    const { userFixture } = await import('@/test/billing-fixtures');
    Object.assign(database.collection('users').values[0], userFixture({ transcriptionUsed: 0, transcriptionAllocation: 120 }));
    const id = new ObjectId().toHexString(), ids = recordings.map(recording => recording._id.toHexString());
    const batch: Row = { _id: id, owner: 'owner', name: 'Two calls', status: 'needs_review', recordingIds: ids,
        provider: 'soniox', model: 'stt-async-v6', createdAt: new Date(), updatedAt: new Date(), totalDuration: 120 };
    const batches = database.collection('transcription_batches'), jobs = database.collection('integration_jobs');
    batches.values.push(batch);
    for (const [index, recording] of recordings.entries()) {
        Object.assign(recording, { transcriptionBatchId: id, duration: 60, fileSize: 100, fileName: 'call.wav',
            bulkImportId: 'import', recordedAt: new Date(), transcriptionStatus: 'failed' });
        jobs.values.push({ _id: batchJobId(id, ids[index]), batchId: id, owner: 'owner', recordingId: ids[index],
            state: 'failed', attemptId: 'attempt-' + index, options: {}, createdAt: new Date(), leaseUntil: new Date(0) });
    }
    return { db, database, recordings, id, ids, batch, batches, jobs };
}

for (const pauseRequested of [false, true]) test(`retry repair restores the approved ${pauseRequested ? 'paused' : 'running'} state after the final reset`, async () => {
    const { repairTranscriptionBatchReservations, updateTranscriptionBatch } = await import('@/lib/transcription/batches');
    const { db, batch, batches, id, ids, jobs } = await twoCallBatch();
    batch.pauseRequested = pauseRequested;
    const untouched: Row = { ...batch, _id: new ObjectId().toHexString() };
    batches.values.push(untouched);
    const update = batches.updateOne.bind(batches);
    batches.updateOne = async (filter, patch, options) => {
        if (filter['retryUpdate.token']) throw new Error('Interrupted before status update');
        return update(filter, patch, options);
    };
    await assert.rejects(updateTranscriptionBatch('owner', id, { action: 'retry', recordingIds: ids }, db), /Interrupted/);
    assert.ok(batch.retryUpdate);
    assert.equal(batch.status, 'needs_review');
    assert.ok(jobs.values.every(job => job.state === 'pending'));
    batches.updateOne = update;
    await repairTranscriptionBatchReservations(db);
    await repairTranscriptionBatchReservations(db);
    assert.equal(batch.status, pauseRequested ? 'paused' : 'running');
    assert.equal(batch.retryUpdate, undefined);
    assert.equal(untouched.status, 'needs_review');
    assert.ok(jobs.values.every(job => (job.attemptHistory as Row[]).length === 1));
});

test('resume counts only additional audio, keeping unrelated or mismatched reservations in the allowance', async t => {
    const { updateTranscriptionBatch } = await import('@/lib/transcription/batches');
    const { ledgerKey } = await import('@/lib/billing-runtime/account-ledger');
    const { db, batch, id, ids, jobs, database, recordings } = await twoCallBatch();
    const old = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (old === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = old; });
    batch.status = 'paused';
    jobs.values[0].state = 'submitted';
    jobs.values[1].state = 'pending';
    recordings[0].transcriptionStatus = 'processing';
    recordings[1].transcriptionStatus = 'pending';
    const active = `transcription-v2:owner:${ids[0]}:attempt-0`;
    const held: Row = { [ledgerKey(active)]: { id: active, consumedSeconds: 60 }, other: { id: 'unrelated', consumedSeconds: 15 } };
    database.collection('users').values[0].billingAccount = { version: 2, revision: 1, receipts: {}, includedAudio: held };
    const resume = () => updateTranscriptionBatch('owner', id, { action: 'resume' }, db);
    await assert.rejects(resume(), /limit exceeded/);
    delete held.other;
    jobs.values[0].attemptId = 'different';
    await assert.rejects(resume(), /limit exceeded/);
    jobs.values[0].attemptId = 'attempt-0';
    assert.equal((await resume()).batch?.status, 'running');
});

for (const kind of ['synchronous', 'asynchronous'] as const) test(`an explicitly reviewed ${kind} batch retry clears its exact old recording and provider capacity`, async () => {
    const { state, db, database, recordings } = setup(1), recording = recordings[0] as Recording;
    const id = recording._id.toString(), batchId = 'reviewed-batch', jobId = batchJobId(batchId, id);
    await enqueueTranscription('owner', id, { provider: 'soniox' }, jobId, false, db, batchId);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: id, jobId, attemptId: 'reviewed-attempt', ...(kind === 'asynchronous' ? { asyncProvider: 'soniox' } : {}) });
    assert.ok(slot); await acquireRecordingProcessingLease(db, 'owner', id, slot);
    await quarantineProcessingSlot(db, slot);
    Object.assign(database.collection('integration_jobs').values[0], { state: 'needs_review', attemptId: slot.attemptId });
    Object.assign(recording, { transcriptionStatus: 'failed', transcriptionBatchId: batchId, transcriptionJobId: jobId, transcriptionAttemptId: slot.attemptId });
    database.collection('transcription_batches').values.push({ _id: batchId, owner: 'owner', status: 'running', provider: 'soniox', recordingIds: [id] });
    await resetBatchJobsForRetry('owner', batchId, [id], db);
    const current = await readProcessingCoordinator(db);
    assert.equal(current.slots.length + current.waits.length, 0); assert.equal(recording.processingLease, undefined);
    assert.equal(database.collection('integration_jobs').values[0].attemptId, undefined);
    assert.equal(await processTranscriptionJobs(1, db), 1); assert.equal(state.calls.length, 1);
});

test('cron cannot validate or fail a refresh journal while its recording preparation holds an edit lease', async () => {
    const { state, database, db, recordings } = setup(1), recording = recordings[0] as Recording;
    savedTranscript(recording as unknown as Row);
    recording.transcriptEdit = { version: 1, updatedAt: new Date(), updatedBy: 'owner' };
    const revision = transcriptRevision(recording.fullTranscript!), jobs = database.collection('integration_jobs'), write = jobs.updateOne.bind(jobs);
    let interleaved = false;
    jobs.updateOne = async (filter, update, options) => {
        const result = await write(filter, update, options);
        if (!interleaved && options?.upsert && String(filter._id).startsWith('transcript-refresh:')) {
            interleaved = true;
            assert.equal(await processTranscriptionJobs(1, db), 0);
            assert.equal(jobs.values[0].state, 'pending'); assert.equal(recording.processingLease?.kind, 'edit');
        }
        return result;
    };
    await enqueueTranscriptRefresh('owner', recording._id.toString(), revision, { summary: true }, 'preparation-race', db);
    assert.equal(interleaved, true); assert.equal(jobs.values[0].state, 'pending');
    assert.equal(recording.transcriptionEnrichmentPending, true);
    assert.equal(await processTranscriptionJobs(1, db), 1); assert.equal(state.calls.length, 1);
});


for (const submitted of [false, true]) test(`expired local audio ${submitted ? 'holds a possible provider call for review' : 'releases a provably unsubmitted attempt after a retryable cleanup failure'}`, async () => {
    const { database, db, state, recordings } = setup(1), recording = recordings[0] as Recording;
    const id = recording._id.toString(), jobId = `manual:${id}`;
    await enqueueTranscription('owner', id, { provider: 'gemini' }, jobId, false, db);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: id, jobId, attemptId: 'interrupted-admission' });
    assert.ok(slot);
    await acquireRecordingProcessingLease(db, 'owner', id, slot);
    await renewProcessingSlot(db, slot, true);
    assert.equal(await advanceAudioAdmissionPhase(db, slot, 'reserving'), true);
    if (submitted) assert.equal(await advanceAudioAdmissionPhase(db, slot, 'submitting'), true);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'running', attemptId: slot.attemptId, leaseUntil: new Date(0) });
    (database.collection('processing_coordinator').values[0].slots as Row[])[0].until = new Date(0);
    let cancellations = 0;
    state.cancelLocal = async (subject, recordingId, attemptId) => {
        assert.deepEqual([subject, recordingId, attemptId], ['owner', id, slot.attemptId]);
        assert.equal(await advanceAudioAdmissionPhase(db, slot, 'submitting'), false);
        if (++cancellations === 1) throw new Error('Transient ledger outage');
    };
    if (!submitted) await assert.rejects(processTranscriptionJobs(0, db), /Transient ledger outage/);
    await processTranscriptionJobs(0, db);
    assert.equal(cancellations, submitted ? 0 : 2);
    assert.equal(job.state, submitted ? 'needs_review' : 'failed');
    assert.equal((await readProcessingCoordinator(db)).slots.length, 0);
    assert.equal(Boolean(recording.processingLease?.reviewAt), submitted);
});

test('two uncertain attempts retain their recording guards while unrelated work uses the pool', async () => {
    const { db, database, recordings, state } = setup(3);
    await updateProcessingLimits({ active: 2 }, db);
    for (const recording of recordings) {
        await enqueueTranscription('owner', recording._id.toHexString(), { provider: 'gemini' }, `manual:${recording._id}`, false, db);
    }
    state.onRun = async () => { throw new Error('Provider response was lost'); };
    assert.equal(await dispatchTranscriptionJobs(2, db), 2);
    const pool = await readProcessingCoordinator(db);
    assert.equal(pool.activeCount, 0);
    assert.equal(pool.slots.length, 0);
    const jobs = database.collection('integration_jobs').values;
    for (const [index, job] of jobs.slice(0, 2).entries()) {
        assert.equal(job.state, 'needs_review');
        assert.equal((recordings[index] as Recording).processingLease?.attemptId, job.attemptId);
        assert.ok((recordings[index] as Recording).processingLease?.reviewAt);
    }
    state.onRun = undefined;
    assert.equal(await dispatchTranscriptionJobs(1, db), 1);
    assert.equal(jobs[2].state, 'completed');
    assert.equal(state.calls.length, 3);
});

test('an async review uses provider capacity only during the wait window and keeps its recording guarded', async () => {
    const { db, database, recordings } = setup(2);
    const [recording, next] = recordings as unknown as Recording[];
    const jobId = `manual:${recording._id}`, attemptId = 'unknown-provider-attempt';
    await updateProcessingLimits({ asyncPerProvider: 1 }, db);
    await enqueueTranscription('owner', recording._id.toHexString(), {}, jobId, false, db);
    const slot = await reserveProcessingSlot(db, { owner: 'owner', recordingId: recording._id.toHexString(), jobId, attemptId, asyncProvider: 'soniox' });
    assert.ok(slot);
    assert.ok(await acquireRecordingProcessingLease(db, 'owner', recording._id.toHexString(), slot));
    await releaseProcessingSlot(db, slot);
    const job = database.collection('integration_jobs').values[0];
    Object.assign(job, { state: 'submitted', attemptId });
    Object.assign(recording, { transcriptionStatus: 'processing', transcriptionJobId: jobId, transcriptionAttemptId: attemptId });
    const request = { owner: 'owner', recordingId: next._id.toHexString(), jobId: 'other-job', attemptId: 'other-attempt', asyncProvider: 'soniox' };
    assert.equal(await reserveProcessingSlot(db, request), undefined);
    (database.collection('processing_coordinator').values[0].waits as Row[])[0].until = new Date(0);
    await processTranscriptionJobs(0, db);
    assert.equal(job.state, 'needs_review');
    assert.equal((await readProcessingCoordinator(db)).waits.length, 0);
    assert.ok(recording.processingLease?.reviewAt);
    assert.ok(await reserveProcessingSlot(db, request));
    await assertQueuedWebhookExecution('owner', recording._id.toHexString(), { jobId, attemptId }, db);
});

for (const missing of [false, true]) test('an early batch failure stops the next call, missing=' + missing, async () => {
    const { state, database, db, recordings } = setup(2);
    const ids = recordings.map(recording => recording._id.toHexString()), batchId = 'stopped-batch';
    const batch = { _id: batchId, owner: 'owner', status: 'running', provider: 'soniox', recordingIds: ids, materialized: true };
    database.collection('transcription_batches').values.push(batch);
    for (const id of ids) await enqueueTranscription('owner', id, {}, batchJobId(batchId, id), false, db, batchId);
    database.collection('integration_jobs').values[0].readyAt = new Date(0);
    if (missing) database.collection('recordings').values.shift();
    else state.rejectId = ids[0];
    await processTranscriptionJobs(1, db);
    assert.equal(batch.status, 'needs_review');
    assert.equal(state.calls.length, 0);
    assert.equal(database.collection('integration_jobs').values[1].state, 'pending');
});

test('a late callback after review leaves a previously paused batch paused', async () => {
    const { state, database, db, recordings } = setup(2);
    const ids = recordings.map(r => r._id.toHexString()), batchId = 'paused-late';
    const batch = { _id: batchId, owner: 'owner', status: 'paused', provider: 'soniox', recordingIds: ids };
    database.collection('transcription_batches').values.push(batch);
    for (const id of ids) await enqueueTranscription('owner', id, {}, batchJobId(batchId, id), false, db, batchId);
    const execution = { jobId: batchJobId(batchId, ids[0]), attemptId: 'late' };
    Object.assign(database.collection('integration_jobs').values[0], { state: 'needs_review', attemptId: 'late' });
    await reconcileTranscriptionBatches(db, batchId);
    assert.equal(batch.status, 'needs_review');
    Object.assign(recordings[0], { transcriptionStatus: 'pending', transcriptionJobId: execution.jobId, transcriptionAttemptId: 'late',
        transcriptionResultAttemptId: 'late', fullTranscript: [{ speakerId: 'A', text: 'Fixture', words: [] }],
        transcriptionEnrichmentPending: true, transcriptionCompletionPending: execution });
    await queueDeferredTranscriptionCompletion('owner', ids[0], execution, db);
    await processTranscriptionJobs(5, db);
    assert.equal(batch.status, 'paused');
    assert.deepEqual(state.calls.map(call => call.recordingId), [ids[0]]);
});

test('a long automatic recording reserves capacity only for the opted-in provider', async () => {
    const { state, database, db, recordings: [recording] } = setup(1);
    const id = recording._id.toHexString();
    state.complete = false;
    recording.duration = 1801;
    database.collection('users').values[0].transcriptionSettings = {
        autoTranscribe: true, defaultProvider: 'gemini', defaultModel: 'gemini-3.5-transcribe', longRecordingProvider: 'elevenlabs',
    };
    await enqueueTranscription('owner', id, {}, 'auto:' + id, true, db);
    await processTranscriptionJobs(5, db);
    assert.equal(state.calls.length, 1);
    const waits = database.collection('processing_coordinator').values[0].waits as Row[];
    assert.deepEqual(waits.map(wait => wait.provider), ['elevenlabs']);
});

test('a pending automatic job can be approved explicitly before dispatch', async () => {
    const { state, database, db, recordings: [recording] } = setup(1);
    const id = recording._id.toHexString();
    await enqueueTranscription('owner', id, {}, 'auto:' + id, true, db);
    database.collection('users').values[0].transcriptionSettings = { autoTranscribe: false };
    await requestTranscription('owner', recording as Recording, {});
    await processTranscriptionJobs(5, db);
    assert.equal(state.calls.length, 1);
    assert.equal(database.collection('integration_jobs').values.length, 1);
});

test('replacement validation failure is visible while preserving the original transcript', async () => {
    const { state, db, recordings: [recording] } = setup(1);
    const id = recording._id.toHexString();
    Object.assign(recording, { transcriptionStatus: 'completed', fullTranscript: ['Original'] });
    await requestTranscription('owner', recording as Recording, {}, true);
    state.rejectId = id;
    await processTranscriptionJobs(1, db);
    assert.equal(recording.transcriptionStatus, 'failed');
    assert.deepEqual((recording as Row).fullTranscript, ['Original']);
    assert.equal(state.calls.length, 0);
});

test('retrying an older manual job makes it current in detail regardless of ID case', async () => {
    const { database, db, recordings: [recording] } = setup(1);
    const id = recording._id.toHexString();
    for (const [readyAt, jobId] of [[1, 'manual:' + id], [2, 'refresh:' + id]] as const) {
        database.collection('integration_jobs').values.push({ _id: jobId, owner: 'owner', recordingId: id,
            state: 'failed', createdAt: new Date(readyAt), readyAt: new Date(readyAt), options: {}, automatic: false });
    }
    await requestTranscription('owner', recording as Recording, {});
    assert.equal((await recordingJobStatus('owner', id.toUpperCase()))?.state, 'pending');
    await processTranscriptionJobs(1, db);
    assert.equal((await recordingJobStatus('owner', id))?.state, 'completed');
});

test('restart honors a saved rejection and recovers orphaned terminal locks only for the exact attempt', async () => {
    const { database, db, state, recordings: [row] } = setup(1);
    const id = row._id.toHexString(), jobId = 'manual:' + id, attemptId = 'rejected';
    await enqueueTranscription('owner', id, {}, jobId, false, db);
    const job = database.collection('integration_jobs').values[0];
    const status = { stage: 'transcription', state: 'failed', providerOutcome: 'responded', code: 'provider_quota' };
    Object.assign(row, { transcriptionStatus: 'failed', processingStatus: status, transcriptionJobId: jobId, transcriptionAttemptId: attemptId });
    Object.assign(job, { state: 'running', attemptId });
    processingSlotFixture(database, id, jobId, attemptId);
    await processTranscriptionJobs(0, db);
    assert.equal(job.state, 'failed');
    assert.deepEqual(job.processingStatus, status);
    assert.deepEqual((row as Row).processingStatus, status);
    for (const attempt of ['different', attemptId]) {
        Object.assign(row, { processingLease: { kind: 'processing', until: new Date(0), jobId, attemptId: attempt } });
        await processTranscriptionJobs(0, db);
        assert.equal(Boolean((row as Row).processingLease), attempt !== attemptId);
    }
    assert.equal(state.calls.length, 0);
});
