import assert from 'node:assert/strict';
import { createHmac, randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { acceptProviderEvent } from '@/lib/billing/provider-events';
import { externalReference, type PaymentProviderAdapter, type ProviderScope } from '@/lib/billing/providers/contract';
import { processLocalBillingMaintenance } from './billing-maintenance';
import { adapterForWorkerScope, type LocalBillingWorkerConnection } from './worker-connection';

const testScope = { provider: 'opaque-worker', merchantAccount: 'merchant-a', environment: 'test' } as const;
const liveScope = { ...testScope, environment: 'live' } as const;
const otherMerchant = { ...testScope, merchantAccount: 'merchant-b' } as const;
const otherProvider = { ...testScope, provider: 'another-worker' } as const;

function connection(scope: ProviderScope) {
    const payment = externalReference(scope, 'payment', 'payment/123#X');
    const customer = externalReference(scope, 'customer', 'customer/123#X');
    const signature = (body: Uint8Array) => createHmac('sha256', JSON.stringify(scope)).update(body).digest('hex');
    const signals = { reads: 0 };
    const unexpected = async () => assert.fail('This payment connection should only read the signed fixture.');
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpected, retrieveCheckout: unexpected,
        async verifyWebhook({ body, headers }) {
            assert.equal(headers.get('fixture-signature'), signature(body));
            const eventId = Buffer.from(body).toString();
            return { ...scope, resource: payment, eventId, occurredAt: '2026-11-01T00:00:00.000Z' };
        },
        async retrievePayment(ref) {
            assert.deepEqual(ref, payment);
            signals.reads++;
            return { payment, customer, kind: 'unknown', status: 'pending', total: { currency: 'USD', amountMinor: 500 },
                reversals: 'none', products: [], servicePeriods: [] };
        },
    };
    const body = Buffer.from('same-event-id');
    return { adapter, signals, delivery: { body, headers: new Headers({ 'fixture-signature': signature(body) }) },
        load: async (): Promise<LocalBillingWorkerConnection> => ({ adapter, collectionStatus: 'paused', allowAutomaticTopups: false }) };
}

test('account workers resolve full provider, merchant, and environment ownership', () => {
    const exact = connection(testScope).adapter;
    const otherAdapters = [connection(otherProvider).adapter, connection(otherMerchant).adapter, connection(liveScope).adapter];
    assert.equal(adapterForWorkerScope(testScope, otherAdapters), undefined);
    assert.equal(adapterForWorkerScope(testScope, [...otherAdapters, exact]), exact);
    assert.equal(adapterForWorkerScope(testScope, exact), exact);
});

test('maintenance reconciles exact signed inbox scopes despite missing or conflicting connections',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async t => {
        const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 5_000 }).connect();
        const db = client.db(`vt_scoped_worker_${randomUUID().replaceAll('-', '')}`);
        t.after(async () => { await db.dropDatabase(); await client.close(); });
        const testMode = connection(testScope), liveMode = connection(liveScope), merchantB = connection(otherMerchant);
        for (const { adapter, delivery } of [testMode, liveMode, merchantB]) {
            await acceptProviderEvent(delivery, { db, adapter });
            await acceptProviderEvent(delivery, { db, adapter });
        }
        const inbox = db.collection('billing_provider_event_inbox');
        assert.equal(await inbox.countDocuments({ status: 'pending' }), 3);

        const unavailable = async () => { throw new Error('Fixture connection could not load'); };
        const noProviders = await processLocalBillingMaintenance(db, [async () => null]);
        assert.equal(noProviders.status, 200);
        assert.deepEqual(noProviders.local.provider, { enabled: false });
        assert.equal(await inbox.countDocuments({ status: 'pending', attempts: 0 }), 3);

        const firstPass = await processLocalBillingMaintenance(db, [testMode.load, unavailable]);
        assert.equal(firstPass.status, 503);
        assert.deepEqual([testMode.signals.reads, liveMode.signals.reads, merchantB.signals.reads], [1, 0, 0]);
        assert.equal(await inbox.countDocuments({ 'event.environment': 'test', 'event.merchantAccount': 'merchant-a', status: 'processed', attempts: 1 }), 1);
        assert.equal(await inbox.countDocuments({ status: 'pending', attempts: 0 }), 2);

        const secondPass = await processLocalBillingMaintenance(db, [liveMode.load, merchantB.load, merchantB.load]);
        assert.equal(secondPass.status, 503);
        assert.deepEqual([testMode.signals.reads, liveMode.signals.reads, merchantB.signals.reads], [1, 1, 0]);
        assert.equal(await inbox.countDocuments({ 'event.environment': 'live', 'event.merchantAccount': 'merchant-a', status: 'processed', attempts: 1 }), 1);
        assert.equal(await inbox.countDocuments({ 'event.merchantAccount': 'merchant-b', status: 'pending', attempts: 0 }), 1);

        const recoveryPass = await processLocalBillingMaintenance(db, [merchantB.load, testMode.load, liveMode.load]);
        assert.equal(recoveryPass.status, 200);
        assert.deepEqual([testMode.signals.reads, liveMode.signals.reads, merchantB.signals.reads], [1, 1, 1]);
        assert.equal(await inbox.countDocuments({ status: 'processed', attempts: 1 }), 3);
    });
