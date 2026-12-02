import assert from 'node:assert/strict';
import test from 'node:test';
import type { LocalBillingAccount } from '@/lib/billing/local-account';
import { externalReference, NATIVE_USAGE_EVENT_NAMES, PaymentProviderError, type NativeUsageEventName, type PaymentProviderAdapter, type PaymentSnapshot, type SubscriptionSnapshot } from '@/lib/billing/providers/contract';
import { clone, contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { reconcileLifetimeMetering, reconcileLifetimeMeteringPayment, startLifetimeMetering } from './lifetime-metering';
import { METERED_USAGE_EVENTS, recordMeteredUsage } from './metered-usage-events';

const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const now = Date.now(), day = 86_400_000;
const start = new Date(now - 31 * day), boundary = new Date(now - day), end = new Date(now + 29 * day);
const subscription = externalReference(scope, 'subscription', 'usage-subscription');
const usageOffer = externalReference(scope, 'offer', 'metered-zero-base');
const setup = { operationId: 'saved-operation', startedAt: start };
const usageMeters = { storage: { meterId: 'meter-storage', unitAmountDecimal: '0.005' },
    transcription: { meterId: 'meter-audio', unitAmountDecimal: '4' } };
const urls = { success: 'https://app.example.test/settings?tab=billing', cancel: 'https://app.example.test/settings?tab=billing' };
const paidWindow = { subscription, currentPeriodStart: start, currentPeriodEnd: boundary, status: 'active' } as const;

function lifetime(overrides: Partial<LocalBillingAccount> = {}) {
    const recurring = contractFixture();
    return contractFixture({ source: 'lifetime', subscription: undefined, paidThrough: undefined, lifetimeUsageOffer: usageOffer,
        terms: { ...recurring.terms, interval: 'lifetime', usageMeters }, activatedAt: start, ...overrides });
}

function fixture(account: LocalBillingAccount, extra: Partial<ReturnType<typeof userFixture>> = {}, collection = 'users') {
    const db = new MemoryBillingDatabase();
    const sums: { _id: { state: string; eventName: NativeUsageEventName }; quantity: number }[] = [];
    Object.assign(db.collection(METERED_USAGE_EVENTS), { aggregate: () => ({ toArray: async () => sums }) });
    const user = userFixture({ localBilling: account, ...extra });
    db.collection(collection).values.push(clone({ ...user }));
    const snapshot: SubscriptionSnapshot = { subscription, customer: account.customer, offer: usageOffer, status: 'active',
        cancelAtPeriodEnd: false, interval: 'month', currentPeriodStartsAt: boundary.toISOString(), nextBillingAt: end.toISOString() };
    const unavailable = async (): Promise<never> => { throw new Error('Unexpected provider call'); };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unavailable, retrieveCheckout: unavailable, retrievePayment: unavailable, verifyWebhook: unavailable,
        recurring: { retrieve: async () => snapshot, cancelAtPeriodEnd: unavailable, verifyMeteredSubscription: async () => null,
            findMeteredSubscription: async () => null },
    };
    return { db, adapter, snapshot, sums };
}

test('Lifetime setup is durable after a lost checkout and requires exact subscription correlation', async () => {
    const account = lifetime();
    const { db, adapter, snapshot } = fixture(account);
    let calls = 0;
    adapter.startCheckout = async input => {
        calls++;
        assert.deepEqual(input.offer, usageOffer);
        assert.deepEqual(input.price, { currency: 'USD', amountMinor: 0 });
        assert.equal(input.purpose, 'subscription');
        assert.equal(new URL(input.returnUrl).searchParams.get('lifetimeUsageSetup'), input.operationId);
        assert.equal(db.user().localBilling?.lifetimeUsageCheckout?.operationId, input.operationId);
        throw new PaymentProviderError('uncertain', 'Lost checkout response');
    };
    const connection = async () => ({ adapter, collectionEnabled: true });
    const pending = await startLifetimeMetering(db.asDb(), 'owner', urls, connection);
    assert.deepEqual(await startLifetimeMetering(db.asDb(), 'owner', urls, connection), pending);
    assert.equal(calls, 1);
    assert.equal(db.user().billingSettings.allowOverage, false);
    assert.equal(await reconcileLifetimeMetering(db.asDb(), adapter, subscription), true);
    assert.equal(db.user().localBilling?.lifetimeUsage, undefined);
    adapter.recurring!.verifyMeteredSubscription = async target => {
        assert.equal(target.operationId, pending.operationId);
        return snapshot;
    };
    assert.equal(await reconcileLifetimeMetering(db.asDb(), adapter, subscription), true);
    assert.deepEqual(db.user().localBilling?.lifetimeUsage?.subscription, subscription);
    assert.deepEqual(db.user().localBilling?.usageAnchorAt, boundary);
    assert.equal(db.user().localBilling?.lifetimeUsageCheckout, undefined);
    assert.equal(db.user().billingSettings.allowOverage, true);
});

