import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { runWithWorkerBindings } from '@/lib/worker-bindings';
import type { ProcessingCoordinator } from '@/lib/processing-coordinator';

type Fixture = { allowed: boolean; coordinator: ProcessingCoordinator; audits: unknown[]; releases: number; tables: Set<string>; wakes: number;
    jobs: { count: number; oldest: Date | null }; runs: { _id: string; lastSucceededAt?: Date; lastFailedAt?: Date }[];
    deletions: { count: number; oldest: Date | null };
    parked: { _id: { toHexString: () => string }; authSubject: string; processingLease: { jobId: string; attemptId: string };
        transcriptionJobId?: string; transcriptionAttemptId?: string; processingStatus?: import('@/lib/transcription/processing-errors').ProcessingStatus }[] };
const key = Symbol.for('callery.test.processing-admin');
const shared = globalThis as typeof globalThis & { [key]: Fixture };
const prelude = `const s=()=>globalThis[Symbol.for('callery.test.processing-admin')];`;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/actions/processing-queue.ts')) return next(specifier, context);
    const modules: Record<string, string> = {
        '@/lib/admin-auth': `export async function requireCurrentAdmin(){if(!s().allowed)throw new Error('Unauthorized');return {_id:{toString:()=> 'synthetic-admin'}};}`,
        './audit-log': `export async function logAdminAction(...args){s().audits.push(args);}`,
        '@/lib/integrations/dispatch-wake': `export function wakeRecordingJobs(options){if(options?.fillCapacity)s().wakes++;}`,
        '@/lib/transcription/provider-cooldowns': `export async function readProviderCooldowns(){return new Map();}`,
        '@/lib/mongodb': `export const Collections={RECORDINGS:'recordings'}; export async function getMongoDb(){return {collection(name){s().tables.add(name);
            const aggregate = backlogName => pipeline => ({async next(){const backlog=s()[backlogName];return backlog.count
                ? {count:Math.min(backlog.count,pipeline[2].$limit),oldestAt:backlog.oldest} : null;}});
            if(name==='integration_jobs')return {aggregate:aggregate('jobs'),async findOne(){return null;}};
            if(name==='worker_task_runs')return {find(){return {async toArray(){return s().runs;}};}};
            return {
            aggregate:aggregate('deletions'),async findOne(){return structuredClone(s().coordinator);},find(){return {sort(){return this;},limit(){return this;},async toArray(){return s().parked;}};},
            async countDocuments(){return s().parked.length;},async updateOne(filter,update){if(name==='recordings'){
                if(filter['processingLease.reviewAt']){const index=s().parked.findIndex(row=>row.processingLease.jobId===filter['processingLease.jobId']&&row.processingLease.attemptId===filter['processingLease.attemptId']);
                    if(index===-1)return {matchedCount:0};s().parked.splice(index,1);}
                s().releases++;return {matchedCount:1};}if(filter.revision!==undefined&&filter.revision!==s().coordinator.revision)return {matchedCount:0};
                if(update.$set)Object.assign(s().coordinator,structuredClone(update.$set));return {matchedCount:1};}}}};}`,
    };
    return modules[specifier] ? { url: 'data:text/javascript,' + encodeURIComponent(prelude + modules[specifier]), shortCircuit: true } : next(specifier, context);
} });
const { getProcessingQueueStatus, saveProcessingQueueLimits, reconcileProcessingQueueReview } = await import('./processing-queue');
after(() => hook.deregister());
function setup(): Fixture {
    return shared[key] = { allowed: true, audits: [], releases: 0, tables: new Set(), wakes: 0, parked: [], jobs: { count: 0, oldest: null }, deletions: { count: 0, oldest: null }, runs: [], coordinator: { _id: 'pool', version: 2, revision: 0,
        limits: { active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }, waits: [], slots: [
            { slotId: 0, jobId: 'synthetic-review', attemptId: 'old', owner: 'owner', recordingId: '000000000000000000000001', token: 'old', until: new Date(0), state: 'quarantined', paidStarted: true },
            { slotId: 1, jobId: 'synthetic-current', attemptId: 'current', owner: 'owner', recordingId: '000000000000000000000002', token: 'current', until: new Date(Date.now() + 600000), state: 'running' },
        ] } };
}
test('queue status, settings, and outcome reconciliation require an active admin', async () => {
    const fixture = setup(); fixture.allowed = false;
    await assert.rejects(getProcessingQueueStatus(), /Unauthorized/);
    await assert.rejects(saveProcessingQueueLimits({ active: 1, asyncGlobal: 1, asyncPerProvider: 1, asyncPerOwner: 1 }), /Unauthorized/);
    await assert.rejects(reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'old', verifiedNoDelivery: true }), /Unauthorized/);
    assert.equal(fixture.tables.size, 0); assert.equal(fixture.audits.length, 0);
});
test('invalid limits cannot alter accepted work, and reducing limits preserves existing leases', async () => {
    const fixture = setup();
    await assert.rejects(saveProcessingQueueLimits({ active: 5, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }));
    assert.equal(fixture.coordinator.limits.active, 2);
    await saveProcessingQueueLimits({ active: 1, asyncGlobal: 1, asyncPerProvider: 1, asyncPerOwner: 1 });
    assert.equal(fixture.coordinator.limits.active, 1); assert.equal(fixture.coordinator.slots.length, 2);
    assert.equal(fixture.audits.length, 1); assert.equal(fixture.wakes, 1);
});

