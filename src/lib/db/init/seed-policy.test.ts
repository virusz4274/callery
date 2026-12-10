import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import { seedPlans, seedSystemSettings } from './seed';
import { INITIAL_SYSTEM_SETTINGS_ID } from '../system-settings-singleton';

test('plan seeding inserts missing starter templates and preserves an operator-edited plan on rerun', async () => {
    type SeededPlan = typeof INSTALLATION_PLANS[number] & { createdAt: Date; updatedAt: Date };
    const plans = new Map<string, SeededPlan>();
    const db = { collection(name: string) {
        assert.equal(name, Collections.PLANS);
        return { updateOne: async (filter: { key: string }, update: { $setOnInsert: SeededPlan }, options: { upsert: boolean }) => {
            assert.deepEqual(Object.keys(update), ['$setOnInsert']);
            assert.deepEqual(options, { upsert: true });
            assert.equal(update.$setOnInsert.key, filter.key);
            if (plans.has(filter.key)) return { upsertedCount: 0 };
            plans.set(filter.key, structuredClone(update.$setOnInsert));
            return { upsertedCount: 1 };
        } };
    } } as unknown as Db;

    const planKeys = INSTALLATION_PLANS.map(plan => plan.key);
    assert.deepEqual(await seedPlans(db, Collections), { created: planKeys, preserved: [] });
    for (const expected of INSTALLATION_PLANS) {
        const { createdAt, updatedAt, ...definition } = plans.get(expected.key)!;
        assert.deepEqual(definition, expected);
        assert.ok(createdAt instanceof Date);
        assert.deepEqual(updatedAt, createdAt);
    }

    const standard = plans.get('standard')!;
    plans.set(standard.key, { ...standard, price: 17, limits: { ...standard.limits, storage: 12345 }, updatedAt: new Date(0) });
    plans.delete('pro');
    const existing = structuredClone(plans);
    assert.deepEqual(await seedPlans(db, Collections), { created: ['pro'], preserved: planKeys.filter(key => key !== 'pro') });
    assert.deepEqual(plans.get('pro')?.limits, { storage: 30 * 1024 ** 3, transcription: 600 * 60 });
    for (const [key, plan] of existing) assert.deepEqual(plans.get(key), plan);
});

test('settings seeding honors explicit managed mode independently of process defaults', async () => {
    const previous = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    const plan = { ...INSTALLATION_PLANS.find(plan => plan.key === 'custom')!, _id: new ObjectId(), createdAt: new Date(), updatedAt: new Date() };
    const settings = { _id: INITIAL_SYSTEM_SETTINGS_ID, defaultPlanId: plan._id, allowSignups: true, maintenanceMode: false, updatedAt: new Date() };
    let writes = 0;
    const db = { collection(name: string) {
        return {
            find: () => ({ limit: () => ({ toArray: async () => name === Collections.SYSTEM_SETTINGS ? [settings] : [] }) }),
            findOne: async () => name === Collections.PLANS ? plan : settings,
            updateOne: async () => { writes++; throw new Error('Existing settings must be preserved.'); },
        };
    } } as unknown as Db;
    try {
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
        await assert.rejects(seedSystemSettings(db, Collections, true), /Free Trial/);
        assert.equal(await seedSystemSettings(db, Collections), 'preserved');
        process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
        assert.equal(await seedSystemSettings(db, Collections, false), 'preserved');
        await assert.rejects(seedSystemSettings(db, Collections), /Free Trial/);
        assert.equal(writes, 0);
    } finally {
        if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
        else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous;
    }
});
