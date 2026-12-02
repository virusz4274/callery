import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { localServiceCovers, type LocalBillingOffer } from '@/lib/billing/local-account';
import { localUsageWindow } from '@/lib/billing/local-usage';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { createUsageTariffSnapshot } from '@/lib/billing/usage-tariff';
import { acceptProviderEvent } from '@/lib/billing/provider-events';
import { getProviderPurchaseStatus, providerPurchaseReceiptId, startProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { getPrepaidState } from '@/lib/billing-runtime/account-ledger';
import { MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { reconcilePaymentProvider } from './reconciliation';
import { reconcileLocalContractClosures } from './contract-closures';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const subscription = externalReference(scope, 'subscription', 'subscription');
const offer = externalReference(scope, 'offer', 'standard');
const payment = externalReference(scope, 'payment', 'initial-payment');
const catalogVersion = 'catalog-v1';
const price = { amountMinor: 1000, currency: 'USD' };
const terms: LocalBillingOffer = {
    planKey: 'standard', catalogVersion, price, interval: 'month', offer,
    allowance: { storageBytes: 2 * 1024 ** 3, transcriptionSeconds: 3600 },
    tariffs: {
        storage: createUsageTariffSnapshot({ catalogVersion, usageTier: 'recurring', kind: 'storage', currency: 'usd', quantityUnit: 'milliGiB', unitAmountDecimal: '0.02', minimumChargeMicros: 0 }),
        transcription: createUsageTariffSnapshot({ catalogVersion, usageTier: 'recurring', kind: 'transcription', currency: 'usd', quantityUnit: 'weighted_15s_block', unitAmountDecimal: '0.25', minimumChargeMicros: 10_000 }),
    },
};
const proof = {
    purpose: 'subscription' as const, scope, subject: 'owner', receiptId: 'verified-purchase', operationId: 'fixture-operation',
    offerVersion: catalogVersion, terms, customer, subscription, offer, price, payment,
    periodStart: new Date('2026-10-31T00:00:00Z'), periodEnd: new Date('2026-11-30T00:00:00Z'), cancelAtPeriodEnd: false,
};

const unexpectedProviderCall = async () => { throw new Error('Unexpected provider call'); };

function fixture() {
    const memory = new MemoryBillingDatabase();
    const user = userFixture({ });

    memory.collection('users').values.push({ ...user });
    return { memory, db: memory.asDb() };
}

test('initial payment grants the saved package once without creating wallet credit', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    assert.equal(memory.user().planKey, 'standard');
    assert.deepEqual(memory.user().localBilling?.allowance, terms.allowance);
    assert.equal(memory.user().billingSettings.allowOverage, false);
    assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
    assert.equal(memory.user().localBilling?.cancelAtPeriodEnd, false);
    memory.user().transcriptionUsed = 900;
    memory.user().localBilling!.cancelAtPeriodEnd = true;
    await applyPurchasedBilling(proof, db);
    assert.equal(memory.user().transcriptionUsed, 900);
    assert.equal(memory.user().localBilling?.cancelAtPeriodEnd, true);
    await assert.rejects(applyPurchasedBilling({ ...proof, operationId: 'second' }, db), /already has/);
});

test('a metered renewal extends service only when the verified invoice usage matches delivered Dodo events', async () => {
    const { memory, db } = fixture();
    const usageMeters = {
        storage: { meterId: 'storage', unitAmountDecimal: '0.02' },
        transcription: { meterId: 'audio', unitAmountDecimal: '0.25' },
    };
    const end = '2026-12-31T00:00:00Z';
    const remote = { subscription, customer, offer, status: 'active' as const, interval: 'month' as const,
        cancelAtPeriodEnd: false, nextBillingAt: end };
    let recorded = 0;
    Object.assign(memory.collection('billing_metered_usage_events'), {
        aggregate: () => ({
            toArray: async () => recorded ? [{ _id: { state: 'delivered', eventName: 'callery.transcription.overage' }, quantity: recorded }] : [],
        }),
    });
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpectedProviderCall, retrieveCheckout: unexpectedProviderCall,
        retrievePayment: unexpectedProviderCall, verifyWebhook: unexpectedProviderCall,
        recurring: {
            retrieve: async () => remote, cancelAtPeriodEnd: unexpectedProviderCall,
            verifyMeteredSubscription: async target => {
                assert.deepEqual(target.usageMeters, usageMeters);
                return remote;
            },
            verifyMeteredRenewal: async target => {
                assert.equal(target.usageStartsAt, proof.periodStart.toISOString());
                assert.equal(target.usageEndsAt, proof.periodEnd.toISOString());
                return { usageMinor: 300, quantities: { storage: 0, transcription: 1200 } };
            },
        },
    };
    await applyPurchasedBilling({ ...proof, terms: { ...terms, usageMeters } }, db, adapter);
    assert.deepEqual(memory.user().localBilling?.terms.usageMeters, usageMeters);
    const renewal: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'metered-renewal'), customer, subscription, status: 'succeeded', reversals: 'none',
        kind: 'renewal', includesUsage: true, total: { currency: 'USD', amountMinor: 1300 }, netMinor: 1300, products: [],
        servicePeriods: [{ subscription, startsAt: proof.periodEnd.toISOString(), endsAt: end }],
    };
    await assert.rejects(applyLocalPaymentChange(db, adapter, renewal, '', proof.periodEnd), /does not match settled usage/);
    assert.deepEqual(memory.user().localBilling?.paidThrough?.end, proof.periodEnd);
    recorded = 1200;
    await applyLocalPaymentChange(db, adapter, renewal, '', proof.periodEnd);
    await applyLocalPaymentChange(db, adapter, renewal, '', proof.periodEnd);
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, renewal.payment);
    assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
});

