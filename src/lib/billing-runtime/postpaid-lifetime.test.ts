import assert from 'node:assert/strict';
import test from 'node:test';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot, type PostpaidAuthorizationSnapshot } from '@/lib/billing/providers/contract';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { sweepPostpaidLifetimeSetup } from './postpaid-lifetime';

const scope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const authorization = externalReference(scope, 'authorization', 'lifetime-mandate');
const checkout = externalReference(scope, 'checkout', 'lifetime-checkout');
const payment = externalReference(scope, 'payment', 'lifetime-payment');
const offer = externalReference(scope, 'offer', 'lifetime-usage');
const operationId = 'saved-authorization-setup';
const now = new Date('2026-11-02T12:00:00Z');
const startedAt = new Date('2026-11-01T10:00:00Z');
const originalUrl = 'https://test.checkout.dodopayments.com/session/lifetime-checkout';
const actionUrl = 'https://test.checkout.dodopayments.com/pay/lifetime-payment';
const unexpected = async (): Promise<never> => { throw new Error('Unexpected provider operation'); };

function fixture() {
    const base = contractFixture();
    const localBilling = contractFixture({ source: 'lifetime', paidThrough: undefined,
        lifetimeUsageOffer: offer, terms: { ...base.terms, interval: 'lifetime', postpaid: true },
        lifetimeUsageCheckout: { operationId, startedAt, confirmedStorageBytes: 100,
            usage: { storage: true, transcription: false, monthlyLimitMinor: 2000 }, nextCheckAt: startedAt, checkout, url: originalUrl } });
    const db = new MemoryBillingDatabase();
    db.collection('users').values.push({ ...userFixture({ localBilling }) });
    const snapshot: PaymentSnapshot = { payment, checkout, authorization, customer: localBilling.customer, status: 'failed',
        kind: 'authorization', total: { currency: 'USD', amountMinor: 0 }, netMinor: 0, taxMinor: 0, products: [],
        servicePeriods: [], reversals: 'none', postpaidCorrelation: { operationId, purpose: 'setup' }, postpaidSetupNoContinuation: true };
    const mandate: PostpaidAuthorizationSnapshot = { authorization, customer: localBilling.customer, offer, operationId,
        status: 'unavailable', terminal: true, hasPaymentMethod: false };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unexpected, verifyWebhook: unexpected, retrievePayment: async () => snapshot,
        retrieveCheckout: async () => ({ checkout, payment, status: 'failed', expiresAt: '2026-11-02T10:05:00Z' }),
        postpaid: { verifyOffer: unexpected, startCheckout: unexpected, charge: unexpected, revokeAuthorization: unexpected,
            listPayments: unexpected, listAuthorizations: async () => ({ authorizations: [authorization] }), retrieveAuthorization: async () => mandate },
    };
    return { db, adapter, snapshot, mandate, setup: () => db.user().localBilling?.lifetimeUsageCheckout };
}

test('a failed Lifetime setup releases only after the exact single-use checkout expires without a continuation', async () => {
    const { db, adapter, setup } = fixture();
    const early = new Date('2026-11-02T10:00:00Z');
    assert.deepEqual(await sweepPostpaidLifetimeSetup(db.asDb(), adapter, early), { checked: 1, failed: 0 });
    assert.equal(setup()?.operationId, operationId);
    assert.equal(setup()?.url, undefined);
    assert.deepEqual(await sweepPostpaidLifetimeSetup(db.asDb(), adapter, now), { checked: 1, failed: 0 });
    assert.equal(setup(), undefined);
    assert.equal(db.user().localBilling?.source, 'lifetime');
    assert.equal(db.user().billingAccount?.postpaidUsage, undefined);
});

test('a verified zero-amount continuation preserves the operation and replaces the consumed checkout link', async () => {
    const { db, adapter, setup, snapshot, mandate } = fixture();
    delete mandate.terminal;
    snapshot.status = 'action_required';
    snapshot.customerActionUrl = actionUrl;
    delete snapshot.postpaidSetupNoContinuation;
    adapter.retrieveCheckout = async () => ({ checkout, payment, status: 'action_required' });
    assert.deepEqual(await sweepPostpaidLifetimeSetup(db.asDb(), adapter, now), { checked: 1, failed: 0 });
    assert.equal(setup()?.operationId, operationId);
    assert.equal(setup()?.url, actionUrl);
    assert.equal(setup()?.reviewRequired, undefined);
});

test('an ambiguous or payable Lifetime setup stays fenced', async () => {
    for (const mode of ['wrong amount', 'another mandate', 'provider link unknown', 'not terminal'] as const) {
        const { db, adapter, setup, snapshot, mandate } = fixture();
        if (mode === 'wrong amount') snapshot.total.amountMinor = 1;
        if (mode === 'another mandate') snapshot.authorization = externalReference(scope, 'authorization', 'another');
        if (mode === 'provider link unknown') delete snapshot.postpaidSetupNoContinuation;
        if (mode === 'not terminal') delete mandate.terminal;
        await sweepPostpaidLifetimeSetup(db.asDb(), adapter, now);
        assert.equal(setup()?.operationId, operationId, mode);
        assert.equal(setup()?.url, undefined, mode);
        assert.equal(setup()?.reviewRequired, true, mode);
        assert.equal(db.user().billingAccount?.postpaidUsage, undefined, mode);
    }
});
