import test from 'node:test';
import assert from 'node:assert/strict';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference, PaymentProviderError, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { confirmRenewalRecovery, previewRenewalRecovery, publicRenewalRecovery, reconcileRenewalRecovery } from './renewal-recovery';
import { applyLocalPaymentChange } from './fulfillment';

const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'merchant_fixture' } as const;
const customer = externalReference(scope, 'customer', 'customer_fixture');
const subscription = externalReference(scope, 'subscription', 'subscription_fixture');
const invoice = externalReference(scope, 'invoice', 'invoice_fixture');
const offer = externalReference(scope, 'offer', 'product_fixture');
const previousPayment = externalReference(scope, 'payment', 'paid_fixture');
const failedPayment = externalReference(scope, 'payment', 'failed_fixture');
const retryPayment = externalReference(scope, 'payment', 'retry_fixture');
const principal = { currency: 'USD', amountMinor: 1000 };
const due = { currency: 'USD', amountMinor: 1080 };
const start = new Date('2026-10-01T00:00:00Z'), end = new Date('2026-11-01T00:00:00Z'), now = new Date('2026-11-10T00:00:00Z');
const targetEnd = '2026-12-01T00:00:00.000Z';
const draft = prepareOfferPublication({
    offers: [{ key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: principal.amountMinor,
        storageBytes: 1000, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25' }],
    bindings: [{ key: 'standard', productId: offer.id }],
}, scope).offers[0];

function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const user = userFixture({ planKey: 'standard', billingProviderSelection: 'dodo', localBilling: {
        version: 1, contractId: 'contract', source: 'subscription', state: 'active', customer, subscription, offer,
        initialPayment: previousPayment, terms: draft, tariffs: draft.tariffs, allowance: draft.allowance,
        activatedAt: start, paidThrough: { start, end, payment: previousPayment },
    } });
    memory.collection('users').values.push({ ...user });
    const unused = async () => { throw new Error('Unexpected provider call'); };
    const receipt: PaymentSnapshot = {
        payment: retryPayment, customer, invoiceReference: invoice.id, kind: 'renewal', status: 'succeeded',
        total: due, netMinor: principal.amountMinor, products: [{ offer, quantity: 1 }], reversals: 'none',
        servicePeriods: [{ subscription, startsAt: end.toISOString(), endsAt: targetEnd }],
    };
    let submitted = 0;
    let inspection: Awaited<ReturnType<NonNullable<PaymentProviderAdapter['renewalRecovery']>['inspect']>> = { paid: false, payments: [] };
    const adapter: PaymentProviderAdapter = {
        scope, startCheckout: unused, retrieveCheckout: unused, verifyWebhook: unused,
        retrievePayment: async () => receipt,
        recurring: { cancelAtPeriodEnd: unused, retrieve: async () => ({
            subscription, customer, offer, status: 'active', interval: 'month', cancelAtPeriodEnd: false, nextBillingAt: targetEnd,
        }) },
        renewalRecovery: {
            quote: async target => {
                assert.deepEqual(target, { customer, subscription, offer, startsAt: end.toISOString(), endsAt: targetEnd, interval: 'month', principal });
                return { state: 'ready', quote: { invoice, failedPayment, due, sendsUsed: 0 } };
            },
            retry: async (_target, quote) => {
                assert.equal(memory.user().localBilling?.renewalRecovery?.state, 'submitting');
                assert.deepEqual(quote, { invoice, failedPayment, due, sendsUsed: 0 });
                submitted++;
                throw new PaymentProviderError('uncertain', 'Response lost after submission');
            },
            inspect: async (_target, ref) => {
                assert.deepEqual(ref, invoice);
                return inspection;
            },
        },
    };
    return { memory, db, subject: user.authSubject, adapter, receipt, getSubmissions: () => submitted,
        observe: (update: typeof inspection) => { inspection = update; } };
}

test('confirms the exact saved renewal once and reconciles an unknown submission without another charge', async () => {
    const { memory, db, subject, adapter, receipt, observe, getSubmissions } = fixture();
    assert.deepEqual(publicRenewalRecovery(memory.user(), true, now), { state: 'available' });
    const quote = await previewRenewalRecovery(db, adapter, subject, now);
    assert.equal(quote.state, 'ready');
    assert.equal(quote.amountMinor, 1080);
    assert.doesNotMatch(JSON.stringify(quote), /invoice_fixture|failed_fixture|customer_fixture/);
    await assert.rejects(confirmRenewalRecovery(db, adapter, subject, 'another quotation', now), /Review the exact renewal/);
    const confirmations = await Promise.allSettled([
        confirmRenewalRecovery(db, adapter, subject, quote.id, now),
        confirmRenewalRecovery(db, adapter, subject, quote.id, now),
    ]);
    assert.ok(confirmations.some(result => result.status === 'fulfilled' && result.value.state === 'pending'));
    assert.deepEqual(await confirmRenewalRecovery(db, adapter, subject, quote.id, now), { state: 'pending' });
    assert.equal(getSubmissions(), 1);
    assert.deepEqual(publicRenewalRecovery(memory.user(), false, now), { state: 'pending' });
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, previousPayment);
    assert.deepEqual(await reconcileRenewalRecovery(db, adapter, memory.user(), now), { state: 'pending' });

    observe({ paid: true, payments: [{ ref: failedPayment, status: 'failed' }, { ref: retryPayment, status: 'succeeded' }] });
    const payment = adapter.retrievePayment;
    adapter.retrievePayment = async () => ({ ...receipt, invoiceReference: 'different_invoice' });
    assert.deepEqual(await reconcileRenewalRecovery(db, adapter, memory.user(), now), { state: 'pending' });
    await assert.rejects(applyLocalPaymentChange(db, adapter, { ...receipt, invoiceReference: 'different_invoice' }, 'unused', now), /confirmed overdue invoice/);
    adapter.retrievePayment = async () => ({ ...receipt, total: { currency: 'USD', amountMinor: 0 }, netMinor: 0 });
    assert.deepEqual(await reconcileRenewalRecovery(db, adapter, memory.user(), now), { state: 'pending' });
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, previousPayment);
    adapter.retrievePayment = payment;
    assert.deepEqual(await reconcileRenewalRecovery(db, adapter, memory.user(), now), { state: 'paid' });
    assert.deepEqual(memory.user().localBilling?.paidThrough?.payment, retryPayment);
    assert.equal(memory.user().localBilling?.paidThrough?.end.toISOString(), targetEnd);
    assert.equal(memory.user().billingAccount, undefined);
    assert.equal(getSubmissions(), 1);
});