for (const provider of ['dodo', 'independent-fixture']) {
    test(`checkout and wallet funding settle through the same account worker for ${provider}`, async () => {
        const { memory, db } = fixture();
        for (const name of ['billing_provider_purchases', 'billing_provider_event_inbox']) {
            Object.assign(memory.collection(name), { createIndexes: async () => [] });
        }
        const providerScope = { ...scope, provider };
        const owned = externalReference(providerScope, 'customer', 'owner@fixture');
        const recurring = externalReference(providerScope, 'subscription', 'contract/one');
        const baseOffer = externalReference(providerScope, 'offer', 'service#standard');
        const basePayment = externalReference(providerScope, 'payment', 'receipt:first');
        let checkout = externalReference(providerScope, 'checkout', 'purchase/base');
        let providerPayment: PaymentSnapshot = {
            payment: basePayment, customer: owned, checkout, status: 'succeeded', reversals: 'none', kind: 'subscription_start',
            total: price, netMinor: price.amountMinor, products: [],
            correlation: { operationId: proof.operationId, purpose: proof.purpose },
            servicePeriods: [{ subscription: recurring, startsAt: proof.periodStart.toISOString(), endsAt: proof.periodEnd.toISOString() }],
        };
        const adapter: PaymentProviderAdapter = {
            scope: providerScope, startCheckout: async () => ({ checkout, redirectUrl: 'https://checkout.example.test' }),
            retrieveCheckout: async () => ({ checkout, payment: providerPayment.payment, status: 'succeeded' }),
            retrievePayment: async () => providerPayment,
            verifyWebhook: async () => ({ ...providerScope, eventId: providerPayment.payment.id,
                occurredAt: proof.periodStart.toISOString(), resource: providerPayment.payment }),
            recurring: {
                retrieve: async () => ({ subscription: recurring, customer: owned, offer: baseOffer,
                    status: 'active', cancelAtPeriodEnd: false, nextBillingAt: proof.periodEnd.toISOString() }),
                cancelAtPeriodEnd: async () => { throw new Error('Unexpected closure'); },
            },
        };
        const webhook = { body: new Uint8Array(), headers: new Headers() };
        const urls = { returnUrl: 'https://app.example.test/settings', cancelUrl: 'https://app.example.test/settings' };
        const operation = await startProviderPurchase({ subject: proof.subject, offerVersion: catalogVersion, terms: { ...terms, offer: baseOffer }, request: {
            operationId: proof.operationId, purpose: proof.purpose, offer: baseOffer, price, interval: 'month',
            customer: { email: 'buyer@example.test' }, ...urls,
        } }, { db, adapter });
        assert.equal(operation.status, 'checkout_ready');
        assert.equal(memory.user().localBilling, undefined);
        await acceptProviderEvent(webhook, { db, adapter });
        await acceptProviderEvent(webhook, { db, adapter });
        assert.equal((await reconcilePaymentProvider(db, adapter)).events.processed, 1);
        assert.equal((await getProviderPurchaseStatus(proof.subject, proof.operationId, db))?.status, 'paid');
        assert.deepEqual(memory.user().localBilling?.initialPayment, basePayment);
        assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);

        const deposit = { currency: 'USD', amountMinor: 500 };
        const walletOperation = 'fixture-wallet';
        const walletOffer = externalReference(providerScope, 'offer', 'credit#usd');
        checkout = externalReference(providerScope, 'checkout', 'purchase/wallet');
        providerPayment = { payment: externalReference(providerScope, 'payment', 'receipt:credit'), customer: owned, checkout,
            status: 'succeeded', reversals: 'none', kind: 'one_time', total: deposit, netMinor: 500,
            products: [{ offer: walletOffer, quantity: 1 }], servicePeriods: [], correlation: { operationId: walletOperation, purpose: 'wallet_topup' } };
        await startProviderPurchase({ subject: proof.subject, offerVersion: catalogVersion, request: {
            operationId: walletOperation, purpose: 'wallet_topup', offer: walletOffer, price: deposit, customer: owned, ...urls,
        } }, { db, adapter });
        assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
        await acceptProviderEvent(webhook, { db, adapter });
        await acceptProviderEvent(webhook, { db, adapter });
        assert.equal((await reconcilePaymentProvider(db, adapter)).events.processed, 1);
        assert.equal((await getProviderPurchaseStatus(proof.subject, walletOperation, db))?.status, 'paid');
        assert.equal(getPrepaidState(memory.user()).availableMicros, 5_000_000);
        assert.deepEqual(memory.user().localBilling?.initialPayment, basePayment);
    });
}

test('manual credit races and duplicate fulfillment leave a single shared deposit', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const topup = { ...proof, purpose: 'wallet_topup' as const,
        operationId: 'topup', receiptId: 'topup-proof', payment: externalReference(scope, 'payment', 'topup-payment'), amountMicros: 5_000_000 };
    await Promise.all([applyPurchasedBilling(topup, db), applyPurchasedBilling(topup, db)]);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 5_000_000);
    const lots = Object.values(memory.user().billingAccount?.fundingLots || {});
    assert.equal(lots.length, 1);
    assert.equal(Object.hasOwn(lots[0], 'costMicros'), false);
    assert.equal(Object.hasOwn(lots[0], 'reservedCostMicros'), false);
    await assert.rejects(applyPurchasedBilling({ ...topup, customer: externalReference(scope, 'customer', 'another') }, db), /no matching/);
});

