import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { MongoClient } from 'mongodb';
import { utcMonthBoundary } from '@/lib/billing/calendar';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { localServiceCovers, type LocalBillingAccount } from '@/lib/billing/local-account';
import { localUsageWindow } from '@/lib/billing/local-usage';
import {
    externalReference, type CheckoutRequest, type ExternalReference, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot,
} from '@/lib/billing/providers/contract';
import { getProviderPurchaseForOwner, providerPurchaseReceiptId, reconcileProviderPurchase, type VerifiedProviderPurchase } from '@/lib/billing/purchases';
import type { User } from '@/lib/db/types';
import { userFixture } from '@/lib/stripe/test-support';
import { getBillingAccount } from './account-ledger';
import type { ConfiguredDodoRuntime } from './dodo-config';
import { applyLocalPaymentChange, applyPurchasedBilling } from './fulfillment';
import { processLocalBillingRecovery } from './local-billing-recovery';
import { readReplacementSubscription, startDodoReplacementCheckout, verifyReplacementSource } from './replacement-subscription';

const scope = { provider: 'dodo', merchantAccount: 'fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer');
const oldSubscription = externalReference(scope, 'subscription', 'ended-source');
const newSubscription = externalReference(scope, 'subscription', 'new-subscription');
const oldPayment = externalReference(scope, 'payment', 'already-paid');
const newPayment = externalReference(scope, 'payment', 'newly-paid');
const checkout = externalReference(scope, 'checkout', 'saved-checkout');
const prior = new Date(Date.now() - 60 * 60_000);
const paidUntil = new Date(Date.UTC(prior.getUTCFullYear(), prior.getUTCMonth(), 1));
const paidFrom = utcMonthBoundary(paidUntil, -1);
const newStart = new Date(Date.now() - 1_000);
const newEnd = utcMonthBoundary(newStart, 1);
const price = { currency: 'USD', amountMinor: 1000 };
const origin = 'https://app.example.test/settings?tab=billing';
const urls = { success: origin, cancel: origin };
const catalog = prepareOfferPublication({
    offers: [{ description: '', features: [], storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
        key: 'standard', name: 'Standard', interval: 'month', amountMinor: price.amountMinor, storageBytes: 2048, weightedSeconds: 3600 }],
    bindings: [{ key: 'standard', productId: 'standard-product' }],
}, scope);
const version = catalog.offers[0].catalogVersion;
const offer = externalReference(scope, 'offer', 'standard-product');
const existingService = { subscription: oldSubscription, startsAt: paidFrom.toISOString(), endsAt: paidUntil.toISOString(), prorationFactor: '1' };
const replacementService = { subscription: newSubscription, startsAt: newStart.toISOString(), endsAt: newEnd.toISOString(), prorationFactor: '1' };
const firstPayment: PaymentSnapshot = { payment: oldPayment, customer, status: 'succeeded', kind: 'subscription_start', total: price,
    netMinor: price.amountMinor, invoiceReference: 'source-invoice', products: [], servicePeriods: [existingService], reversals: 'none' };

function fixture() {
    const source: LocalBillingAccount = {
        version: 1, contractId: 'original-contract', source: 'subscription', state: 'active', offer, terms: catalog.offers[0],
        tariffs: catalog.offers[0].tariffs, allowance: catalog.offers[0].allowance, activatedAt: paidFrom,
        customer, subscription: oldSubscription, initialPayment: oldPayment, paidThrough: { start: paidFrom, end: paidUntil, payment: oldPayment },
    };
    const starts: CheckoutRequest[] = [];
    const history = new Map<string, PaymentSnapshot>([[oldPayment.id, firstPayment]]);
    const terminal: SubscriptionSnapshot = { subscription: oldSubscription, customer, offer, status: 'ended', terminalForReplacement: true,
        cancelAtPeriodEnd: false, interval: 'month', nextBillingAt: paidUntil.toISOString() };
    const state: { source: SubscriptionSnapshot; checkoutPayment?: ExternalReference<'payment'>; closed?: boolean; voided?: boolean;
        crowded?: boolean; replacementCancellationReads: boolean[] } = { source: terminal, replacementCancellationReads: [] };
    const pending: PaymentSnapshot = { payment: newPayment, customer, checkout, status: 'succeeded', kind: 'subscription_start', total: price,
        netMinor: price.amountMinor, products: [], servicePeriods: [replacementService], reversals: 'none' };
    const unexpected = async () => { throw new Error('Unexpected provider operation'); };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: async request => {
            starts.push(request);
            pending.correlation = { purpose: request.purpose, operationId: request.operationId };
            return { checkout, redirectUrl: 'https://checkout.example.test/private' };
        },
        retrieveCheckout: async () => ({ checkout, payment: state.checkoutPayment, status: state.checkoutPayment ? pending.status : 'pending',
            ...(state.closed ? { closedWithoutPayment: true } : {}) }),
        retrievePayment: async ref => ref.id === newPayment.id ? pending : history.get(ref.id)!,
        verifyWebhook: unexpected,
        recurring: {
            retrieve: async ref => ref.id === oldSubscription.id ? state.source : { ...terminal, subscription: newSubscription,
                terminalForReplacement: undefined, status: 'active', nextBillingAt: newEnd.toISOString(),
                cancelAtPeriodEnd: state.replacementCancellationReads.shift() ?? false },
            cancelAtPeriodEnd: unexpected,
            verifyVoidedRenewal: async () => Boolean(state.voided),
        },
        paymentHistory: { list: async input => {
            assert.deepEqual(input.subscription, oldSubscription);
            assert.deepEqual(input.customer, customer);
            assert.equal(input.status, undefined);
            return { payments: [...history.values()].map(payment => payment.payment), ...(state.crowded ? { nextPage: (input.page ?? 0) + 1 } : {}) };
        } },
    };
    return { adapter, state, terminal, pending, source, starts, history };
}

