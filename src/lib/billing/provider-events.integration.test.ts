import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { enqueueProviderReversalCandidate, processProviderEvents, reportStuckProviderEvents, requeueReviewedProviderEvent } from './provider-events';
import { externalReference, type PaymentProviderAdapter } from './providers/contract';

const mongo = process.env.VOSIFT_TEST_MONGODB_URI;

test('a historical reviewed event keeps its discovery partition and receives a fresh bounded retry cycle', { skip: !mongo }, async t => {
    const client = await MongoClient.connect(mongo!, { serverSelectionTimeoutMS: 5_000 });
    const db = client.db(`callery_inbox_${randomUUID().replaceAll('-', '')}`);
    t.after(async () => { await db.dropDatabase(); await client.close(); });
    const scope = { provider: 'independent-fixture', merchantAccount: 'scope/merchant#one', environment: 'test' } as const;
    const partition = 'brands/business#one';
    const reviewScope = { ...scope, discoveryPartition: partition };
    let now = new Date('2026-11-01T10:00:00.000Z');
    const clock = () => now;
    const unused = async () => assert.fail('This fixture only reads or reconciles the selected saved event.');
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unused, retrieveCheckout: unused, retrievePayment: unused, verifyWebhook: unused,
        reversalHistory: { partition, list: unused, retrieve: unused },
    };
    const refund = externalReference(scope, 'refund', 'remote-refund-fixture');
    const payment = externalReference(scope, 'payment', 'remote-payment-fixture');
    await enqueueProviderReversalCandidate({ reference: refund, payment, createdAt: now.toISOString() }, { db, adapter, now: clock });
    const [queued] = await reportStuckProviderEvents(db, reviewScope, { now, minimumAgeMinutes: 0 });
    const rows = db.collection<{ _id: string; attempts: number; status: string }>('billing_provider_event_inbox');
    // Deployments may already have dead letters written before failure metadata was kept.
    await rows.updateOne({ _id: queued.rowId }, { $set: { status: 'needs_review', attempts: 6 } });
    const [old] = await reportStuckProviderEvents(db, reviewScope, { now, rowId: queued.rowId });
    assert.equal(old.lastFailure, undefined);
    const input = { rowId: old.rowId, expectedReview: old.reviewToken!, operator: 'billing-operator', caseId: 'reversal-review-1' };
    assert.deepEqual(await reportStuckProviderEvents(db, scope, { now }), []);
    assert.equal(await requeueReviewedProviderEvent(db, scope, input, now), false);
    assert.equal(await requeueReviewedProviderEvent(db, { ...reviewScope, discoveryPartition: 'brands/other' }, input, now), false);
    assert.equal(await requeueReviewedProviderEvent(db, reviewScope, input, now), true);

    let attempts = 0;
    const worker = {
        db, scope, now: clock, discoveryPartition: partition, resolveAdapter: () => adapter,
        reconcile: async (_event: unknown, _unused: PaymentProviderAdapter, receivedPartition?: string) => {
            assert.equal(receivedPartition, partition);
            if (++attempts === 1) throw new Error('Synthetic details that must stay outside operator output.');
        },
    };
    assert.deepEqual(await processProviderEvents({ ...worker, discoveryPartition: 'brands/other' }), { processed: 0, retried: 0, review: 0 });
    assert.deepEqual(await processProviderEvents(worker), { processed: 0, retried: 1, review: 0 });
    assert.equal(attempts, 1);
    assert.deepEqual(await reportStuckProviderEvents(db, reviewScope, { now, minimumAgeMinutes: 0 }), []);
    now = new Date(now.getTime() + 60_000);
    const [retry] = await reportStuckProviderEvents(db, reviewScope, { now, minimumAgeMinutes: 0 });
    assert.equal(retry.attempts, 7);
    assert.equal(retry.cycleAttempts, 1);
    assert.equal(retry.reviewToken, undefined);
    assert.equal(retry.lastFailure?.reason, 'reconciliation_failed');
    assert.doesNotMatch(JSON.stringify(retry), /Synthetic details|remote-payment-fixture|remote-refund-fixture/);
    assert.deepEqual(await processProviderEvents(worker), { processed: 1, retried: 0, review: 0 });
    assert.equal(attempts, 2);
    assert.equal((await rows.findOne({ _id: old.rowId }))?.attempts, 8);
});