test('wallet refunds revoke the original unspent principal once while reporting consumed debt', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const walletPayment = externalReference(scope, 'payment', 'wallet-refunded');
    const receiptId = providerPurchaseReceiptId(walletPayment, 'wallet_topup');
    await applyPurchasedBilling({ ...proof, purpose: 'wallet_topup', operationId: 'topup', receiptId, payment: walletPayment, amountMicros: 5_000_000 }, db);
    const adapter = {} as PaymentProviderAdapter;
    const refund = externalReference(scope, 'refund', 'verified-refund');
    const wallet: PaymentSnapshot = {
        payment: walletPayment, customer, status: 'succeeded', kind: 'one_time', total: { currency: 'USD', amountMinor: 500 },
        netMinor: 500, taxMinor: 0, products: [], servicePeriods: [], reversals: 'partial',
        reversalDetails: [{ reference: refund, status: 'reversed', amount: { currency: 'USD', amountMinor: 200 } }],
    };
    await applyLocalPaymentChange(db, adapter, wallet, receiptId);
    const after = memory.user().billingAccount!.revision;
    await applyLocalPaymentChange(db, adapter, wallet, receiptId);
    assert.equal(memory.user().billingAccount!.revision, after);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 3_000_000);
    assert.equal(memory.user().localBilling?.state, 'active');
    const lot = Object.values(memory.user().billingAccount!.fundingLots)[0];
    lot.spentMicros = 1_000_000;
    memory.user().billingAccount!.prepaidSpentMicros = 1_000_000;
    await applyLocalPaymentChange(db, adapter, { ...wallet, reversals: 'full', reversalDetails: [
        ...wallet.reversalDetails!,
        { reference: externalReference(scope, 'refund', 'second-refund'), status: 'reversed', amount: { currency: 'USD', amountMinor: 300 } },
    ] }, receiptId);
    assert.equal(memory.user().localBilling?.state, 'review');
    assert.deepEqual(Object.values(memory.user().localBilling!.reversalReviews!),
        [{ payment: walletPayment, reason: 'consumed_wallet_value', debtMicros: 1_000_000 }]);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 0);
    assert.equal(getPrepaidState(memory.user()).spentMicros, 1_000_000);
});

test('a cleared pending dispute restores paid access without undoing unrelated reviews', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const adapter = {} as PaymentProviderAdapter;
    const dispute = externalReference(scope, 'dispute', 'verified-dispute');
    const initial: PaymentSnapshot = {
        payment, customer, status: 'succeeded', kind: 'subscription_start', total: price,
        products: [], servicePeriods: [], reversals: 'disputed', reversalDetails: [{ reference: dispute, status: 'pending' }],
    };
    await applyLocalPaymentChange(db, adapter, initial, 'initial-receipt');
    assert.equal(memory.user().localBilling?.state, 'review');
    const unrelated = { reason: 'unrelated_review', createdAt: proof.periodStart };
    memory.user().billingReview = unrelated;
    await applyLocalPaymentChange(db, adapter, { ...initial, reversals: 'none', reversalDetails: [{ reference: dispute, status: 'cleared' }] }, 'initial-receipt');
    assert.equal(memory.user().localBilling?.state, 'active');
    assert.deepEqual(memory.user().billingReview, unrelated);
});

test('finds an initial refund without a webhook, retries an owner mismatch, and revokes only proven wallet principal', async () => {
    const { memory, db } = fixture();
    Object.assign(memory.collection('billing_provider_event_inbox'), { createIndexes: async () => [] });
    await applyPurchasedBilling(proof, db);
    const refundedPayment = externalReference(scope, 'payment', 'old-wallet-payment');
    const receiptId = providerPurchaseReceiptId(refundedPayment, 'wallet_topup');
    await applyPurchasedBilling({ ...proof, purpose: 'wallet_topup', operationId: 'old-topup', receiptId,
        payment: refundedPayment, amountMicros: 5_000_000 }, db);
    const refund = externalReference(scope, 'refund', 'lost-refund-webhook');
    const createdAt = '2026-01-02T00:00:00Z';
    let refundOwner = externalReference(scope, 'customer', 'somebody-else');
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpectedProviderCall, retrieveCheckout: unexpectedProviderCall, verifyWebhook: unexpectedProviderCall,
        reversalHistory: { partition: 'dodo-brand', list: async ({ kind, from, to }) => ({
            candidates: kind === 'refund' && Date.parse(createdAt) >= from.getTime() && Date.parse(createdAt) <= to.getTime()
                ? [{ reference: refund, payment: refundedPayment, createdAt }] : [],
        }), retrieve: async () => ({ customer: refundOwner, status: 'reversed' }) },
        retrievePayment: async (): Promise<PaymentSnapshot> => ({
            payment: refundedPayment, customer, status: 'succeeded', kind: 'one_time', total: { currency: 'USD', amountMinor: 500 },
            taxMinor: 0, netMinor: 500, products: [], servicePeriods: [], reversals: 'partial',
            reversalDetails: [{ reference: refund, status: 'reversed', amount: { currency: 'USD', amountMinor: 200 } }],
        }),
    };
    const first = await reconcilePaymentProvider(db, adapter);
    assert.equal(first.reversalDiscovery.queued, 1);
    assert.equal(first.events.retried, 1);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 5_000_000);
    refundOwner = customer;
    memory.collection('billing_provider_event_inbox').values[0].nextAttemptAt = new Date(0);
    const retry = await reconcilePaymentProvider(db, adapter);
    assert.equal(retry.events.processed, 1);
    assert.equal(memory.collection('billing_provider_event_inbox').values.length, 1);
    assert.equal(getPrepaidState(memory.user()).availableMicros, 3_000_000);
});

test('holds a discovered taxed partial refund for review when the provider only shows the gross refund', async () => {
    const { memory, db } = fixture();
    Object.assign(memory.collection('billing_provider_event_inbox'), { createIndexes: async () => [] });
    await applyPurchasedBilling(proof, db);
    const paymentRef = externalReference(scope, 'payment', 'taxed-wallet-payment');
    const receiptId = providerPurchaseReceiptId(paymentRef, 'wallet_topup');
    await applyPurchasedBilling({ ...proof, purpose: 'wallet_topup', operationId: 'taxed-topup', receiptId,
        payment: paymentRef, amountMicros: 5_000_000 }, db);
    const refund = externalReference(scope, 'refund', 'taxed-partial-refund');
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpectedProviderCall, retrieveCheckout: unexpectedProviderCall, verifyWebhook: unexpectedProviderCall,
        reversalHistory: { partition: 'dodo-brand', list: async ({ kind }) => ({
            candidates: kind === 'refund' ? [{ reference: refund, payment: paymentRef, createdAt: '2026-01-02T00:00:00Z' }] : [],
        }), retrieve: async () => ({ customer, status: 'reversed' }) },
        retrievePayment: async (): Promise<PaymentSnapshot> => ({
            payment: paymentRef, customer, status: 'succeeded', kind: 'one_time', total: { currency: 'USD', amountMinor: 560 },
            taxMinor: 60, netMinor: 500, products: [], servicePeriods: [], reversals: 'partial',
            reversalDetails: [{ reference: refund, status: 'reversed' }],
        }),
    };
    assert.equal((await reconcilePaymentProvider(db, adapter)).events.processed, 1);
    assert.equal(getPrepaidState(memory.user()).fundedMicros, 5_000_000);
    assert.equal(memory.user().localBilling?.state, 'review');
    assert.equal(Object.values(memory.user().localBilling!.reversalReviews!)[0].reason, 'unverified');
});