test('independent managed capacity edits merge and wake queued work', async t => {
    const previous = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous; });
    const fixture = setup();
    await Promise.all([saveProcessingQueueLimits({ active: 12 }), saveProcessingQueueLimits({ asyncGlobal: 16, asyncPerProvider: 12 })]);
    assert.deepEqual(fixture.coordinator.limits, { active: 12, asyncGlobal: 16, asyncPerProvider: 12, asyncPerOwner: 2 });
    assert.deepEqual((await getProcessingQueueStatus()).ceilings, { active: 16, async: 64 });
    assert.equal(fixture.wakes, 2);
    await assert.rejects(saveProcessingQueueLimits({ active: 17 }), /1–16 active jobs/);
    assert.equal(fixture.wakes, 2);
});

test('capacity status shows lowered deployment ceilings and providers at their limit', async () => {
    const fixture = setup();
    fixture.coordinator.limits.active = 10;
    fixture.coordinator.waits = [0, 1].map(index => ({ owner: `owner-${index}`, recordingId: `recording-${index}`,
        jobId: `job-${index}`, attemptId: `attempt-${index}`, provider: 'soniox', state: 'submitted', until: new Date(0) }));
    const status = await getProcessingQueueStatus();
    assert.equal(status.limits.active, 4);
    assert.equal(status.configuredLimits.active, 10);
    assert.deepEqual(status.providerCapacity.map(({ provider, waiting, atCapacity }) => ({ provider, waiting, atCapacity })),
        [{ provider: 'soniox', waiting: 2, atCapacity: true }]);
    await saveProcessingQueueLimits({ asyncGlobal: 6 });
    assert.equal(fixture.coordinator.limits.active, 10);
    assert.equal(fixture.coordinator.limits.asyncGlobal, 6);
});
test('explicit provider review releases only its exact uncertain attempt and touches no billing state', async () => {
    const fixture = setup();
    const status = await getProcessingQueueStatus(); assert.equal(status.review, 1); assert.equal(status.reviews[0].attemptId, 'old');
    await assert.rejects(reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'newer', verifiedNoDelivery: true }), /review changed/);
    assert.equal(fixture.coordinator.slots.length, 2);
    await reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'old', verifiedNoDelivery: true });
    assert.equal(fixture.coordinator.slots.length, 1); assert.equal(fixture.coordinator.slots[0].attemptId, 'current');
    assert.equal(fixture.releases, 1); assert.equal(fixture.audits.length, 1);
    assert.deepEqual(fixture.tables, new Set(['processing_coordinator', 'recordings', 'integration_jobs', 'worker_task_runs']));
});

