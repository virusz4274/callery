import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { Collections, getCachedMongoDb } from '@/lib/mongodb';
import { createCoreIndexes, inspectInitializationIndexes } from './indexes';
import { ensureBillingIndexes } from '@/lib/billing-runtime/account-indexes';
import { ensureIntegrationIndexes } from '@/lib/integrations/database';

const uri = process.env.VOSIFT_TEST_MONGODB_URI;

test('standalone Mongo creates exact billing constraints and preserves conflicts', { skip: !uri }, async t => {
    const client = await new MongoClient(uri!, { serverSelectionTimeoutMS: 15_000 }).connect();
    const db = getCachedMongoDb(client, `vt_indexes_${randomUUID().replaceAll('-', '').slice(0, 18)}`);
    try {
        const beforeCollections = await db.listCollections({}, { nameOnly: true }).toArray();
        const dryRun = await inspectInitializationIndexes(db, Collections);
        assert.ok(dryRun.missing.length > 0);
        assert.deepEqual(await db.listCollections({}, { nameOnly: true }).toArray(), beforeCollections);

        await t.test('explicit reruns repair missing constraints despite a completed runtime cache', async () => {
            await ensureBillingIndexes(db);
            await ensureIntegrationIndexes(db);
            await db.collection('billing_deleted_accounts').dropIndex('authSubject_1');
            await db.collection('integration_tokens').dropIndex('token_hash_unique');
            const missing = (await inspectInitializationIndexes(db, Collections)).missing;
            assert.ok(missing.some(index => index.collection === 'billing_deleted_accounts' && index.name === 'authSubject_1'));
            assert.ok(missing.some(index => index.collection === 'integration_tokens' && index.name === 'token_hash_unique'));
            await createCoreIndexes(db, Collections);
            assert.deepEqual(await inspectInitializationIndexes(db, Collections), { missing: [], conflicts: [] });
        });

        await t.test('a users TTL is an explicit financial conflict and is never removed', async () => {
            const users = db.collection(Collections.USERS);
            await users.createIndex({ expiresAt: 1 }, { name: 'unsafe_users_ttl', expireAfterSeconds: 0 });
            const snapshot = await users.listIndexes().toArray();
            const inspection = await inspectInitializationIndexes(db, Collections);
            assert.ok(inspection.conflicts.some(index => index.collection === Collections.USERS && index.name === 'unsafe_users_ttl'));
            await assert.rejects(createCoreIndexes(db, Collections), /Financial records require explicit settlement/);
            assert.deepEqual(await users.listIndexes().toArray(), snapshot);
            // This disposable fixture is removed only so the next independent case can run.
            await users.dropIndex('unsafe_users_ttl');
        });

        await t.test('financial collections without required secondary indexes still reject TTL expiry', async () => {
            const budget = db.collection('billing_operator_budget');
            await budget.createIndex({ expiresAt: 1 }, { name: 'unsafe_budget_ttl', expireAfterSeconds: 0 });
            const snapshot = await budget.listIndexes().toArray();
            const inspection = await inspectInitializationIndexes(db, Collections);
            assert.ok(inspection.conflicts.some(index => index.collection === 'billing_operator_budget' && index.name === 'unsafe_budget_ttl'));
            assert.equal(inspection.missing.some(index => index.collection === 'billing_operator_budget'), false);
            await assert.rejects(createCoreIndexes(db, Collections), /billing_operator_budget.unsafe_budget_ttl/);
            assert.deepEqual(await budget.listIndexes().toArray(), snapshot);
            await budget.dropIndex('unsafe_budget_ttl');
            await createCoreIndexes(db, Collections);
            assert.deepEqual((await budget.listIndexes().toArray()).map(index => index.name), ['_id_']);
        });

    } finally { await db.dropDatabase(); await client.close(); }
});