test('discovers a missed renewal from payment history and extends authoritative contiguous coverage', async () => {
    const { memory, db } = fixture();
    Object.assign(memory.collection('billing_provider_event_inbox'), { createIndexes: async () => [] });
    const start = new Date('2026-01-01T00:00:00Z'), end = new Date('2026-02-01T00:00:00Z');
    await applyPurchasedBilling({ ...proof, periodStart: start, periodEnd: end }, db);
    const newEnd = new Date('2026-03-01T00:00:00Z');
    const renewal = externalReference(scope, 'payment', 'missed-renewal');
    const adapter = {
        scope, recurring: { retrieve: async () => ({ subscription, customer, offer, cancelAtPeriodEnd: false }) },
        paymentHistory: { list: async () => ({ payments: [renewal] }) },
        retrievePayment: async (): Promise<PaymentSnapshot> => ({
            payment: renewal, customer, status: 'succeeded', reversals: 'none', kind: 'renewal', total: price,
            netMinor: price.amountMinor, products: [], servicePeriods: [{ subscription, startsAt: end.toISOString(), endsAt: newEnd.toISOString() }],
        }),
    } as unknown as PaymentProviderAdapter;
    assert.equal((await reconcilePaymentProvider(db, adapter)).renewals.failed, 0);
    assert.deepEqual(memory.user().localBilling?.paidThrough, { start: end, end: newEnd, payment: renewal });
});

test('renewal grants only the next verified interval, without resetting usage or changing the initial anchor', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    memory.user().transcriptionUsed = 900;
    const paid: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'renewal'), customer, status: 'succeeded', reversals: 'none', kind: 'renewal',
        total: price, netMinor: price.amountMinor, products: [],
        servicePeriods: [{ subscription, startsAt: proof.periodEnd.toISOString(), endsAt: '2026-12-31T00:00:00Z' }],
    };
    const adapter = { recurring: { retrieve: async () => ({ subscription, customer, offer }) } } as unknown as PaymentProviderAdapter;
    await applyLocalPaymentChange(db, adapter, { ...paid, status: 'pending' }, 'no-wallet-proof', proof.periodEnd);
    assert.equal(localServiceCovers(memory.user().localBilling!, proof.periodEnd), false);
    const late = new Date(+proof.periodEnd + 86_400_000);
    const [period] = paid.servicePeriods;
    for (const variant of [
        { servicePeriods: [{ ...period, endsAt: '2027-01-31T00:00:00Z' }] },
        { servicePeriods: [{ ...period, endsAt: '2026-12-30T00:00:00Z' }] },
        { servicePeriods: [{ ...period, prorationFactor: '0.5' }] },
        { subscription: externalReference(scope, 'subscription', 'unrelated-subscription') },
        { planChangeOperationId: 'unsaved-change' },
    ]) {
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...paid, ...variant }, 'unused', late), /expected billing window/);
    }
    assert.deepEqual(memory.user().localBilling?.paidThrough, { start: proof.periodStart, end: proof.periodEnd, payment });
    assert.equal(memory.user().localBilling?.pendingRenewal, undefined);
    await applyLocalPaymentChange(db, adapter, paid, 'no-wallet-proof', proof.periodEnd);
    await applyLocalPaymentChange(db, adapter, paid, 'no-wallet-proof', proof.periodEnd);
    assert.equal(localServiceCovers(memory.user().localBilling!, proof.periodEnd), true);
    assert.equal(memory.user().transcriptionUsed, 900);
    assert.equal(memory.user().localBilling?.activatedAt.valueOf(), proof.periodStart.valueOf());
    await applyLocalPaymentChange(db, adapter, { ...paid, reversals: 'full' }, 'no-wallet-proof');
    assert.equal(memory.user().localBilling?.state, 'review');
});

test('Mongo applies only the exact due annual renewal from a leap-day anchor and preserves paid history',
    { skip: !process.env.VOSIFT_TEST_MONGODB_URI }, async () => {
        const client = await new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 5_000 }).connect();
        const db = client.db(`callery_due_renewal_${randomUUID().replaceAll('-', '')}`);
        try {
            const users = db.collection<User>('users');
            const user = userFixture({ transcriptionUsed: 900 });

            await users.insertOne(user);
            const annual = { ...terms, interval: 'year' as const };
            const start = new Date('2024-02-29T07:10:00Z'), boundary = new Date('2025-02-28T07:10:00Z');
            const end = new Date('2026-02-28T07:10:00Z'), late = new Date('2025-03-09T00:00:00Z');
            await applyPurchasedBilling({ ...proof, terms: annual, periodStart: start, periodEnd: boundary }, db);
            await users.updateOne({ _id: user._id }, { $set: { transcriptionUsed: 900 } });
            const renewal: PaymentSnapshot = {
                payment: externalReference(scope, 'payment', 'annual-renewal'), customer, subscription, kind: 'renewal',
                status: 'succeeded', reversals: 'none', total: { ...price, amountMinor: price.amountMinor + 50 }, netMinor: price.amountMinor,
                products: [], servicePeriods: [{ subscription, startsAt: boundary.toISOString(), endsAt: end.toISOString() }],
            };
            let interval: 'month' | 'year' = 'year';
            const adapter: PaymentProviderAdapter = { scope, startCheckout: unexpectedProviderCall, retrieveCheckout: unexpectedProviderCall,
                retrievePayment: unexpectedProviderCall, verifyWebhook: unexpectedProviderCall, recurring: { cancelAtPeriodEnd: unexpectedProviderCall,
                    retrieve: async () => ({ subscription, customer, offer, interval, status: 'active', cancelAtPeriodEnd: false,
                        nextBillingAt: '2027-02-28T07:10:00Z' }),
                } };
            const initial = await users.findOne({ _id: user._id });
            await assert.rejects(applyLocalPaymentChange(db, adapter, { ...renewal, servicePeriods: [
                { ...renewal.servicePeriods[0], endsAt: '2026-03-29T07:10:00Z' },
            ] }, 'unused', late), /expected billing window/);
            interval = 'month';
            await assert.rejects(applyLocalPaymentChange(db, adapter, renewal, 'unused', late), /expected billing window/);
            assert.deepEqual(await users.findOne({ _id: user._id }), initial);

            interval = 'year';
            await applyLocalPaymentChange(db, adapter, renewal, 'unused', late);
            await applyLocalPaymentChange(db, adapter, renewal, 'unused', late);
            const renewed = await users.findOne({ _id: user._id });
            assert.ok(renewed);
            assert.deepEqual(renewed.localBilling?.paidThrough, { start: boundary, end, payment: renewal.payment });
            assert.deepEqual(renewed.localBilling?.initialPayment, payment);
            assert.deepEqual(renewed.localBilling?.activatedAt, start);
            assert.equal(renewed.transcriptionUsed, 900);
            assert.equal(getPrepaidState(renewed).fundedMicros, 0);
            assert.equal(localServiceCovers(renewed.localBilling!, late), true);
        } finally {
            await db.dropDatabase();
            await client.close();
        }
    });

