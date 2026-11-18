import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import type { ProcessingCoordinator } from '@/lib/processing-coordinator';

type Fixture = { allowed: boolean; coordinator: ProcessingCoordinator; audits: unknown[]; releases: number; tables: Set<string> };
const key = Symbol.for('callery.test.processing-admin');
const shared = globalThis as typeof globalThis & { [key]: Fixture };
const prelude = `const s=()=>globalThis[Symbol.for('callery.test.processing-admin')];`;
const hook = registerHooks({ resolve(specifier, context, next) {
    if (!context.parentURL?.endsWith('/actions/processing-queue.ts')) return next(specifier, context);
    const modules: Record<string, string> = {
        '@/lib/admin-auth': `export async function requireCurrentAdmin(){if(!s().allowed)throw new Error('Unauthorized');return {_id:{toString:()=> 'synthetic-admin'}};}`,
        './audit-log': `export async function logAdminAction(...args){s().audits.push(args);}`,
        '@/lib/mongodb': `export async function getMongoDb(){return {collection(name){s().tables.add(name);return {async findOne(){return structuredClone(s().coordinator);},async updateOne(filter,update){if(name==='recordings'){s().releases++;return {matchedCount:1};}if(filter.revision!==undefined&&filter.revision!==s().coordinator.revision)return {matchedCount:0};if(update.$set)Object.assign(s().coordinator,structuredClone(update.$set));return {matchedCount:1};}}}};}`,
    };
    return modules[specifier] ? { url: 'data:text/javascript,' + encodeURIComponent(prelude + modules[specifier]), shortCircuit: true } : next(specifier, context);
} });
const { getProcessingQueueStatus, saveProcessingQueueLimits, reconcileProcessingQueueReview } = await import('./processing-queue');
after(() => hook.deregister());
function setup(): Fixture {
    return shared[key] = { allowed: true, audits: [], releases: 0, tables: new Set(), coordinator: { _id: 'pool', version: 2, revision: 0,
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
    assert.equal(fixture.audits.length, 1);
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