test('terminal proof rejects recoverable contracts, pending attempts, missing receipts and unaccounted renewal debt', async () => {
    const { adapter, state, terminal, source, history } = fixture();
    assert.equal(await verifyReplacementSource(adapter, source), true);
    for (const status of ['active', 'paused', 'payment_due', 'pending', 'unknown'] as const) {
        state.source = { ...terminal, status };
        assert.equal(await verifyReplacementSource(adapter, source), false);
    }
    state.source = { ...terminal, nextBillingAt: newEnd.toISOString() };
    assert.equal(await verifyReplacementSource(adapter, source), false);
    state.source = terminal;
    const attempt = externalReference(scope, 'payment', 'abandoned-renewal');
    const failed: PaymentSnapshot = { payment: attempt, customer, subscription: oldSubscription,
        status: 'failed', kind: 'renewal', total: price, invoiceReference: 'next-invoice', products: [], servicePeriods: [], reversals: 'none' };
    history.set(attempt.id, { ...failed, status: 'pending' });
    assert.equal(await verifyReplacementSource(adapter, source), false);
    history.set(attempt.id, failed);
    assert.equal(await verifyReplacementSource(adapter, source), false);
    state.voided = true;
    assert.equal(await verifyReplacementSource(adapter, source), true);
    state.voided = false;
    history.set(attempt.id, { ...failed, invoiceReference: firstPayment.invoiceReference });
    assert.equal(await verifyReplacementSource(adapter, source), true);
    history.delete(oldPayment.id);
    assert.equal(await verifyReplacementSource(adapter, source), false);
});