test('reversing an early renewal preserves currently paid service and rejects replay of the reversed payment', async () => {
    for (const receivedPaidEventFirst of [true, false]) {
        const { memory, db } = fixture();
        await applyPurchasedBilling(proof, db);
        const before = new Date(+proof.periodEnd - 12 * 86_400_000);
        const nextEnd = new Date('2026-12-31T00:00:00Z');
        const early: PaymentSnapshot = {
            payment: externalReference(scope, 'payment', 'early-renewal'), customer, subscription, status: 'succeeded',
            reversals: 'none', kind: 'renewal', total: price, netMinor: price.amountMinor, products: [],
            servicePeriods: [{ subscription, startsAt: proof.periodEnd.toISOString(), endsAt: nextEnd.toISOString() }],
        };
        const refund = externalReference(scope, 'refund', 'refunded-early-renewal');
        const refunded: PaymentSnapshot = { ...early, reversals: 'full',
            reversalDetails: [{ reference: refund, status: 'reversed', full: true, amount: price }] };
        let live = early;
        const adapter = { scope, recurring: { retrieve: async () => ({ subscription, customer, offer }) },
            retrievePayment: async () => live } as unknown as PaymentProviderAdapter;
        const tooLong = { ...early, servicePeriods: [{ ...early.servicePeriods[0], endsAt: '2027-01-31T00:00:00Z' }] };
        await assert.rejects(applyLocalPaymentChange(db, adapter, tooLong, 'unused', before), /expected billing window/);
        await applyLocalPaymentChange(db, adapter, { ...early, reversals: 'disputed',
            products: [{ offer: externalReference(scope, 'offer', 'unapproved'), quantity: 1 }] }, 'unused', before);
        assert.equal(memory.user().localBilling?.pendingRenewal, undefined);
        assert.equal(localServiceCovers(memory.user().localBilling!, before), true);
        if (receivedPaidEventFirst) await Promise.all([
            applyLocalPaymentChange(db, adapter, early, 'unused', before),
            applyLocalPaymentChange(db, adapter, early, 'unused', before),
        ]);
        live = { ...early, reversals: 'disputed', ...(!receivedPaidEventFirst ? { netMinor: undefined } : {}) };
        await applyLocalPaymentChange(db, adapter, live, 'unused', before);
        assert.equal(memory.user().localBilling?.pendingRenewal?.adverse, 'review');
        await assert.rejects(applyLocalPaymentChange(db, adapter, early, 'unused', proof.periodEnd), /reversal still requires reconciliation/);
        live = refunded;
        await applyLocalPaymentChange(db, adapter, live, 'unused', before);
        assert.equal(memory.user().localBilling?.pendingRenewal?.adverse, 'refunded');
        assert.equal(localServiceCovers(memory.user().localBilling!, before), true);
        assert.equal(memory.user().localBilling?.state, 'active');
        assert.equal(memory.user().billingReview, undefined);
        assert.equal(memory.user().billingAccount, undefined);
        await assert.rejects(applyLocalPaymentChange(db, adapter, early, 'unused', proof.periodEnd), /saved renewal payment conflicts/);
        assert.equal(localServiceCovers(memory.user().localBilling!, proof.periodEnd), false);
        const repaired = { ...early, payment: externalReference(scope, 'payment', 'replacement-payment') };
        await applyLocalPaymentChange(db, adapter, repaired, 'unused', proof.periodEnd);
        assert.deepEqual(memory.user().localBilling?.paidThrough, { start: proof.periodEnd, end: nextEnd, payment: repaired.payment });
        assert.equal(memory.user().localBilling?.pendingRenewal, undefined);
        assert.equal(localServiceCovers(memory.user().localBilling!, proof.periodEnd), true);
        await applyLocalPaymentChange(db, adapter, refunded, 'unused', proof.periodEnd);
        assert.equal(memory.user().localBilling?.state, 'active');
        assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, repaired.payment);
    }
});

