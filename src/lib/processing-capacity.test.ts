import test from 'node:test';
import assert from 'node:assert/strict';
import type { Db } from 'mongodb';
import { processingCeilings } from './processing-capacity.mjs';
import { DEFAULT_PROCESSING_LIMITS, readProcessingCoordinator, releaseProcessingSlot, reserveProcessingSlot, updateProcessingLimits,
    type ProcessingCoordinator } from './processing-coordinator';

test('self-hosted and managed deployments set different ceilings with validated overrides', () => {
    assert.deepEqual(processingCeilings(false, {}), { active: 4, async: 8 });
    assert.deepEqual(processingCeilings(true, {}), { active: 16, async: 64 });
    assert.deepEqual(processingCeilings(false, { CALLERY_MAX_ACTIVE_JOBS: '20', CALLERY_MAX_PROVIDER_JOBS: '80' }), { active: 20, async: 80 });
    assert.throws(() => processingCeilings(true, { CALLERY_MAX_ACTIVE_JOBS: '65' }), /1 to 64/);
    assert.throws(() => processingCeilings(true, { CALLERY_MAX_PROVIDER_JOBS: '1e2' }), /1 to 128/);
});

test('slots grow beyond four and survive a lower deployment ceiling', async t => {
    const previous = process.env.CALLERY_MAX_ACTIVE_JOBS;
    process.env.CALLERY_MAX_ACTIVE_JOBS = '12';
    t.after(() => { if (previous === undefined) delete process.env.CALLERY_MAX_ACTIVE_JOBS; else process.env.CALLERY_MAX_ACTIVE_JOBS = previous; });
    let pool: ProcessingCoordinator = { _id: 'pool', version: 2, revision: 0, limits: DEFAULT_PROCESSING_LIMITS, slots: [], waits: [] };
    const db = { collection: () => ({
        findOne: async () => structuredClone(pool),
        updateOne: async (filter: { revision: number }, update: { $set: Partial<ProcessingCoordinator> }) => {
            if (filter.revision !== pool.revision) return { matchedCount: 0 };
            pool = { ...pool, ...structuredClone(update.$set) };
            return { matchedCount: 1 };
        },
    }) } as unknown as Db;
    const job = (index: number) => ({ owner: `owner-${index}`, recordingId: `recording-${index}`, jobId: `job-${index}`, attemptId: `attempt-${index}` });

    await updateProcessingLimits({ active: 12 }, db);
    const slots = await Promise.all(Array.from({ length: 12 }, (_, index) => reserveProcessingSlot(db, job(index))));
    assert.equal(new Set(slots.map(slot => slot?.slotId)).size, 12);
    assert.ok(slots.every(slot => slot !== undefined));
    assert.equal(await reserveProcessingSlot(db, job(12)), undefined);

    process.env.CALLERY_MAX_ACTIVE_JOBS = '6';
    const snapshot = await readProcessingCoordinator(db);
    assert.equal(snapshot.configuredLimits.active, 12);
    assert.equal(snapshot.limits.active, 6);
    assert.equal(snapshot.slots.length, 12);
    for (const slot of slots.slice(0, 6)) await releaseProcessingSlot(db, slot!);
    assert.equal(await reserveProcessingSlot(db, job(12)), undefined);
    await releaseProcessingSlot(db, slots[6]!);
    assert.ok(await reserveProcessingSlot(db, job(12)));
    assert.equal(pool.slots.length, 6);
    assert.equal(pool.limits.active, 12);
});