test('does not quote paid periods, rejects stale confirmations, and respects provider automatic retry', async () => {
    const { memory, db, subject, adapter, getSubmissions } = fixture();
    assert.equal(publicRenewalRecovery(memory.user(), true, start), undefined);
    await assert.rejects(previewRenewalRecovery(db, adapter, subject, start), /no overdue renewal/);
    const quote = await previewRenewalRecovery(db, adapter, subject, now);
    assert.equal(quote.state, 'ready');
    await assert.rejects(confirmRenewalRecovery(db, adapter, subject, quote.id, new Date(quote.expiresAt)), /confirmation expired/);
    adapter.renewalRecovery!.quote = async () => ({ state: 'automatic', at: '2026-11-15T00:00:00Z' });
    assert.deepEqual(await previewRenewalRecovery(db, adapter, subject, now), { state: 'automatic', at: '2026-11-15T00:00:00Z' });
    assert.equal(memory.user().localBilling?.renewalRecovery, undefined);
    assert.equal(getSubmissions(), 0);
});

test('manual overdue collection waits for an already captured early renewal to reconcile', async () => {
    const { memory, db, subject, adapter } = fixture();
    const account = memory.user().localBilling!;
    account.pendingRenewal = { start: end, end: new Date(targetEnd), payment: retryPayment };
    assert.equal(publicRenewalRecovery(memory.user(), true, now), undefined);
    await assert.rejects(previewRenewalRecovery(db, adapter, subject, now), /no overdue renewal/);
    account.pendingRenewal.adverse = 'refunded';
    assert.equal((await previewRenewalRecovery(db, adapter, subject, now)).state, 'ready');
});

test('a known decline releases payment-method management while the invoice stays fenced', async () => {
    const { memory, db, subject, adapter, observe } = fixture();
    adapter.renewalRecovery!.retry = async () => retryPayment;
    const quote = await previewRenewalRecovery(db, adapter, subject, now);
    assert.equal(quote.state, 'ready');
    assert.deepEqual(await confirmRenewalRecovery(db, adapter, subject, quote.id, now), { state: 'pending' });
    observe({ paid: false, payments: [{ ref: failedPayment, status: 'failed' }, { ref: retryPayment, status: 'failed' }] });
    assert.deepEqual(await reconcileRenewalRecovery(db, adapter, memory.user(), now), { state: 'declined' });
    assert.deepEqual(publicRenewalRecovery(memory.user(), false, now), { state: 'declined' });
    assert.deepEqual(await confirmRenewalRecovery(db, adapter, subject, quote.id, now), { state: 'declined' });
});