test('verified discounted renewal extends only the unchanged base period without adding wallet or resetting usage', async () => {
    for (const netMinor of [600, 0]) {
        const { memory, db } = fixture();
        await applyPurchasedBilling(proof, db);
        memory.user().transcriptionUsed = 900;
        const end = new Date('2026-12-31T00:00:00Z');
        const paid: PaymentSnapshot = {
            payment: externalReference(scope, 'payment', 'discounted-renewal'), customer, status: 'succeeded', reversals: 'none',
            kind: 'renewal', total: { currency: 'USD', amountMinor: netMinor }, netMinor, taxMinor: 0,
            invoiceReference: 'discounted-invoice', products: [], servicePeriods: [{
                subscription, startsAt: proof.periodEnd.toISOString(), endsAt: end.toISOString(), prorationFactor: '1',
            }],
        };
        const adapter: PaymentProviderAdapter = {
            scope, startCheckout: unexpectedProviderCall, retrieveCheckout: unexpectedProviderCall,
            retrievePayment: unexpectedProviderCall, verifyWebhook: unexpectedProviderCall,
            recurring: {
                retrieve: async () => ({ subscription, customer, offer, status: 'active', cancelAtPeriodEnd: false, nextBillingAt: end.toISOString() }),
                cancelAtPeriodEnd: unexpectedProviderCall,
            },
        };
        await assert.rejects(applyLocalPaymentChange(db, adapter, paid, 'unused'), /amount or offer/);
        let checks = 0;
        adapter.recurring!.verifyDiscountedRenewal = async (target, snapshot) => {
            checks++;
            assert.deepEqual(target, { customer, subscription, offer, principal: price, interval: 'month',
                startsAt: proof.periodEnd.toISOString(), endsAt: end.toISOString() });
            assert.deepEqual(snapshot, paid);
            return true;
        };
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...paid, servicePeriods: [
            { ...paid.servicePeriods[0], endsAt: '2027-01-31T00:00:00Z' },
        ] }, 'unused'), /amount or offer/);
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...paid, planChangeOperationId: 'unsaved-change' }, 'unused'), /amount or offer/);
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...paid, products: [{ offer, quantity: 2 }] }, 'unused'), /amount or offer/);
        await applyLocalPaymentChange(db, adapter, { ...paid, status: 'pending' }, 'unused');
        assert.equal(checks, 0);
        assert.equal(localServiceCovers(memory.user().localBilling!, proof.periodEnd), false);
        await applyLocalPaymentChange(db, adapter, paid, 'unused', proof.periodEnd);
        await applyLocalPaymentChange(db, adapter, paid, 'unused', proof.periodEnd);
        assert.equal(checks, 1);
        assert.deepEqual(memory.user().localBilling?.paidThrough, { start: proof.periodEnd, end, payment: paid.payment });
        assert.deepEqual(memory.user().localBilling?.allowance, terms.allowance);
        assert.equal(memory.user().localBilling?.terms.price.amountMinor, price.amountMinor);
        assert.equal(memory.user().transcriptionUsed, 900);
        assert.equal(getPrepaidState(memory.user()).fundedMicros, 0);
    }
});

test('paid checkout arriving after erasure schedules cancellation without recreating paid access', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    await assert.rejects(applyPurchasedBilling(proof, db), /after account deletion/);
    await assert.rejects(applyPurchasedBilling(proof, db), /after account deletion/);
    assert.equal(memory.collection('users').values.length, 0);
    assert.equal(memory.collection('billing_local_contract_closures').values.length, 1);
    const state = { subscription, customer, offer, status: 'active' as const, nextBillingAt: proof.periodEnd.toISOString(), cancelAtPeriodEnd: false };
    let cancellations = 0;
    const adapter = { scope, recurring: {
        retrieve: async () => state,
        cancelAtPeriodEnd: async () => { cancellations++; return { ...state, cancelAtPeriodEnd: true }; },
    } } as unknown as PaymentProviderAdapter;
    assert.equal((await reconcileLocalContractClosures(db, adapter)).scheduled, 1);
    await reconcileLocalContractClosures(db, adapter);
    assert.equal(cancellations, 1);
});

test('a scheduled downgrade uses verified renewal evidence and keeps accepted old usage', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const initial = memory.user().localBilling!;
    const targetOffer = externalReference(scope, 'offer', 'smaller-plan');
    const target = { ...terms, planKey: 'smaller', offer: targetOffer, catalogVersion: 'smaller-v1',
        price: { amountMinor: 750, currency: 'USD' },
        allowance: { ...terms.allowance, transcriptionSeconds: 1800 } };
    initial.planChange = { id: 'change-operation', state: 'scheduled', target, sourceVersion: initial.terms.catalogVersion,
        effectiveAt: proof.periodEnd, expiresAt: new Date('2026-11-07T00:00:00Z'),
        retainedStorageBytes: 0, storageOverageConsent: false, remoteChangeId: 'remote-confirmed' };
    initial.usageTariffRollout = { id: 'source-only-tariff-change', state: 'scheduled', sourceOfferVersion: initial.terms.catalogVersion,
        tariffs: terms.tariffs, effectiveAt: proof.periodEnd, noticedAt: new Date(proof.periodEnd.getTime() - 31 * 86_400_000) };
    memory.user().transcriptionUsed = 900;
    const replacementPayment: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'first-downgraded-renewal'), customer,
        kind: 'plan_change', status: 'succeeded', reversals: 'none', total: target.price, netMinor: 750,
        planChangeOperationId: 'change-operation',
        products: [{ offer: targetOffer, quantity: 1 }],
        servicePeriods: [{ subscription, startsAt: proof.periodEnd.toISOString(), endsAt: '2026-12-31T00:00:00Z' }],
    };
    const snapshot = { subscription, customer, offer: targetOffer, status: 'active', cancelAtPeriodEnd: false, nextBillingAt: '2026-12-31T00:00:00Z' } as const;
    const unavailable = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, recurring: { retrieve: async () => snapshot, cancelAtPeriodEnd: unavailable },
        startCheckout: unavailable, retrieveCheckout: unavailable, retrievePayment: unavailable, verifyWebhook: unavailable };
    await assert.rejects(applyLocalPaymentChange(db, adapter, { ...replacementPayment, planChangeOperationId: 'wrong' }, 'unused', proof.periodEnd), /scheduled operation/);
    await assert.rejects(applyLocalPaymentChange(db, adapter, replacementPayment, 'unused', proof.periodStart), /waiting for its renewal boundary/);
    assert.equal(memory.user().planKey, 'standard');
    await applyLocalPaymentChange(db, adapter, replacementPayment, 'unused', proof.periodEnd);
    assert.equal(memory.user().planKey, 'smaller');
    assert.equal(memory.user().transcriptionAllocation, 1800);
    assert.equal(memory.user().transcriptionUsed, 900);
    assert.equal(memory.user().localBilling?.planChange?.state, 'applied');
    assert.equal(memory.user().localBilling?.usageTariffRollout, undefined);
    assert.deepEqual(memory.user().localBilling?.planChange?.appliedPayment, replacementPayment.payment);
    assert.equal(memory.user().localBilling?.activatedAt.valueOf(), proof.periodStart.valueOf());
    await applyLocalPaymentChange(db, adapter, replacementPayment, 'unused', proof.periodEnd);
    assert.equal(memory.user().transcriptionUsed, 900);
});