test('operator status reports bounded backlog and distinguishes overdue, failed and unseen schedules', async () => {
    const fixture = setup();
    const now = Date.now();
    const oldest = new Date(now - 30 * 60_000);
    fixture.jobs = { count: 20_000, oldest };
    fixture.deletions = { count: 2, oldest };
    fixture.runs = [{ _id: 'ingestion', lastSucceededAt: oldest }];
    const beforeRetention = await getProcessingQueueStatus();
    assert.deepEqual(beforeRetention.backlog, { count: 1_000, more: true, oldestAt: oldest.toISOString() });
    assert.deepEqual(beforeRetention.deletions, { count: 2, more: false, oldestAt: oldest.toISOString() });
    assert.deepEqual(beforeRetention.schedules?.map(row => row.state), ['overdue', 'unknown']);

    const lastFailure = new Date(now - 2 * 60_000);
    fixture.runs.push({ _id: 'retention', lastSucceededAt: oldest, lastFailedAt: lastFailure });
    const failure = await getProcessingQueueStatus();
    assert.deepEqual(failure.schedules?.[1], { task: 'retention', state: 'failed', lastSucceededAt: oldest.toISOString(), lastFailedAt: lastFailure.toISOString() });

    fixture.runs[1].lastSucceededAt = new Date(now);
    assert.equal((await getProcessingQueueStatus()).schedules?.[1]?.state, 'healthy');
});

test('parked reviews identify an unusable transcript only for the exact current attempt', async () => {
    const fixture = setup(), previous = fixture.coordinator.slots.shift()!;
    fixture.parked.push({ _id: { toHexString: () => previous.recordingId }, authSubject: previous.owner,
        processingLease: { jobId: previous.jobId, attemptId: previous.attemptId },
        transcriptionJobId: previous.jobId, transcriptionAttemptId: previous.attemptId,
        processingStatus: { stage: 'transcription', state: 'needs_review', providerOutcome: 'responded', retryAction: 'contact_admin', code: 'empty_transcript' } });
    assert.equal((await getProcessingQueueStatus()).reviews[0].transcriptIssue, 'empty_transcript');
    fixture.parked[0].transcriptionAttemptId = 'another-attempt';
    assert.equal((await getProcessingQueueStatus()).reviews[0].transcriptIssue, undefined);
});

test('parked review frees the active pool and clears only its saved recording guard', async () => {
    const fixture = setup();
    const previous = fixture.coordinator.slots.shift()!;
    fixture.parked.push({ _id: { toHexString: () => previous.recordingId }, authSubject: previous.owner,
        processingLease: { jobId: previous.jobId, attemptId: previous.attemptId } });
    const status = await getProcessingQueueStatus();
    assert.equal(status.active, 1); assert.equal(status.review, 1); assert.equal(status.reviews[0].attemptId, previous.attemptId);
    await reconcileProcessingQueueReview({ jobId: previous.jobId, attemptId: previous.attemptId, verifiedNoDelivery: true });
    assert.equal(fixture.parked.length, 0); assert.equal(fixture.coordinator.slots[0].attemptId, 'current');
    assert.equal(fixture.wakes, 1);
});

test('Worker upload failures remain visible independently of dispatch success', async () => {
    const fixture = setup();
    const now = Date.now();
    const uploads = { _id: 'uploads', lastSucceededAt: new Date(now - 3000), lastFailedAt: new Date(now - 2000) };
    fixture.runs = [uploads, { _id: 'ingestion', lastSucceededAt: new Date(now - 1000) }];
    await runWithWorkerBindings({}, async () => {
        const status = async () => (await getProcessingQueueStatus()).schedules?.map(row => [row.task, row.state]);
        assert.deepEqual(await status(), [['ingestion', 'healthy'], ['uploads', 'failed'], ['retention', 'unknown']]);
        uploads.lastSucceededAt = new Date(now);
        assert.deepEqual((await status())?.[1], ['uploads', 'healthy']);
    });
    assert.equal((await getProcessingQueueStatus()).schedules?.some(row => row.task === 'uploads'), false);
});
