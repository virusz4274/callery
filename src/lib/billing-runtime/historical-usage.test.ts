import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { Collections } from '@/lib/mongodb';
import { reconcileHistoricalUsage } from './historical-usage';

test('the usage worker retains an erased Stripe ledger outbox without a payment connection', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!);
    const db = client.db(`vt_history_${randomUUID().replaceAll('-', '')}`);
    try {
        await db.collection(Collections.USERS).insertOne({ billingAccount: { version: 2, outbox: {} } });
        assert.deepEqual(await reconcileHistoricalUsage(db), { outbox: 0, outboxFailed: 0, providerCosts: 0, sonioxCosts: { verified: 0, pending: 0 } });

        const erased = db.collection(Collections.BILLING_DELETED_ACCOUNTS);
        const inserted = await erased.insertOne({ authSubject: 'fixture-deleted-owner', billingAccount: { version: 2, revision: 12, outbox: {
            queued: { id: 'fixture-committed-audio', subject: 'fixture-deleted-owner', customerId: 'cus_fixture', subscriptionId: 'sub_fixture',
                type: 'transcription', value: 7, timestamp: 1_700_000_000, revision: 12, tariffVersion: 'legacy',
                periodStart: new Date('2023-11-01'), periodEnd: new Date('2023-12-01') },
        } } });
        await db.collection(Collections.USERS).insertOne({ authSubject: 'fixture-bad-owner', billingAccount: { version: 2, outbox: {
            invalid: { id: 'fixture-invalid', subject: 'fixture-bad-owner', type: 'transcription', value: -1 },
        } } });
        const first = await reconcileHistoricalUsage(db);
        assert.equal(first.outbox, 1);
        assert.equal(first.outboxFailed, 1);
        assert.deepEqual((await erased.findOne({ _id: inserted.insertedId }))?.billingAccount, { version: 2, revision: 13, outbox: {} });
        assert.equal((await reconcileHistoricalUsage(db)).outbox, 0);
        assert.equal(await db.collection(Collections.USERS).countDocuments({ 'billingAccount.outbox.invalid.id': 'fixture-invalid' }), 1);
        const events = await db.collection(Collections.USAGE_EVENTS).find({ authSubject: 'fixture-deleted-owner' }).toArray();
        assert.equal(events.length, 1);
        assert.equal(events[0].value, 7);
        assert.equal(events[0].customerId, 'cus_fixture');
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