test('provider payment evidence cannot activate an unsubmitted immediate upgrade preview', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const source = memory.user().localBilling!;
    const charge = { currency: 'USD', amountMinor: 500 };
    source.planChange = {
        id: 'preview-only', state: 'quoted', sourceVersion: source.terms.catalogVersion,
        target: { ...terms, planKey: 'pro', offer: externalReference(scope, 'offer', 'pro'), price: { currency: 'USD', amountMinor: 2000 } },
        effectiveAt: proof.periodStart, expiresAt: proof.periodEnd, retainedStorageBytes: 0, storageOverageConsent: false,
        immediateQuote: { due: charge, effectiveAt: proof.periodStart.toISOString(), taxMinor: 0, sourcePayment: proof.payment },
    };
    const unrelated: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'unexpected-payment'), customer,
        kind: 'plan_change', status: 'succeeded', reversals: 'none', total: charge, netMinor: 500,
        planChangeOperationId: 'preview-only', products: [], servicePeriods: [],
    };
    const unavailable = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, startCheckout: unavailable, retrieveCheckout: unavailable,
        retrievePayment: unavailable, verifyWebhook: unavailable };
    await assert.rejects(applyLocalPaymentChange(db, adapter, unrelated, 'unused'), /unsubmitted immediate preview/);
    assert.equal(memory.user().planKey, 'standard');
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, proof.payment);
    assert.equal(memory.user().localBilling?.planChange?.state, 'quoted');
});


test('a paid annual-to-monthly switch preserves the old calendar and anchors new usage at renewal', async () => {
    const { memory, db } = fixture();
    const annualStart = new Date('2024-02-29T12:00:00Z');
    const annualEnd = new Date('2025-02-28T12:00:00Z');
    await applyPurchasedBilling({ ...proof, terms: { ...terms, interval: 'year' }, periodStart: annualStart, periodEnd: annualEnd }, db);
    const source = memory.user().localBilling!;
    const before = new Date('2025-02-01T12:00:00Z');
    const oldWindow = localUsageWindow(source, before);
    const monthlyEnd = '2025-03-28T12:00:00.000Z';
    const target = { ...terms, planKey: 'monthly', catalogVersion: 'monthly-v1', offer: externalReference(scope, 'offer', 'monthly') };
    source.planChange = { id: 'year-to-month', state: 'scheduled', target, sourceVersion: source.terms.catalogVersion,
        effectiveAt: annualEnd, expiresAt: before, retainedStorageBytes: 0, storageOverageConsent: false, remoteChangeId: 'remote-switch' };
    memory.user().transcriptionUsed = 900;
    const receipt: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'interval-switch-payment'), customer, kind: 'plan_change', status: 'succeeded', reversals: 'none',
        total: target.price, netMinor: target.price.amountMinor, planChangeOperationId: 'year-to-month', products: [{ offer: target.offer, quantity: 1 }],
        servicePeriods: [{ subscription, startsAt: annualEnd.toISOString(), endsAt: monthlyEnd, prorationFactor: '1' }],
    };
    const unavailable = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, startCheckout: unavailable, retrieveCheckout: unavailable,
        retrievePayment: unavailable, verifyWebhook: unavailable, recurring: { cancelAtPeriodEnd: unavailable, retrieve: async () => ({
            subscription, customer, offer: target.offer, interval: 'month', status: 'active', cancelAtPeriodEnd: false, nextBillingAt: monthlyEnd,
        }) } };
    await applyLocalPaymentChange(db, adapter, { ...receipt, status: 'failed' }, 'unused', annualEnd);
    assert.equal(memory.user().localBilling?.terms.interval, 'year');
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, proof.payment);
    await assert.rejects(applyLocalPaymentChange(db, adapter, receipt, 'unused', before), /waiting for its renewal boundary/);
    await assert.rejects(applyLocalPaymentChange(db, adapter, {
        ...receipt, servicePeriods: [{ subscription, startsAt: annualEnd.toISOString(), endsAt: '2025-03-29T12:00:00Z' }],
    }, 'unused', annualEnd), /saved renewal boundary/);
    assert.equal(memory.user().localBilling?.terms.interval, 'year');
    await applyLocalPaymentChange(db, adapter, receipt, 'unused', annualEnd);
    const applied = memory.user().localBilling!;
    assert.equal(applied.terms.interval, 'month');
    assert.deepEqual(applied.planChange?.appliedPayment, receipt.payment);
    assert.equal(applied.activatedAt.valueOf(), annualStart.valueOf());
    assert.deepEqual(localUsageWindow(applied, before), oldWindow);
    assert.equal(localUsageWindow(applied, annualEnd)?.end.toISOString(), monthlyEnd);
    assert.equal(memory.user().transcriptionUsed, 900);
});