test('a later period needs verified usage payment and matching customer evidence', async () => {
    const account = lifetime({ lifetimeUsage: paidWindow });
    const { db, adapter, sums } = fixture(account);
    assert.equal(await reconcileLifetimeMetering(db.asDb(), adapter, subscription), true);
    assert.equal(db.user().localBilling?.lifetimeUsage?.status, 'pending');
    const payment: PaymentSnapshot = {
        payment: externalReference(scope, 'payment', 'renewal'), customer: account.customer, subscription,
        kind: 'renewal', status: 'succeeded', reversals: 'none', total: { currency: 'USD', amountMinor: 50 }, products: [],
        servicePeriods: [{ subscription, startsAt: boundary.toISOString(), endsAt: end.toISOString() }],
    };
    adapter.recurring!.verifyMeteredRenewal = async target => {
        assert.equal(target.usageStartsAt, start.toISOString());
        assert.equal(target.usageEndsAt, boundary.toISOString());
        return { usageMinor: 50, quantities: { storage: 0, transcription: 8 } };
    };
    await assert.rejects(reconcileLifetimeMeteringPayment(db.asDb(), adapter, { ...payment, customer: externalReference(scope, 'customer', 'other') }), /owner mismatch/);
    await assert.rejects(reconcileLifetimeMeteringPayment(db.asDb(), adapter, payment), /matching provider and delivery evidence/);
    sums.push({ _id: { state: 'delivered', eventName: NATIVE_USAGE_EVENT_NAMES.transcription }, quantity: 8 });
    assert.equal(await reconcileLifetimeMeteringPayment(db.asDb(), adapter, payment), true);
    assert.equal(db.user().localBilling?.lifetimeUsage?.status, 'active');
    assert.deepEqual(db.user().localBilling?.lifetimeUsage?.currentPeriodEnd, end);
    assert.equal(await reconcileLifetimeMeteringPayment(db.asDb(), adapter, { ...payment, reversals: 'full' }), true);
    assert.equal(db.user().localBilling?.lifetimeUsage?.status, 'payment_due');
    adapter.retrievePayment = async () => ({ ...payment, reversals: 'full' });
    await reconcileLifetimeMetering(db.asDb(), adapter, subscription);
    assert.equal(db.user().localBilling?.lifetimeUsage?.status, 'payment_due');
});

test('a zero-base window advances with exact provider zero and no local usage', async () => {
    const account = lifetime({ lifetimeUsage: paidWindow });
    const clean = fixture(account);
    clean.adapter.recurring!.verifyZeroMeteredRenewal = async () => clean.snapshot;
    await reconcileLifetimeMetering(clean.db.asDb(), clean.adapter, subscription);
    assert.deepEqual(clean.db.user().localBilling?.lifetimeUsage?.currentPeriodEnd, end);

    const local = { meteredUsageEvents: {}, revision: 1, version: 2, prepaidFundedMicros: 0, prepaidSpentMicros: 0, prepaidReservedMicros: 0,
        recognizedRevenueMicros: 0, receipts: {}, fundingLots: {} } as const;
    recordMeteredUsage(local, { subject: 'owner', contractId: account.contractId, customer: account.customer },
        { sourceId: 'previous-usage', kind: 'transcription', quantity: 1, occurredAt: start });
    const occupied = fixture(account, { billingAccount: local });
    occupied.adapter.recurring!.verifyZeroMeteredRenewal = async () => { throw new Error('Local usage must be verified as paid.'); };
    await reconcileLifetimeMetering(occupied.db.asDb(), occupied.adapter, subscription);
    assert.equal(occupied.db.user().localBilling?.lifetimeUsage?.status, 'pending');
    assert.deepEqual(occupied.db.user().localBilling?.lifetimeUsage?.currentPeriodEnd, boundary);
});

test('a verified setup discovered after erasure is retained for closure and grants no consent', async () => {
    const account = lifetime({ lifetimeUsageCheckout: setup });
    const { db, adapter, snapshot } = fixture(account, {}, 'billing_deleted_accounts');
    adapter.recurring!.verifyMeteredSubscription = async () => snapshot;
    await reconcileLifetimeMetering(db.asDb(), adapter, subscription);
    const row = await db.collection('billing_deleted_accounts').findOne({ authSubject: 'owner' });
    assert.equal((row?.billingSettings as { allowOverage: boolean } | undefined)?.allowOverage, false);
    assert.equal(db.collection('billing_local_contract_closures').values.length, 1);
});
