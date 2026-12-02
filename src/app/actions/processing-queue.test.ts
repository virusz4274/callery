import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { ProcessingCoordinator } from '@/lib/processing-coordinator';

type Fixture = { allowed: boolean; coordinator: ProcessingCoordinator; audits: unknown[]; releases: number; tables: Set<string>; wakes: number;
    parked: { _id: { toHexString: () => string }; authSubject: string; processingLease: { jobId: string; attemptId: string } }[] };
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
        '@/lib/mongodb': `export const Collections={RECORDINGS:'recordings'}; export async function getMongoDb(){return {collection(name){s().tables.add(name);return {
            async findOne(){return structuredClone(s().coordinator);},find(){return {sort(){return this;},limit(){return this;},async toArray(){return s().parked;}};},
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
    return shared[key] = { allowed: true, audits: [], releases: 0, tables: new Set(), wakes: 0, parked: [], coordinator: { _id: 'pool', version: 2, revision: 0,
        limits: { active: 2, asyncGlobal: 4, asyncPerProvider: 2, asyncPerOwner: 2 }, waits: [], slots: [
            { slotId: 0, jobId: 'synthetic-review', attemptId: 'old', owner: 'owner', recordingId: '000000000000000000000001', token: 'old', until: new Date(0), state: 'quarantined', paidStarted: true },
            { slotId: 1, jobId: 'synthetic-current', attemptId: 'current', owner: 'owner', recordingId: '000000000000000000000002', token: 'current', until: new Date(Date.now() + 600000), state: 'running' },
        ] } };
}
test('queue status, settings, and outcome reconciliation require an active admin', async () => {
    const fixture = setup(); fixture.allowed = false;
    await assert.rejects(getProcessingQueueStatus(), /Unauthorized/);
    await assert.rejects(saveProcessingQueueLimits({ active: 1, asyncGlobal: 1, asyncPerProvider: 1, asyncPerOwner: 1 }), /Unauthorized/);
    await assert.rejects(reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'old', providerStopped: true }), /Unauthorized/);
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
    await assert.rejects(reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'newer', providerStopped: true }), /review changed/);
    assert.equal(fixture.coordinator.slots.length, 2);
    await reconcileProcessingQueueReview({ jobId: 'synthetic-review', attemptId: 'old', providerStopped: true });
    assert.equal(fixture.coordinator.slots.length, 1); assert.equal(fixture.coordinator.slots[0].attemptId, 'current');
    assert.equal(fixture.releases, 1); assert.equal(fixture.audits.length, 1);
    assert.deepEqual(fixture.tables, new Set(['processing_coordinator', 'recordings']));
});

test('parked review frees the active pool and clears only its saved recording guard', async () => {
    const fixture = setup();
    const previous = fixture.coordinator.slots.shift()!;
    fixture.parked.push({ _id: { toHexString: () => previous.recordingId }, authSubject: previous.owner,
        processingLease: { jobId: previous.jobId, attemptId: previous.attemptId } });
    const status = await getProcessingQueueStatus();
    assert.equal(status.active, 1); assert.equal(status.review, 1); assert.equal(status.reviews[0].attemptId, previous.attemptId);
    await reconcileProcessingQueueReview({ jobId: previous.jobId, attemptId: previous.attemptId, providerStopped: true });
    assert.equal(fixture.parked.length, 0); assert.equal(fixture.coordinator.slots[0].attemptId, 'current');
    assert.equal(fixture.wakes, 1);
});