for (const priorInterval of ['month', 'year'] as const) {
    test(`a ${priorInterval}-to-year renewal opens a year of coverage with monthly allowances only after full payment`, async () => {
        const { memory, db } = fixture();
        const sourceStart = new Date(priorInterval === 'month' ? '2025-01-31T12:00:00Z' : '2024-02-29T12:00:00Z');
        const renewal = new Date('2025-02-28T12:00:00Z');
        const annualEnd = '2026-02-28T12:00:00.000Z';
        await applyPurchasedBilling({ ...proof, terms: { ...terms, interval: priorInterval }, periodStart: sourceStart, periodEnd: renewal }, db);
        const account = memory.user().localBilling!;
        const before = new Date(renewal.valueOf() - 60_000);
        const priorWindow = localUsageWindow(account, before);
        const target = { ...terms, planKey: 'annual-pro', catalogVersion: 'annual-pro-v1', interval: 'year' as const,
            offer: externalReference(scope, 'offer', 'annual-pro'), price: { currency: 'USD', amountMinor: 20000 },
            allowance: { storageBytes: 5000, transcriptionSeconds: 7200 } };
        account.planChange = { id: 'annual-renewal-change', state: 'scheduled', target, sourceVersion: account.terms.catalogVersion,
            effectiveAt: renewal, expiresAt: before, retainedStorageBytes: 0, storageOverageConsent: false, remoteChangeId: 'remote-annual' };
        memory.user().transcriptionUsed = 900;
        const service = { subscription, startsAt: renewal.toISOString(), endsAt: annualEnd, prorationFactor: '1.0' };
        const receipt: PaymentSnapshot = {
            payment: externalReference(scope, 'payment', 'annual-payment'), customer, kind: 'plan_change', status: 'succeeded', reversals: 'none',
            total: { currency: 'USD', amountMinor: 22000 }, netMinor: target.price.amountMinor, planChangeOperationId: 'annual-renewal-change',
            products: [{ offer: target.offer, quantity: 1 }], servicePeriods: [service],
        };
        const unavailable = async () => { throw new Error('Unexpected provider operation'); };
        const adapter: PaymentProviderAdapter = { scope, startCheckout: unavailable, retrieveCheckout: unavailable,
            retrievePayment: unavailable, verifyWebhook: unavailable, recurring: { cancelAtPeriodEnd: unavailable, retrieve: async () => ({
                subscription, customer, offer: target.offer, interval: 'year', status: 'active', cancelAtPeriodEnd: false, nextBillingAt: annualEnd,
            }) } };
        await applyLocalPaymentChange(db, adapter, { ...receipt, status: 'failed' }, 'unused', renewal);
        assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, proof.payment);
        await assert.rejects(applyLocalPaymentChange(db, adapter, receipt, 'unused', before), /waiting for its renewal boundary/);
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...receipt, planChangeOperationId: undefined }, 'unused', renewal), /full paid plan change/);
        await assert.rejects(applyLocalPaymentChange(db, adapter, { ...receipt, netMinor: 10000 }, 'unused', renewal), /amount or offer/);
        for (const invalid of [{ endsAt: '2025-03-28T12:00:00Z' }, { prorationFactor: '0.5' }, { prorationFactor: undefined }]) {
            await assert.rejects(applyLocalPaymentChange(db, adapter, { ...receipt, servicePeriods: [{ ...service, ...invalid }] }, 'unused', renewal),
                /full paid plan change/);
        }
        assert.equal(memory.user().planKey, 'standard');
        await applyLocalPaymentChange(db, adapter, receipt, 'unused', renewal);
        await applyLocalPaymentChange(db, adapter, receipt, 'unused', renewal);
        const applied = memory.user().localBilling!;
        assert.equal(applied.terms.interval, 'year');
        assert.equal(applied.paidThrough?.end.toISOString(), annualEnd);
        assert.deepEqual(applied.planChange?.appliedPayment, receipt.payment);
        assert.deepEqual(localUsageWindow(applied, before), priorWindow);
        assert.equal(localUsageWindow(applied, renewal)?.end.toISOString(), '2025-03-28T12:00:00.000Z');
        assert.equal(applied.allowance.transcriptionSeconds, 7200);
        assert.equal(memory.user().transcriptionUsed, 900);
    });
}

test('a paid source renewal cancels the unsuccessful scheduled annual change with no allowance switch', async () => {
    const { memory, db } = fixture();
    await applyPurchasedBilling(proof, db);
    const account = memory.user().localBilling!;
    const sourceRenewal = localUsageWindow(account, proof.periodEnd)!;
    const target = { ...terms, planKey: 'annual-pro', catalogVersion: 'annual-pro-v1', interval: 'year' as const,
        offer: externalReference(scope, 'offer', 'annual-pro'), price: { currency: 'USD', amountMinor: 20000 },
        allowance: { storageBytes: 5000, transcriptionSeconds: 7200 } };
    account.planChange = { id: 'annual-declined', state: 'scheduled', target, sourceVersion: account.terms.catalogVersion,
        effectiveAt: proof.periodEnd, expiresAt: proof.periodStart, retainedStorageBytes: 0, storageOverageConsent: false, remoteChangeId: 'remote-annual' };
    const renewal: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'source-renewal'), customer, kind: 'renewal', status: 'succeeded', reversals: 'none',
        total: terms.price, netMinor: terms.price.amountMinor, products: [{ offer: terms.offer, quantity: 1 }],
        servicePeriods: [{ subscription, startsAt: sourceRenewal.start.toISOString(), endsAt: sourceRenewal.end.toISOString(), prorationFactor: '1' }],
    };
    const unavailable = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, startCheckout: unavailable, retrieveCheckout: unavailable,
        retrievePayment: unavailable, verifyWebhook: unavailable, recurring: { cancelAtPeriodEnd: unavailable, retrieve: async () => ({
            subscription, customer, offer: terms.offer, interval: 'month', status: 'active', cancelAtPeriodEnd: false, nextBillingAt: sourceRenewal.end.toISOString(),
        }) } };
    await applyLocalPaymentChange(db, adapter, renewal, 'unused', proof.periodEnd);
    const applied = memory.user().localBilling!;
    assert.equal(applied.planChange?.state, 'canceled');
    assert.equal(applied.terms.interval, 'month');
    assert.deepEqual(applied.allowance, terms.allowance);
    assert.deepEqual(applied.paidThrough?.payment, renewal.payment);
    assert.equal(applied.usageAnchorAt, undefined);
});