test('Mongo replacement after a verified early refund preserves usage, wallet and old payment history', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async t => {
    const billing = process.env.NEXT_PUBLIC_ENABLE_BILLING;
    process.env.NEXT_PUBLIC_ENABLE_BILLING = 'true';
    t.after(() => { if (billing === undefined) delete process.env.NEXT_PUBLIC_ENABLE_BILLING; else process.env.NEXT_PUBLIC_ENABLE_BILLING = billing; });
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 10_000 });
    const db = client.db(`replacement_${randomUUID().replaceAll('-', '').slice(0, 24)}`);
    try {
        const { adapter, state, terminal, pending, source, starts, history } = fixture();
        const publication = await publishOfferCatalog(db, catalog, null, 'fixture-operator', async () => {});
        const target = findPublishedOffer(publication, 'standard', version);
        const ledger = getBillingAccount({});
        ledger.prepaidFundedMicros = 5_000_000;
        ledger.prepaidSpentMicros = 1_000_000;
        ledger.prepaidReservedMicros = 10_000;
        ledger.fundingLots.deposit = { id: 'deposit', kind: 'prepaid', createdAt: paidFrom, source: 'dodo', reference: 'wallet-topup',
            amountMicros: 5_000_000, creditedMicros: 0, spentMicros: 1_000_000 };
        const user = userFixture({ localBilling: { ...source, cancelAtPeriodEnd: true }, planKey: 'standard', billingProviderSelection: 'dodo', billingAccount: ledger,
            billingEntitlement: { source: 'subscription', grantedAt: paidFrom, reference: source.contractId }, transcriptionUsed: 431,
            storageUsed: 1024, billingSettings: { allowOverage: true },
            localAutomaticTopup: { enabled: true, revision: 2, thresholdMinor: 100, amountMinor: 500, dailyCapMinor: 1000, monthlyCapMinor: 3000 } });
        const users = db.collection<User>('users');
        await users.insertOne(user);
        await db.collection('billing_provider_purchases').insertOne({ subject: user.authSubject, status: 'paid', activeSlot: 'occupied-base-slot' });
        const runtime: ConfiguredDodoRuntime = { scope, adapter, publication, collectionEnabled: true, collectionStatus: 'ready', planChangesEnabled: true, portalEnabled: false };
        const latest = async () => (await users.findOne({ _id: user._id }))!;
        const start = () => startDodoReplacementCheckout(db, runtime, user.authSubject, target.planKey, target.catalogVersion, urls);
        const future = externalReference(scope, 'payment', 'captured-early-then-returned');
        const refund = externalReference(scope, 'refund', 'full-early-return');
        const window = localUsageWindow(source, paidUntil)!;
        const before = new Date(+paidUntil - 86_400_000);
        let original: PaymentSnapshot = { ...firstPayment, payment: future, kind: 'renewal', subscription: oldSubscription,
            invoiceReference: 'exact-early-invoice', servicePeriods: [{ subscription: oldSubscription, startsAt: window.start.toISOString(),
                endsAt: window.end.toISOString(), prorationFactor: '1' }],
        };
        const getListedPayment = adapter.retrievePayment;
        adapter.retrievePayment = async ref => ref.id === future.id ? original : getListedPayment(ref);
        state.source = { ...terminal, status: 'active', cancelAtPeriodEnd: true };
        await applyLocalPaymentChange(db, adapter, original, 'unused', before);
        assert.ok(localServiceCovers((await latest()).localBilling!, before));
        state.source = terminal;
        await assert.rejects(start(), /outstanding payment/);
        const remove = async () => assert.fail('New recovery cannot delete recordings');
        assert.equal((await processLocalBillingRecovery(db, [adapter], 10, remove)).deferred, 1);

        original = { ...original, reversals: 'full', reversalDetails: [{ reference: refund, status: 'reversed', full: true, amount: price }] };
        await applyLocalPaymentChange(db, adapter, original, 'unused', before);
        const returned = (await latest()).localBilling!;
        assert.equal(returned.pendingRenewal?.adverse, 'refunded');
        assert.deepEqual(returned.paidThrough, source.paidThrough);
        assert.equal(history.has(future.id), false);
        assert.equal((await processLocalBillingRecovery(db, [adapter], 10, remove)).started, 1);
        assert.equal((await latest()).billingRecovery?.localReason, 'contract_ended');
        assert.deepEqual((await latest()).billingAccount, ledger);

        const attempts = Promise.allSettled([start(), start()]);
        const settled = await attempts;
        const ready = settled.find(result => result.status === 'fulfilled');
        assert.ok(ready);
        const started = ready.value;
        assert.equal(started.status, 'checkout_ready');
        assert.deepEqual(await start(), started);
        assert.equal(starts.length, 1);
        assert.deepEqual(starts[0].customer, customer);
        assert.equal(new URL(starts[0].returnUrl).searchParams.get('paymentOperation'), started.operationId);
        assert.equal((await getProviderPurchaseForOwner(user.authSubject, started.operationId, db))?.status.url, undefined);
        assert.equal((await readReplacementSubscription(db, await latest(), runtime))?.purchase?.url, started.url);
        state.closed = true;
        assert.equal((await readReplacementSubscription(db, await latest(), runtime))?.purchase?.url, undefined);
        state.closed = false;
        state.source = { ...terminal, status: 'payment_due' };
        assert.equal((await readReplacementSubscription(db, await latest(), runtime))?.purchase?.url, undefined);
        state.source = terminal;
        state.checkoutPayment = newPayment;
        const deps = { db, adapter, fulfill: (proof: VerifiedProviderPurchase) => applyPurchasedBilling(proof, db, adapter) };
        const reconcile = () => reconcileProviderPurchase(user.authSubject, started.operationId, deps);
        pending.status = 'pending';
        assert.equal((await reconcile())?.status, 'pending');
        assert.equal((await latest()).localBilling?.contractId, source.contractId);
        state.replacementCancellationReads = [false, true];
        pending.status = 'succeeded';
        assert.equal((await reconcile())?.status, 'paid');
        assert.equal((await reconcile())?.status, 'paid');
        const active = await latest();
        assert.deepEqual(active.localBilling?.subscription, newSubscription);
        assert.equal(active.localBilling?.contractId, started.operationId);
        assert.equal(active.localBilling?.cancelAtPeriodEnd, true);
        assert.deepEqual(active.localBilling?.paidThrough, { start: newStart, end: newEnd, payment: newPayment });
        assert.equal(localServiceCovers(active.localBilling!, newStart), true);
        assert.equal(localServiceCovers(active.localBilling!, newEnd), false);
        assert.deepEqual(state.replacementCancellationReads, []);
        assert.deepEqual(active.billingAccount, ledger);
        assert.equal(active.transcriptionUsed, user.transcriptionUsed);
        assert.equal(active.storageUsed, user.storageUsed);
        assert.equal(active.billingSettings.allowOverage, true);
        assert.equal(active.localAutomaticTopup?.enabled, false);
        assert.equal(active.billingRecovery, undefined);
        const oldRows = db.collection<{ source: LocalBillingAccount }>('billing_replaced_subscriptions');
        assert.equal(await oldRows.countDocuments(), 1);
        const archived = (await oldRows.findOne({}))?.source;
        const refundedId = providerPurchaseReceiptId(future, 'subscription');
        assert.deepEqual(archived?.pendingRenewal, returned.pendingRenewal);
        assert.deepEqual(archived?.refundedEarlyRenewals?.[refundedId], returned.refundedEarlyRenewals?.[refundedId]);
        await assert.rejects(start(), /previous subscription must end/);
        const late: PaymentSnapshot = { ...firstPayment, payment: externalReference(scope, 'payment', 'late-old-renewal'),
            kind: 'renewal', servicePeriods: [{ ...replacementService, subscription: oldSubscription }], subscription: oldSubscription };
        history.set(late.payment.id, late);
        await applyLocalPaymentChange(db, adapter, late, 'fixture');
        await applyLocalPaymentChange(db, adapter, { ...late, reversals: 'full' }, 'fixture');
        assert.deepEqual((await latest()).localBilling, active.localBilling);
        assert.equal(await db.collection('billing_replaced_subscription_payments').countDocuments({ laterPayment: true, reversals: 'full' }), 1);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});

