import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { Collection, ObjectId, type Document, type UpdateResult } from 'mongodb';
import { repairErasedUsageDelivery } from '@/lib/billing-runtime/erased-usage-delivery';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { externalReference } from '@/lib/billing/providers/contract';
import { Collections, getMongoClient, getMongoDb } from '@/lib/mongodb';
import { getBillingAccount, ledgerKey } from '@/lib/billing-runtime/account-ledger';
import { userFixture } from '@/test/billing-fixtures';
import { createTranscriptionReceipt } from '@/lib/billing-runtime/transcription-receipt';
import type { User } from '../types';
import { deleteSelectedRecording } from '@/lib/integrations/recording-deletions';
import { ingestionStorage } from '@/lib/integrations/storage';

test('recording deletion preserves current delivery proof and counts each winning deletion once', { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async t => {
    const savedUri = process.env.MONGODB_URI, savedBilling = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    const uri = new URL(process.env.VOSIFT_TEST_MONGODB_URI!);
    uri.pathname = `/vt_delete_recordings_${randomUUID().replaceAll('-', '')}`;
    process.env.MONGODB_URI = uri.toString();
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    const db = await getMongoDb(), client = await getMongoClient();
    try {
        const now = new Date(), scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
        const { offers: [terms] } = prepareOfferPublication({ offers: [{
            key: 'standard', name: 'Fixture', description: '', features: [], interval: 'month', amountMinor: 1000,
            storageBytes: 10_000, weightedSeconds: 0, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25', postpaid: true,
        }], bindings: [{ key: 'standard', productId: 'offer-fixture' }] }, scope);
        const payment = externalReference(scope, 'payment', 'payment-fixture');
        const customer = externalReference(scope, 'customer', 'customer-fixture');
        const offer = externalReference(scope, 'offer', 'offer-fixture');
        const authorization = externalReference(scope, 'authorization', 'authorization-fixture');
        const start = new Date(+now - 1_000), end = utcMonthBoundary(start, 1);
        const billingAccount = getBillingAccount({});
        billingAccount.postpaidUsage = createPostpaidUsage({ usagePlan: 'standard',
            contractId: 'deletion-contract', customer, offer, authorization, purchaseOperationId: 'deletion-contract',
            baseMinor: terms.price.amountMinor, cycle: { start, end },
        });
        const user = userFixture({ authSubject: 'deletion-owner', planKey: 'standard',
            storageUsed: 3072, totalRecordings: 3, totalDuration: 45, billingSettings: { usage: { transcription: true, storage: true, monthlyLimitMinor: 10000 } }, billingAccount, localBilling: {
                version: 1, source: 'subscription', contractId: 'deletion-contract', state: 'active',
                customer, offer, initialPayment: payment, terms,
                tariffs: terms.tariffs, allowance: terms.allowance, activatedAt: start,
                paidThrough: { start, end, payment },
            },
        });
        const subject = user.authSubject, users = db.collection<User>(Collections.USERS);
        await users.insertOne(user);
        const recordings = db.collection(Collections.RECORDINGS);
        const contactId = new ObjectId(), bulkContactId = new ObjectId();
        const single = new ObjectId(), concurrent = new ObjectId(), bulkOnly = new ObjectId(), foreign = new ObjectId();
        const contacts = db.collection(Collections.CONTACTS);
        await contacts.insertMany([
            { _id: contactId, authSubject: subject, totalRecordings: 2, lastRecordingAt: now },
            { _id: bulkContactId, authSubject: subject, totalRecordings: 1, lastRecordingAt: now },
        ]);
        const soloReceipt = await createTranscriptionReceipt(user, single.toHexString(), 'single', 'soniox', undefined, 15, 1024, db);
        const concurrentReceipt = await createTranscriptionReceipt(user, concurrent.toHexString(), 'concurrent', 'soniox', undefined, 15, 1024, db);
        await recordings.insertMany([
            { _id: single, authSubject: subject, r2Key: 'single.wav', contactId, recordedAt: now, duration: 15, fileSize: 1024,
                fullTranscript: ['synthetic private text'], transcriptionReceipt: { ...soloReceipt, readyAt: now } },
            { _id: concurrent, authSubject: subject, r2Key: 'concurrent.wav', contactId, recordedAt: now, duration: 15, fileSize: 1024,
                transcriptionReceipt: concurrentReceipt },
            { _id: bulkOnly, authSubject: subject, r2Key: 'bulk.wav', contactId: bulkContactId, recordedAt: now, duration: 15, fileSize: 1024 },
            { _id: foreign, authSubject: 'other-owner', r2Key: 'foreign.wav', duration: 15 },
        ]);
        const removed: string[] = [];
        t.mock.method(ingestionStorage, 'remove', async (key: string) => { removed.push(key); });
        const erase = (_id: ObjectId, r2Key: string) => deleteSelectedRecording(db, { _id, authSubject: subject, r2Key },
            { channel: 'browser', actorId: user._id.toString(), actorEmail: user.email });
        assert.equal(await erase(foreign, 'foreign.wav'), 'absent');
        assert.equal(await erase(single, 'single.wav'), 'deleted');
        assert.equal(await erase(single, 'single.wav'), 'absent');

        const remove = Collection.prototype.findOneAndDelete;
        let callback: Promise<UpdateResult<Document>> | undefined;
        t.mock.method(Collection.prototype, 'findOneAndDelete', async function (this: Collection, filter: Document) {
            if (this.collectionName === Collections.RECORDINGS && concurrent.equals(filter._id)) {
                // Complete the original attempt just before the first atomic delete.
                callback ??= this.updateOne({ _id: concurrent, authSubject: subject }, { $set: { 'transcriptionReceipt.readyAt': now } });
                await callback;
            }
            return remove.call(this, filter);
        });
        const outcomes = await Promise.all([
            erase(concurrent, 'concurrent.wav'), erase(bulkOnly, 'bulk.wav'),
            erase(concurrent, 'concurrent.wav'), erase(foreign, 'foreign.wav'),
        ]);
        assert.equal(outcomes.filter(outcome => outcome === 'deleted').length, 2);
        assert.deepEqual(removed.sort(), ['bulk.wav', 'concurrent.wav', 'single.wav']);
        assert.equal((await callback)?.modifiedCount, 1);
        assert.equal(await recordings.countDocuments({ authSubject: subject }), 0);
        assert.equal(await recordings.countDocuments({ authSubject: 'other-owner' }), 1);
        const afterDelete = (await users.findOne({ _id: user._id }))!;
        assert.equal(afterDelete.storageUsed, 0);
        assert.equal(afterDelete.totalRecordings, 0);
        assert.equal(afterDelete.totalDuration, 0);
        assert.equal((await contacts.findOne({ _id: contactId }))?.totalRecordings, 0);
        assert.equal((await contacts.findOne({ _id: bulkContactId }))?.totalRecordings, 0);
        const outbox = await db.collection('billing_local_erased_audio').find({ subject }).toArray();
        assert.equal(outbox.length, 2);
        assert.ok(outbox.every(row => !Object.hasOwn(row, 'fullTranscript') && !Object.hasOwn(row, 'r2Key')));
        const reservedMicros = soloReceipt.retailMicros! + concurrentReceipt.retailMicros!;
        assert.equal(afterDelete.billingAccount?.postpaidUsage?.reservedMicros, reservedMicros);
        assert.equal(afterDelete.billingAccount?.postpaidUsage?.outstandingMicros, 0);

        const results = await Promise.all([repairErasedUsageDelivery(db), repairErasedUsageDelivery(db)]);
        assert.equal(results.reduce((sum, result) => sum + result.settled, 0), 2);
        const afterRepair = (await users.findOne({ _id: user._id }))!;
        assert.equal(afterRepair.billingAccount?.postpaidUsage?.reservedMicros, 0);
        assert.equal(afterRepair.billingAccount?.postpaidUsage?.outstandingMicros, reservedMicros);
        assert.ok(afterRepair.billingAccount?.receipts[ledgerKey(soloReceipt.id)]);
        assert.ok(afterRepair.billingAccount?.receipts[ledgerKey(concurrentReceipt.id)]);
    } finally {
        t.mock.restoreAll();
        await db.dropDatabase();
        await client.close();
        if (savedUri === undefined) delete process.env.MONGODB_URI; else process.env.MONGODB_URI = savedUri;
        if (savedBilling === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = savedBilling;
    }
});
