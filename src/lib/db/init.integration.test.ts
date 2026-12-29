import test from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { MongoClient, ObjectId } from 'mongodb';
import { MANAGED_LAUNCH_OFFERS, MANAGED_STORAGE_PACKS } from '../../../shared/managed-launch-pricing';
import type { Plan, SystemSettings } from './types';
import { initializeDatabase } from './init';
import { inspectInitialization } from './init/report';
import { seedPlans } from './init/seed';
import { INITIAL_SYSTEM_SETTINGS_ID } from './system-settings-singleton';
import { INSTALLATION_PLANS } from '@/lib/installation-defaults';
import { Collections } from '@/lib/mongodb';

test('standalone Mongo initialization is additive, read-only when requested, and safe under retries and concurrency', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async t => {
    const previous = process.env.NEXT_PUBLIC_ENABLE_BILLING; process.env.NEXT_PUBLIC_ENABLE_BILLING = 'false';
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 15_000 });
    const db = client.db(`vt_seed_${randomUUID().replaceAll('-', '').slice(0, 18)}`);
    const options = { db, printSearchInstructions: false };
    try {
        await client.connect();
        await t.test('fresh dry-run creates no collection, index, settings or financial evidence', async () => {
            const before = await db.listCollections().toArray();
            const report = await initializeDatabase({ ...options, dryRun: true, managed: true });
            assert.equal(report.plans.create.length, 6); assert.ok(report.indexes.missing.length > 10);
            assert.equal(report.settings, 'create'); assert.equal(report.catalog, 'not-configured'); assert.deepEqual(report.errors, []);
            const isolatedUri = new URL(process.env.VOSIFT_TEST_MONGODB_URI!); isolatedUri.pathname = `/${db.databaseName}`;
            const cli = spawnSync(process.execPath, ['--import', 'tsx', 'src/lib/db/init.ts', '--dry-run'], {
                env: { ...process.env, MONGODB_URI: isolatedUri.toString(), NEXT_PUBLIC_ENABLE_BILLING: 'false' }, encoding: 'utf8', timeout: 60_000,
            });
            assert.equal(cli.status, 0, `${cli.stdout}\n${cli.stderr}`);
            assert.match(cli.stdout, /dry-run \(read-only\)/);
            assert.deepEqual(await db.listCollections().toArray(), before);
        });
        await t.test('fresh init creates exact defaults and no paid or published state', async () => {
            const failedDb = new Proxy(db, { get(target, property) {
                if (property === 'collection') return (name: string) => {
                    const collection = target.collection(name);
                    if (name !== 'search_embedding_cache') return collection;
                    return new Proxy(collection, { get(current, field) {
                        if (field === 'createIndexes') return async () => { throw new Error('Injected index creation failure.'); };
                        const value = Reflect.get(current, field, current);
                        return typeof value === 'function' ? value.bind(current) : value;
                    } });
                };
                const value = Reflect.get(target, property, target);
                return typeof value === 'function' ? value.bind(target) : value;
            } });
            await assert.rejects(initializeDatabase({ ...options, db: failedDb }), /Injected index creation failure/);
            assert.equal(await db.collection(Collections.PLANS).countDocuments(), 0);
            assert.equal(await db.collection(Collections.SYSTEM_SETTINGS).countDocuments(), 0);
            await initializeDatabase({ ...options, managed: true });
            const plans = await db.collection<Plan>(Collections.PLANS).find({}).toArray();
            assert.equal(plans.length, 6);
            for (const expected of INSTALLATION_PLANS) {
                const actual = plans.find(plan => plan.key === expected.key)!;
                assert.equal(actual.price, expected.price); assert.deepEqual(actual.limits, expected.limits);
                const offer = MANAGED_LAUNCH_OFFERS.find(row => row.key === actual.key);
                if (offer) {
                    assert.equal(actual.currency, 'USD');
                    assert.equal(actual.price, offer.price);
                    assert.deepEqual(actual.tariff, offer.tariff, `Missing or incorrect ${actual.key} usage rates.`);
                } else {
                    assert.equal(actual.price, 0);
                    assert.equal(Object.hasOwn(actual, 'tariff'), false, `${actual.key} must not have a paid usage tariff.`);
                }
                if (offer?.interval === 'monthly') assert.deepEqual(actual.storagePacks, MANAGED_STORAGE_PACKS);
                else assert.equal(Object.hasOwn(actual, 'storagePacks'), false, `${actual.key} must not have monthly storage packs.`);
            }
            const settings = (await db.collection<SystemSettings>(Collections.SYSTEM_SETTINGS).findOne({}))!;
            assert.ok(settings._id.equals(INITIAL_SYSTEM_SETTINGS_ID)); assert.equal(settings.transcriptionMultipliers, undefined);
            assert.equal(plans.find(plan => plan._id.equals(settings.defaultPlanId))?.key, 'free-trial');
            const report = await inspectInitialization(db, Collections, true);
            assert.deepEqual(report.plans.differences, []);
            assert.equal(report.catalog, 'not-configured');
            for (const collection of ['billing_offer_publications', 'billing_offer_pointers', 'billing_founder_sales',
                'billing_provider_purchases', 'billing_provider_payment_claims', 'billing_usage_receipts', Collections.USERS]) {
                assert.equal(await db.collection(collection).countDocuments(), 0, collection);
            }
        });
        await t.test('fresh concurrent initialization creates one complete installation without financial evidence', async () => {
            const concurrent = client.db(`vt_seed_concurrent_${randomUUID().replaceAll('-', '').slice(0, 18)}`);
            try {
                assert.deepEqual(await concurrent.listCollections().toArray(), []);
                await Promise.all(Array.from({ length: 3 }, () => initializeDatabase({ db: concurrent, managed: true, printSearchInstructions: false })));
                const plans = await concurrent.collection<Plan>(Collections.PLANS).find({}).toArray();
                assert.equal(plans.length, 6);
                assert.deepEqual(plans.map(plan => plan.key).sort(), INSTALLATION_PLANS.map(plan => plan.key).sort());
                for (const expected of INSTALLATION_PLANS) {
                    const actual = plans.find(plan => plan.key === expected.key)!;
                    const { _id, createdAt, updatedAt, ...definition } = actual;
                    assert.ok(_id instanceof ObjectId);
                    assert.ok(createdAt instanceof Date); assert.ok(updatedAt instanceof Date);
                    assert.deepEqual(definition, expected, `Concurrent initialization must preserve the complete ${expected.key} template.`);
                }
                const settings = await concurrent.collection<SystemSettings>(Collections.SYSTEM_SETTINGS).find({}).toArray();
                assert.equal(settings.length, 1);
                assert.ok(settings[0]._id.equals(INITIAL_SYSTEM_SETTINGS_ID));
                assert.equal(settings[0].transcriptionMultipliers, undefined);
                assert.equal(plans.find(plan => plan._id.equals(settings[0].defaultPlanId))?.key, 'free-trial');
                const collections = await concurrent.listCollections({}, { nameOnly: true }).toArray();
                for (const { name } of collections.filter(collection => collection.name !== Collections.PLANS && collection.name !== Collections.SYSTEM_SETTINGS)) {
                    assert.equal(await concurrent.collection(name).countDocuments(), 0, `Concurrent initialization must not manufacture ${name} records.`);
                }
            } finally { await concurrent.dropDatabase(); }
        });
        await t.test('reruns report and preserve edited tariffs, operator settings, paid history, snapshots and users', async () => {
            const edited = { weightedMinute: 0.0625, storageGiB: 0.125 };
            await db.collection<Plan>(Collections.PLANS).updateOne({ key: 'standard' }, {
                $set: { price: 17, 'limits.storage': 12345, tariff: edited, 'storagePacks.0.amountMinor': 725 },
            });
            await db.collection(Collections.SYSTEM_SETTINGS).updateOne({}, { $set: { maintenanceMode: true, transcriptionMultipliers: { gemini: 0.25 } } });
            const rows = { billing_offer_publications: { _id: 'published', immutable: true },
                billing_provider_purchases: { _id: 'paid', status: 'paid' },
                users: { _id: new ObjectId(), authSubject: 'existing', billingAccount: { version: 2, revision: 4, receipts: {} },
                    billingSettings: { usage: { transcription: true, storage: false, monthlyLimitMinor: 500 } } } };
            for (const [name, row] of Object.entries(rows)) await db.collection(name).insertOne(row as never);
            const watched = [...Object.keys(rows), Collections.PLANS, Collections.SYSTEM_SETTINGS];
            const snapshot = await Promise.all(watched.map(name => db.collection(name).find({}).sort({ _id: 1 }).toArray()));
            const dry = await initializeDatabase({ ...options, dryRun: true });
            assert.deepEqual(dry.plans.differences.find(plan => plan.key === 'standard')?.fields.sort(), ['limits', 'price', 'storagePacks', 'tariff']);
            await initializeDatabase(options);
            assert.deepEqual(await Promise.all(watched.map(name => db.collection(name).find({}).sort({ _id: 1 }).toArray())), snapshot);
            assert.deepEqual((await db.collection<Plan>(Collections.PLANS).findOne({ key: 'standard' }))?.tariff, edited);
            assert.equal(await db.collection('billing_offer_pointers').countDocuments(), 0);
        });
        await t.test('duplicate settings and invalid defaults are reported without writes', async () => {
            const rows = db.collection<SystemSettings>(Collections.SYSTEM_SETTINGS), settings = (await rows.findOne({}))!;
            const duplicate = { ...settings, _id: new ObjectId() }; await rows.insertOne(duplicate);
            const before = await rows.find({}).toArray();
            await assert.rejects(initializeDatabase(options), /Unexpected system settings/);
            assert.deepEqual(await rows.find({}).toArray(), before);
            await rows.deleteOne({ _id: duplicate._id });
            await rows.updateOne({ _id: settings._id }, { $set: { defaultPlanId: new ObjectId() } });
            await assert.rejects(initializeDatabase({ ...options, dryRun: true }), /Default plan document is missing/);
            await rows.updateOne({ _id: settings._id }, { $set: { defaultPlanId: settings.defaultPlanId } });
            const managed = await inspectInitialization(db, Collections, true);
            assert.deepEqual(managed.errors, []);
        });
        await t.test('interrupted seeding resumes and simultaneous runs keep one singleton', async () => {
            await db.collection(Collections.SYSTEM_SETTINGS).deleteMany({});
            await db.collection(Collections.PLANS).deleteMany({ key: { $nin: ['free-trial', 'standard'] } });
            await seedPlans(db, Collections);
            assert.equal(await db.collection(Collections.PLANS).countDocuments(), 6);
            await Promise.all(Array.from({ length: 3 }, () => initializeDatabase(options)));
            assert.equal(await db.collection(Collections.SYSTEM_SETTINGS).countDocuments(), 1);
            assert.equal(await db.collection(Collections.PLANS).countDocuments(), 6);
        });
    } finally {
        await db.dropDatabase(); await client.close();
        if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = previous;
    }
});
