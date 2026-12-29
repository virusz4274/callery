import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient, ObjectId } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { ledgerKey } from './account-ledger';
import { eraseRecordingsWithBillingProof, repairErasedUsageDelivery } from './erased-usage-delivery';
import { createTranscriptionReceipt } from './transcription-receipt';
import { contractFixture, MemoryBillingDatabase, postpaidLedgerFixture, userFixture } from '@/test/billing-fixtures';
import { processLocalAccountCloseouts, retainFinancialSettlement } from './local-account-closeout';

const interval = 5 * 60_000;

test('financial closeout waits for erasure, an exact checkout result, and all accepted usage', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const contract = contractFixture();
    const ledger = postpaidLedgerFixture(contract);
    const user = userFixture({ localBilling: contract, billingAccount: ledger });
    memory.collection('users').values.push({ ...user });
    await retainFinancialSettlement(user, db);
    const row = memory.collection('billing_settlements').values[0];
    const start = new Date(Date.now() + 1000);
    const run = (elapsed: number) => processLocalAccountCloseouts(db, new Date(+start + elapsed * interval));
    assert.deepEqual(await run(0), { pending: 0, review: 0, settled: 0, failed: 0 });
    assert.equal(row.state, 'pending');

    memory.collection('users').values = [];
    const checkout = { subject: user.authSubject, activeSlot: 'checkout-slot', status: 'needs_review' };
    memory.collection('billing_provider_purchases').values.push(checkout);
    assert.equal((await run(1)).pending, 1);
    assert.equal(row.lastError, 'checkout_unresolved');

    checkout.status = 'paid';
    assert.equal((await run(2)).pending, 1);
    assert.equal(row.lastError, 'postpaid_settlement_unresolved');
    await memory.collection('billing_deleted_accounts').updateOne({ authSubject: user.authSubject }, { $set: {
        'billingAccount.postpaidUsage.closedAt': start,
        'billingAccount.localUsage.uploads': { accepted: { bytes: 10, acceptedPeriodId: 'window' } },
    } });
    assert.equal((await run(3)).pending, 1);
    assert.equal(row.lastError, 'accepted_work_unresolved');

    await memory.collection('billing_deleted_accounts').updateOne({ authSubject: user.authSubject }, { $set: {
        'billingAccount.localUsage.uploads': {}, 'billingAccount.revision': 2,
    } });
    assert.equal((await run(4)).settled, 1);
    assert.equal(row.state, 'settled');
    assert.deepEqual(row.localCloseout, { ledgerRevision: 2 });
    assert.equal(row.lastError, undefined);
});

test('a delivered transcription settles once from the financial outbox after erasure', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
    const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!).connect();
    const db = client.db(`erased_audio_${randomUUID().replaceAll('-', '')}`);
    try {
        const now = new Date(), localBilling = contractFixture({ activatedAt: new Date(+now - 86_400_000),
            allowance: { storageBytes: 0, transcriptionSeconds: 0 } });
        const user = userFixture({ localBilling, billingAccount: postpaidLedgerFixture(localBilling, now),
            billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } }, storageUsed: 0 });
        const users = db.collection<User>(Collections.USERS);
        await users.insertOne(user);
        const receipt = await createTranscriptionReceipt(user, 'recording', 'attempt', 'soniox', undefined, 15, 1024, db);
        assert.ok(receipt.localUsage && receipt.retailMicros > 0);
        await db.collection(Collections.RECORDINGS).insertOne({ _id: new ObjectId(), authSubject: user.authSubject,
            transcriptionReceipt: { ...receipt, readyAt: new Date() }, transcript: 'synthetic text that must be erased' });
        assert.deepEqual(await eraseRecordingsWithBillingProof(db, user.authSubject), { deletedCount: 1, complete: true });
        assert.deepEqual(await eraseRecordingsWithBillingProof(db, user.authSubject), { deletedCount: 0, complete: true });
        const held = (await users.findOne({ _id: user._id }))!;
        assert.equal(held.billingAccount?.postpaidUsage?.reservedMicros, receipt.retailMicros);
        await retainFinancialSettlement(held, db);
        await users.deleteOne({ _id: user._id });
        const retained = await db.collection('billing_local_erased_audio').find({ subject: user.authSubject }).toArray();
        assert.equal(retained.length, 1);
        assert.doesNotMatch(JSON.stringify(retained), /synthetic text/);
        const work = await Promise.all([repairErasedUsageDelivery(db), repairErasedUsageDelivery(db)]);
        assert.equal(work.reduce((total, run) => total + run.settled, 0), 1);
        const saved = await db.collection<User>(Collections.BILLING_DELETED_ACCOUNTS).findOne({ _id: user._id });
        assert.equal(saved?.billingAccount?.postpaidUsage?.reservedMicros, 0);
        assert.equal(saved?.billingAccount?.postpaidUsage?.outstandingMicros, receipt.retailMicros);
        assert.equal(saved?.billingAccount?.receipts[ledgerKey(receipt.id)].chargedMicros, receipt.retailMicros);
        assert.equal(await users.findOne({ _id: user._id }), null);
    } finally { await db.dropDatabase(); await client.close(); }
});
