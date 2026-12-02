import assert from 'node:assert/strict';
import test from 'node:test';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { MICROS_PER_CENT } from '@/lib/billing/catalog';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { createPostpaidUsage } from '@/lib/billing/postpaid-usage';
import { reconcileProviderPaymentSnapshot, startProviderPurchase } from '@/lib/billing/purchases';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { getBillingAccount } from './account-ledger';
import { applyPurchasedBilling } from './fulfillment';
import { capturePostpaidStorageOpening, openLocalBillingPeriod, reserveLocalUploadUsage } from './local-usage-ledger';
import { reconcilePostpaidAuthorization } from './postpaid-lifetime';

const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const offer = externalReference(scope, 'offer', 'monthly-plan');
const customer = externalReference(scope, 'customer', 'customer');
const authorization = externalReference(scope, 'authorization', 'saved-card');
const checkout = externalReference(scope, 'checkout', 'checkout');
const payment = externalReference(scope, 'payment', 'initial-payment');
const unavailable = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };

const draft = {
    offers: [{ key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000,
        storageBytes: 0, weightedSeconds: 30, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true }],
    bindings: [{ key: 'standard', productId: offer.id }],
};

test('paid postpaid checkout recovers a lost response and activates one locally scheduled base term', async () => {
    const subject = 'postpaid-trial';
    const start = new Date();
    const fixture = userFixture({ authSubject: subject, localBilling: undefined, planKey: 'free-trial',
        billingEntitlement: { source: 'trial', grantedAt: start } });
    const memory = new MemoryBillingDatabase();
    Object.assign(memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    await memory.collection('users').insertOne({ ...fixture });
    const db = memory.asDb();
    const { offers: [commercial] } = prepareOfferPublication(draft, scope);
    const terms = { ...commercial, offer };
    const operationId = 'postpaid-checkout';
    let calls = 0;
    const settled: PaymentSnapshot = {
        payment, authorization, checkout, customer, status: 'succeeded', total: { currency: 'USD', amountMinor: 1060 },
        netMinor: 1000, taxMinor: 60, createdAt: start.toISOString(), reversals: 'none', kind: 'on_demand', products: [], servicePeriods: [],
        postpaidCorrelation: { operationId, purpose: 'setup' },
    };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unavailable, verifyWebhook: unavailable,
        retrieveCheckout: async () => ({ checkout, status: 'succeeded', payment }), retrievePayment: async () => settled,
        postpaid: {
            verifyOffer: unavailable, charge: unavailable, revokeAuthorization: unavailable, listAuthorizations: unavailable, listPayments: unavailable,
            async startCheckout(input) {
                calls++;
                assert.equal(input.mandateOnly, false);
                assert.equal(input.price.amountMinor, 1000);
                throw new PaymentProviderError('uncertain', 'Hosted response interrupted');
            },
            async retrieveAuthorization(reference) {
                assert.deepEqual(reference, authorization);
                return { authorization, customer, offer, operationId, createdAt: start.toISOString(), status: 'ready', hasPaymentMethod: true };
            },
        },
    };
    const started = await startProviderPurchase({ subject, terms, offerVersion: terms.catalogVersion, request: {
        purpose: 'subscription', interval: 'month', offer, operationId, customer: { email: 'fixture@example.com' }, price: terms.price,
        returnUrl: 'https://app.example.com/settings', cancelUrl: 'https://app.example.com/settings',
    } }, { db, adapter });
    assert.equal(started.status, 'needs_review');
    const deps = { db, adapter, fulfill: (proof: Parameters<typeof applyPurchasedBilling>[0]) => applyPurchasedBilling(proof, db, adapter) };
    assert.equal((await reconcileProviderPaymentSnapshot(settled, deps))?.status, 'paid');
    await reconcileProviderPaymentSnapshot(settled, deps);
    const user = await memory.collection('users').findOne({ authSubject: subject }) as unknown as typeof fixture;
    assert.equal(calls, 1);
    assert.equal(user.localBilling?.terms.postpaid, true);
    assert.equal(user.localBilling?.subscription, undefined);
    assert.deepEqual(user.localBilling?.paidThrough, { start, end: utcMonthBoundary(start, 1), payment });
    assert.equal(user.billingSettings.allowOverage, false);
    assert.deepEqual(user.billingAccount?.postpaidUsage?.authorization, authorization);
    assert.equal(user.billingAccount?.prepaidFundedMicros, 0);
});