test('late conflicting old payment keeps paid replacement in review and closes only the new subscription', {
    skip: !process.env.VOSIFT_TEST_MONGODB_URI,
}, async () => {
    const client = new MongoClient(process.env.VOSIFT_TEST_MONGODB_URI!, { serverSelectionTimeoutMS: 10_000 });
    const db = client.db(`replacement_${randomUUID().replaceAll('-', '').slice(0, 24)}`);
    try {
        const { adapter, state, history, source } = fixture();
        const publication = await publishOfferCatalog(db, catalog, null, 'fixture-operator', async () => {});
        const user = userFixture({ localBilling: source, planKey: 'standard', billingProviderSelection: 'dodo',
            billingEntitlement: { source: 'subscription', grantedAt: paidFrom, reference: source.contractId } });
        const users = db.collection<User>('users');
        await users.insertOne(user);
        const runtime: ConfiguredDodoRuntime = { scope, adapter, publication, collectionEnabled: true, collectionStatus: 'ready', planChangesEnabled: true, portalEnabled: false };
        const ready = await startDodoReplacementCheckout(db, runtime, user.authSubject, 'standard', version, urls);
        state.checkoutPayment = newPayment;
        const unresolved = externalReference(scope, 'payment', 'outstanding-old');
        history.set(unresolved.id, { ...firstPayment, kind: 'renewal', status: 'pending', payment: unresolved, servicePeriods: [] });
        const deps = { db, adapter, fulfill: (proof: VerifiedProviderPurchase) => applyPurchasedBilling(proof, db, adapter) };
        const reconcile = () => reconcileProviderPurchase(user.authSubject, ready.operationId, deps);
        await assert.rejects(reconcile(), /previous subscription changed/);
        assert.deepEqual((await users.findOne({ _id: user._id }))?.localBilling, source);
        assert.deepEqual((await getProviderPurchaseForOwner(user.authSubject, ready.operationId, db))?.status,
            { status: 'needs_review', operationId: ready.operationId });
        const closures = db.collection('billing_local_contract_closures');
        assert.deepEqual((await closures.findOne({}))?.subscription, newSubscription);
        await users.deleteOne({ _id: user._id });
        await assert.rejects(reconcile(), /after account deletion/);
        assert.equal(await closures.countDocuments(), 1);
        assert.equal(await db.collection('billing_replaced_subscriptions').countDocuments(), 0);
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
