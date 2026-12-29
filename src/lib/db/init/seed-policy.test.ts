import assert from 'node:assert/strict';
import test from 'node:test';
import { ObjectId, type Db } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import { managedLaunchOfferDraft, prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { formatUsdAtoms, quoteUsageQuantity } from '@/lib/billing/usage-tariff';
import { testProductIds } from '@/test/billing-fixtures';
import { initializeDatabase } from '../init';
import { inspectInitialization } from './report';
import { seedPlans, seedSystemSettings } from './seed';
import { INITIAL_SYSTEM_SETTINGS_ID } from '../system-settings-singleton';

type SeededPlan = typeof INSTALLATION_PLANS[number] & { createdAt: Date; updatedAt: Date };

function seedFixture() {
    const plans = new Map<string, SeededPlan>();
    const db = {
        listCollections: () => ({ toArray: async () => [] }),
        collection(name: string) {
            const query = { limit: () => query, toArray: async () => name === Collections.PLANS ? [...plans.values()] : [] };
            return {
                listIndexes: () => ({ toArray: async () => [] }),
                find: () => query,
                async updateOne(filter: { key: string }, update: { $setOnInsert: SeededPlan }, options: { upsert: boolean }) {
                    assert.equal(name, Collections.PLANS);
                    assert.deepEqual(Object.keys(update), ['$setOnInsert']);
                    assert.deepEqual(options, { upsert: true });
                    assert.equal(update.$setOnInsert.key, filter.key);
                    if (plans.has(filter.key)) return { upsertedCount: 0 };
                    plans.set(filter.key, structuredClone(update.$setOnInsert));
                    return { upsertedCount: 1 };
                },
            };
        },
    } as unknown as Db;
    return { db, plans };
}

test('db:init reports the selected mode while both dry runs plan the same fresh installation', async t => {
    const previous = { NEXT_PUBLIC_ENABLE_BILLING: process.env.NEXT_PUBLIC_ENABLE_BILLING, DODO_PAYMENTS_MODE: process.env.DODO_PAYMENTS_MODE };
    t.after(() => {
        for (const [key, value] of Object.entries(previous)) {
            if (value === undefined) delete process.env[key];
            else process.env[key] = value;
        }
    });
    const { db, plans } = seedFixture();
    const options = { db, dryRun: true };
    t.mock.method(console, 'info', () => {});
    process.env.DODO_PAYMENTS_MODE = 'off';
    delete process.env.NEXT_PUBLIC_ENABLE_BILLING;
    const selfHost = await initializeDatabase(options);
    assert.equal(selfHost.mode, 'self-hosted');
    assert.equal(selfHost.catalog, 'disabled');
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    assert.deepEqual(await initializeDatabase(options), selfHost);
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    const managed = await initializeDatabase(options);
    assert.equal(managed.mode, 'managed');
    assert.equal(managed.catalog, 'not-configured');
    assert.deepEqual(managed.plans, selfHost.plans);
    assert.deepEqual(managed.indexes, selfHost.indexes);
    assert.equal(managed.settings, 'create');
    assert.equal(selfHost.settings, 'create');
    assert.equal(plans.size, 0);
});

test('plan seeding inserts missing starter templates and preserves an operator-edited plan on rerun', async () => {
    const { db, plans } = seedFixture();
    const planKeys = INSTALLATION_PLANS.map(plan => plan.key);
    assert.deepEqual(await seedPlans(db, Collections), { created: planKeys, preserved: [] });
    for (const expected of INSTALLATION_PLANS) {
        const { createdAt, updatedAt, ...definition } = plans.get(expected.key)!;
        assert.deepEqual(definition, expected);
        assert.ok(createdAt instanceof Date);
        assert.deepEqual(updatedAt, createdAt);
    }

    const standard = plans.get('standard')!;
    plans.set(standard.key, { ...standard, price: 17, tariff: { weightedMinute: 0.07, storageGiB: 0.12 },
        storagePacks: [], limits: { ...standard.limits, storage: 12345 }, updatedAt: new Date(0) });
    plans.get('internal')!.tariff = { weightedMinute: 0.05, storageGiB: 0.10 };
    plans.delete('pro');
    const existing = structuredClone(plans);
    const rerun = await inspectInitialization(db, Collections, false);
    assert.deepEqual(rerun.plans.pricingToInsert.map(row => row.key), ['pro']);
    assert.deepEqual(rerun.plans.differences.find(row => row.key === 'internal')?.fields, ['tariff']);
    assert.deepEqual(rerun.plans.differences.find(row => row.key === 'standard')?.fields.sort(), ['limits', 'price', 'storagePacks', 'tariff']);
    assert.deepEqual(await seedPlans(db, Collections), { created: ['pro'], preserved: planKeys.filter(key => key !== 'pro') });
    assert.deepEqual(plans.get('pro')?.limits, { storage: 50 * 1024 ** 3, transcription: 600 * 60 });
    for (const [key, plan] of existing) assert.deepEqual(plans.get(key), plan);
});

test('dry-run pricing and seeded tariffs match the checkout rates for a full minute and GiB', async () => {
    const { db, plans } = seedFixture();
    const preview = await inspectInitialization(db, Collections, false);
    assert.equal(plans.size, 0);
    assert.deepEqual(preview.plans.pricingToInsert.map(row => row.key), ['standard', 'pro', 'lifetime']);
    await seedPlans(db, Collections);
    assert.deepEqual(plans.get('standard')?.tariff, { weightedMinute: 0.05, storageGiB: 0.10 });
    assert.deepEqual(plans.get('pro')?.tariff, { weightedMinute: 0.04, storageGiB: 0.075 });
    assert.deepEqual(plans.get('lifetime')?.tariff, { weightedMinute: 0.035, storageGiB: 0.05 });
    const packs = [
        { key: 'storage-50', name: '50 GiB', storageBytes: 50 * 1024 ** 3, amountMinor: 300 },
        { key: 'storage-100', name: '100 GiB', storageBytes: 100 * 1024 ** 3, amountMinor: 600 },
        { key: 'storage-250', name: '250 GiB', storageBytes: 250 * 1024 ** 3, amountMinor: 1500 },
        { key: 'storage-500', name: '500 GiB', storageBytes: 500 * 1024 ** 3, amountMinor: 2900 },
        { key: 'storage-1024', name: '1 TiB', storageBytes: 1024 ** 4, amountMinor: 5800 },
    ];
    assert.deepEqual(plans.get('standard')?.storagePacks, packs);
    assert.deepEqual(plans.get('pro')?.storagePacks, packs);
    assert.equal(plans.get('lifetime')?.storagePacks, undefined);
    for (const key of ['free-trial', 'internal', 'custom']) {
        assert.equal(plans.get(key)?.tariff, undefined);
        assert.equal(plans.get(key)?.storagePacks, undefined);
    }
    const draft = managedLaunchOfferDraft(testProductIds);
    assert.deepEqual(draft.storageAddons, packs);
    const publication = prepareOfferPublication(draft, { provider: 'dodo', merchantAccount: 'seed-test', environment: 'test' });
    for (const offer of publication.offers) {
        const plan = plans.get(offer.planKey)!;
        const previewRow = preview.plans.pricingToInsert.find(row => row.key === plan.key)!;
        assert.deepEqual(previewRow.tariff, plan.tariff);
        assert.deepEqual(previewRow.limits, plan.limits);
        assert.deepEqual(previewRow.storagePacks, plan.storagePacks);
        assert.equal(offer.price.amountMinor, plan.price * 100);
        // One weighted minute is four blocks. One GiB is 1,000 milliGiB.
        assert.equal(formatUsdAtoms(quoteUsageQuantity(offer.tariffs.transcription, 4).exactAtoms), String(plan.tariff?.weightedMinute));
        assert.equal(formatUsdAtoms(quoteUsageQuantity(offer.tariffs.storage, 1000).exactAtoms), String(plan.tariff?.storageGiB));
    }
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