test('Lifetime usage activation requires the exact mandate and does not alter ownership', async () => {
    const subject = 'lifetime-owner', operationId = 'lifetime-setup';
    const start = new Date(), memory = new MemoryBillingDatabase();
    const account = contractFixture({ source: 'lifetime', activatedAt: new Date(+start - 3000), initialPayment: payment,
        lifetimeUsageOffer: offer, customer, subscription: undefined, paidThrough: undefined,
        lifetimeUsageCheckout: { operationId, startedAt: start }, terms: { ...contractFixture().terms, interval: 'lifetime', postpaid: true } });
    const owner = userFixture({ authSubject: subject, localBilling: account });
    await memory.collection('users').insertOne({ ...owner });
    let matching = false;
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unavailable, verifyWebhook: unavailable, retrieveCheckout: unavailable, retrievePayment: unavailable,
        postpaid: { startCheckout: unavailable, verifyOffer: unavailable, listAuthorizations: unavailable, listPayments: unavailable,
            charge: unavailable, revokeAuthorization: unavailable, retrieveAuthorization: async () => ({ authorization, customer,
                offer: matching ? offer : externalReference(scope, 'offer', 'other'), operationId, createdAt: start.toISOString(),
                hasPaymentMethod: true, status: 'ready' }) },
    };
    await reconcilePostpaidAuthorization(memory.asDb(), adapter, authorization);
    assert.equal((await memory.collection('users').findOne({ authSubject: subject }))?.billingAccount, undefined);
    matching = true;
    await reconcilePostpaidAuthorization(memory.asDb(), adapter, authorization);
    await reconcilePostpaidAuthorization(memory.asDb(), adapter, authorization);
    const user = await memory.collection('users').findOne({ authSubject: subject }) as unknown as typeof owner;
    assert.equal(user.localBilling?.source, 'lifetime');
    assert.deepEqual(user.localBilling?.initialPayment, payment);
    assert.equal(user.localBilling?.lifetimeUsageCheckout, undefined);
    assert.equal(user.billingAccount?.postpaidUsage?.baseMinor, 0);
    assert.equal(user.billingSettings.allowOverage, true);
});

test('postpaid retained storage survives a full deletion before the window sample and blocks concurrent excess', async () => {
    const calendar = new Date('2026-02-28T10:00:00Z'), end = utcMonthBoundary(calendar, 1), subject = 'storage-owner';
    const { offers: [terms] } = prepareOfferPublication(draft, scope);
    const local = contractFixture({ activatedAt: calendar, customer, offer, terms, tariffs: terms.tariffs,
        allowance: terms.allowance, paidThrough: { start: calendar, end, payment }, subscription: undefined });
    const account = getBillingAccount({});
    account.postpaidUsage = createPostpaidUsage({ contractId: local.contractId, customer, offer, authorization, purchaseOperationId: 'setup',
        baseMinor: 1000, cycle: { start: calendar, end } });
    const originalBytes = 1024 ** 3;
    const user = userFixture({ authSubject: subject, localBilling: local, billingAccount: account, storageUsed: originalBytes,
        storagePeakPeriodEnd: null, billingSettings: { allowOverage: true } });
    capturePostpaidStorageOpening(account, user, calendar);
    user.storageUsed = 0;
    const period = openLocalBillingPeriod(account, user, calendar);
    assert.equal(period.storagePeakBytes, originalBytes);
    assert.equal(account.postpaidUsage.outstandingMicros, 1000 * MICROS_PER_CENT);
    assert.equal(account.postpaidStorageOpening, undefined);
    const db = new MemoryBillingDatabase();
    await db.collection('users').insertOne({ ...user });
    await reserveLocalUploadUsage(subject, 'replace-retained-bytes', originalBytes, calendar, db.asDb());
    await assert.rejects(reserveLocalUploadUsage(subject, 'beyond-peak', originalBytes, calendar, db.asDb()), /Extra usage is paused/);
    const saved = await db.collection('users').findOne({ authSubject: subject }) as unknown as typeof user;
    assert.equal(saved.billingAccount?.postpaidUsage?.reservedMicros, 0);
    assert.deepEqual(saved.uploadReservations, { 'replace-retained-bytes': originalBytes });
});
