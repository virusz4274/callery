import assert from 'node:assert/strict';
import test from 'node:test';
import { MongoServerError } from 'mongodb';
import { MemoryBillingDatabase } from '@/lib/stripe/test-support';
import { acceptProviderEvent, processProviderEvents } from './provider-events';
import {
    findActiveProviderPurchase, getProviderPurchaseStatus, providerPurchaseReceiptId, reconcilePendingProviderPurchases,
    reconcileProviderPayment, reconcileProviderPurchase, startProviderPurchase, type VerifiedProviderPurchase,
} from './purchases';
import { externalReference, PaymentProviderError, type CheckoutRequest, type PaymentProviderAdapter, type PaymentSnapshot, type ProviderEvent, type SubscriptionSnapshot } from './providers/contract';
import { createUsageTariffSnapshot } from './usage-tariff';
import type { LocalBillingOffer } from './local-account';

const scope = { provider: 'fixture', merchantAccount: 'merchant_demo', environment: 'test' as const };
const customer = externalReference(scope, 'customer', 'buyer-fixture');
const offer = externalReference(scope, 'offer', 'offer-fixture');
const checkout = externalReference(scope, 'checkout', 'checkout-fixture');
const payment = externalReference(scope, 'payment', 'payment-fixture');
const subscription = externalReference(scope, 'subscription', 'recurring-fixture');
const url = 'https://checkout.example.test/order';
const validDates = { startsAt: '2026-11-01T00:00:00.000Z', endsAt: '2026-12-01T00:00:00.000Z' };
const request: CheckoutRequest = {
    operationId: 'mock-operation', purpose: 'wallet_topup', price: { amountMinor: 500, currency: 'USD' }, offer,
    customer: { email: 'first@example.test', name: 'Synthetic' },
    returnUrl: 'https://app.example.test/settings', cancelUrl: 'https://app.example.test/settings',
};
const start = { subject: 'local-owner', offerVersion: 'published-1', request };
const paymentSnapshot: PaymentSnapshot = {
    payment, customer, checkout, kind: 'one_time', status: 'succeeded', total: { currency: 'USD', amountMinor: 550 },
    taxMinor: 50, netMinor: 500, reversals: 'none', products: [{ offer, quantity: 1 }], servicePeriods: [],
    correlation: { operationId: request.operationId, purpose: 'wallet_topup' },
};

function provider(overrides: Partial<PaymentProviderAdapter> = {}): PaymentProviderAdapter {
    return { scope, startCheckout: async () => ({ checkout, redirectUrl: url }),
        retrieveCheckout: async () => ({ checkout, payment, status: 'succeeded' }),
        retrievePayment: async () => paymentSnapshot,
        verifyWebhook: async () => ({ ...scope, eventId: 'fixture-event', occurredAt: validDates.startsAt, resource: payment }),
        ...overrides };
}

function database() {
    const memory = new MemoryBillingDatabase();
    for (const name of ['billing_provider_purchases', 'billing_provider_event_inbox']) {
        const rows = memory.collection(name);
        Object.assign(rows, { createIndexes: async () => [] });
        if (name === 'billing_provider_purchases') {
            const original = rows.insertOne.bind(rows);
            rows.insertOne = async row => {
                if (row.activeSlot && rows.values.some(value => value.activeSlot === row.activeSlot)) {
                    throw new MongoServerError({ code: 11000, message: 'active slot' });
                }
                return original(row);
            };
        }
    }
    return memory;
}

test('claims one checkout before sending, reuses a known redirect, and never persists customer contact', async () => {
    const memory = database(), db = memory.asDb();
    let calls = 0;
    let release!: () => void;
    const proceed = new Promise<void>(resolve => { release = resolve; });
    let submitted!: () => void;
    const sending = new Promise<void>(resolve => { submitted = resolve; });
    const adapter = provider({ startCheckout: async () => {
        calls++;
        assert.equal((await getProviderPurchaseStatus(start.subject, request.operationId, db))?.status, 'awaiting_provider');
        submitted();
        await proceed;
        return { checkout, redirectUrl: url };
    } });
    const first = startProviderPurchase(start, { db, adapter });
    await sending;
    assert.deepEqual(await startProviderPurchase({ ...start, request: { ...request, operationId: 'second-click' } }, { db, adapter }),
        { operationId: request.operationId, status: 'awaiting_provider' });
    release();
    assert.deepEqual(await first, { operationId: request.operationId, status: 'checkout_ready', url });
    assert.deepEqual(await startProviderPurchase(start, { db, adapter }), await first);
    assert.equal(calls, 1);
    assert.equal(await getProviderPurchaseStatus('different-owner', request.operationId, db), null);
    assert.equal(JSON.stringify(memory.collection('billing_provider_purchases').values).includes('first@example.test'), false);
});

test('holds the slot after a lost response without starting a replacement checkout', async () => {
    const db = database().asDb();
    let calls = 0;
    const adapter = provider({ startCheckout: async () => {
        calls++;
        throw new PaymentProviderError('uncertain', 'Lost provider response');
    } });
    const result = await startProviderPurchase(start, { db, adapter });
    assert.equal(result.status, 'needs_review');
    assert.deepEqual(await startProviderPurchase(start, { db, adapter }), result);
    assert.deepEqual(await startProviderPurchase({ ...start, request: { ...request, operationId: 'new-topup' } }, { db, adapter }), result);
    assert.deepEqual(await findActiveProviderPurchase(start.subject, 'wallet', db), result);
    assert.equal(calls, 1);
});

test('releases the purchase slot when preflight failed before sending checkout', async () => {
    const db = database().asDb();
    const adapter = provider({ startCheckout: async () => { throw new PaymentProviderError('preflight_failed', 'Product read unavailable'); } });
    assert.equal((await startProviderPurchase(start, { db, adapter })).status, 'failed');
    assert.equal(await findActiveProviderPurchase(start.subject, 'wallet', db), null);
    assert.equal((await startProviderPurchase({ ...start, request: { ...request, operationId: 'new-operation' } },
        { db, adapter: provider() })).status, 'checkout_ready');
});

test('recovers a lost checkout response by proving the payment and checkout reference each other', async () => {
    const db = database().asDb();
    const adapter = provider({
        startCheckout: async () => { throw new PaymentProviderError('uncertain', 'Lost provider response'); },
        paymentHistory: { list: async query => {
            assert.equal(query.operationId, request.operationId);
            return { payments: [payment] };
        } },
    });
    const receipts: VerifiedProviderPurchase[] = [];
    const deps = { db, adapter, fulfill: async (proof: VerifiedProviderPurchase) => { receipts.push(proof); } };
    assert.equal((await startProviderPurchase({ ...start, request: { ...request, customer } }, deps)).status, 'needs_review');
    const mismatch = provider({ retrievePayment: async () => ({ ...paymentSnapshot, customer: { ...customer, id: 'wrong' } }) });
    await assert.rejects(reconcileProviderPayment(payment, { ...deps, adapter: mismatch }), /does not match/);
    assert.equal((await reconcilePendingProviderPurchases(deps)).paid, 1);
    assert.equal((await getProviderPurchaseStatus(start.subject, request.operationId, db))?.status, 'paid');
    assert.equal(receipts.length, 1);
});

test('releases only an expired checkout with no payment ever observed', async () => {
    const expired = { checkout, status: 'canceled' as const, closedWithoutPayment: true as const };
    const fulfill = async () => { throw new Error('Unexpected fulfillment'); };
    const closedDb = database().asDb(), closed = { db: closedDb, fulfill, adapter: provider({ retrieveCheckout: async () => expired }) };
    await startProviderPurchase(start, closed);
    assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, closed))?.status, 'canceled');
    assert.equal(await findActiveProviderPurchase(start.subject, 'wallet', closedDb), null);

    const pendingDb = database().asDb(), statuses = [{ checkout, status: 'pending' as const, payment }, expired];
    const pending = { db: pendingDb, fulfill, adapter: provider({
        retrieveCheckout: async () => statuses.shift()!, retrievePayment: async () => ({ ...paymentSnapshot, status: 'pending' }),
    }) };
    await startProviderPurchase(start, pending);
    assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, pending))?.status, 'pending');
    assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, pending))?.status, 'pending');
    assert.equal((await findActiveProviderPurchase(start.subject, 'wallet', pendingDb))?.status, 'pending');
});

test('a failed or canceled checkout resumes its exact payment without a replacement and clears the link after payment', async () => {
    const customerActionUrl = 'https://checkout.example.test/pay/payment-fixture';
    for (const refused of ['failed', 'canceled'] as const) {
        const db = database().asDb();
        let status: PaymentSnapshot['status'] = refused;
        let submissions = 0;
        const receipts: VerifiedProviderPurchase[] = [];
        const adapter = provider({
            startCheckout: async () => { submissions++; return { checkout, redirectUrl: url }; },
            retrieveCheckout: async () => ({ checkout, payment, status }),
            retrievePayment: async () => ({ ...paymentSnapshot, status, customerActionUrl }),
        });
        const deps = { db, adapter, fulfill: async (proof: VerifiedProviderPurchase) => { receipts.push(proof); } };
        await startProviderPurchase(start, deps);
        const expected = { operationId: request.operationId, status: refused, url: customerActionUrl };
        assert.deepEqual(await reconcileProviderPurchase(start.subject, request.operationId, deps), expected);
        assert.deepEqual(await startProviderPurchase({ ...start, request: { ...request, operationId: 'another-click' } }, deps), expected);
        assert.deepEqual(await findActiveProviderPurchase(start.subject, 'wallet', db), expected);
        assert.equal(await getProviderPurchaseStatus('different-owner', request.operationId, db), null);
        assert.deepEqual(receipts, []);
        status = 'succeeded';
        assert.deepEqual(await reconcileProviderPayment(payment, deps), { operationId: request.operationId, status: 'paid' });
        assert.equal(submissions, 1);
        assert.equal(receipts.length, 1);
        assert.equal(await findActiveProviderPurchase(start.subject, 'wallet', db), null);
    }
});

test('withholds a consumed checkout URL or inconsistent payment offer and preserves the active slot', async () => {
    const candidates: Partial<PaymentSnapshot>[] = [
        { customerActionUrl: url + '?recover=true' },
        { customerActionUrl: 'http://checkout.example.test/next' },
        { customerActionUrl: 'https://checkout.example.test/next', netMinor: 700 },
        { customerActionUrl: 'https://checkout.example.test/next', products: [{ offer: { ...offer, id: 'unrelated' }, quantity: 1 }] },
        { customerActionUrl: undefined },
    ];
    for (const candidate of candidates) {
        const db = database().asDb();
        const adapter = provider({ retrievePayment: async () => ({ ...paymentSnapshot, status: 'failed', ...candidate }) });
        const deps = { db, adapter, fulfill: async () => { throw new Error('Unexpected fulfillment'); } };
        await startProviderPurchase(start, deps);
        const expected = { operationId: request.operationId, status: 'failed' };
        assert.deepEqual(await reconcileProviderPurchase(start.subject, request.operationId, deps), expected);
        assert.deepEqual(await findActiveProviderPurchase(start.subject, 'wallet', db), expected);
    }
});

test('a delayed failed payment read cannot replace a newer recovery link', async () => {
    const db = database().asDb();
    const nextPayment = externalReference(scope, 'payment', 'payment-next');
    const originalLink = 'https://checkout.example.test/pay/first';
    const newLink = 'https://checkout.example.test/pay/next';
    let activePayment = payment;
    let allowOldRead!: () => void;
    let beganOldRead!: () => void;
    const blocked = new Promise<void>(resolve => { allowOldRead = resolve; });
    const began = new Promise<void>(resolve => { beganOldRead = resolve; });
    const adapter = provider({
        retrieveCheckout: async () => ({ checkout, payment: activePayment, status: 'failed' }),
        retrievePayment: async ref => {
            if (ref.id === payment.id) {
                beganOldRead();
                await blocked;
                return { ...paymentSnapshot, status: 'failed', customerActionUrl: originalLink };
            }
            return { ...paymentSnapshot, payment: nextPayment, status: 'failed', customerActionUrl: newLink };
        },
    });
    const deps = { db, adapter, fulfill: async () => { throw new Error('Unexpected fulfillment'); } };
    await startProviderPurchase(start, deps);
    const old = reconcileProviderPurchase(start.subject, request.operationId, deps);
    await began;
    activePayment = nextPayment;
    const latest = await reconcileProviderPurchase(start.subject, request.operationId, deps);
    allowOldRead();
    assert.deepEqual(await old, latest);
    assert.equal(latest?.url, newLink);
});

test('poll and signed-event paths post a single receipt for the saved checkout', async () => {
    const db = database().asDb(), adapter = provider();
    const receipts: VerifiedProviderPurchase[] = [];
    const deps = { db, adapter, fulfill: async (proof: VerifiedProviderPurchase) => { receipts.push(proof); } };
    await startProviderPurchase(start, deps);
    await Promise.all([
        reconcileProviderPurchase(start.subject, request.operationId, deps),
        reconcileProviderPayment(payment, deps),
    ]);
    assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, deps))?.status, 'paid');
    assert.equal(await reconcileProviderPayment(payment, deps), null);
    assert.equal(await findActiveProviderPurchase(start.subject, 'wallet', db), null);
    assert.equal(receipts.length, 1);
    assert.equal(receipts[0].purpose, 'wallet_topup');
    assert.equal(receipts[0].amountMicros, 5_000_000);
    assert.equal(receipts[0].receiptId, providerPurchaseReceiptId(payment, 'wallet_topup'));
    assert.deepEqual(receipts[0].customer, customer);
});

test('withholds receipts after another customer or checkout appears', async () => {
    const db = database().asDb();
    const adapter = provider({ retrievePayment: async () => ({ ...paymentSnapshot, customer: { ...customer, id: 'second-buyer' } }) });
    await startProviderPurchase({ ...start, request: { ...request, customer } }, { db, adapter });
    const fulfill = async () => { throw new Error('Unexpected fulfillment'); };
    await assert.rejects(reconcileProviderPayment(payment, { db, adapter, fulfill }), /current payment does not match/);
    assert.deepEqual(await findActiveProviderPurchase(start.subject, 'wallet', db), { operationId: request.operationId, status: 'needs_review' });
});

test('the prepared payment claim retries fulfillment with the same stable receipt', async () => {
    const db = database().asDb(), adapter = provider();
    const receipts: string[] = [];
    const deps = { db, adapter, fulfill: async (proof: VerifiedProviderPurchase) => {
        receipts.push(proof.receiptId);
        if (receipts.length === 1) throw new Error('worker interrupted');
    } };
    await startProviderPurchase(start, deps);
    await assert.rejects(reconcileProviderPurchase(start.subject, request.operationId, deps), /worker interrupted/);
    assert.equal((await reconcilePendingProviderPurchases(deps)).paid, 1);
    assert.deepEqual(receipts, [providerPurchaseReceiptId(payment, 'wallet_topup'), providerPurchaseReceiptId(payment, 'wallet_topup')]);
});

function subscriptionTerms(interval: 'month' | 'year'): LocalBillingOffer {
    const tariff = { catalogVersion: start.offerVersion, usageTier: 'recurring' as const, currency: 'usd' as const };
    return {
        planKey: 'fixture-plan', catalogVersion: start.offerVersion, offer, price: request.price, interval,
        tariffs: {
            storage: createUsageTariffSnapshot({ ...tariff, kind: 'storage', quantityUnit: 'milliGiB', unitAmountDecimal: '1', minimumChargeMicros: 0 }),
            transcription: createUsageTariffSnapshot({ ...tariff, kind: 'transcription', quantityUnit: 'weighted_15s_block', unitAmountDecimal: '1', minimumChargeMicros: 0 }),
        },
        allowance: { storageBytes: 1024 * 1024 * 1024, transcriptionSeconds: 60 },
    };
}

test('subscription checkout grants its frozen terms and verifies service dates and scheduled cancellation', async () => {
    const db = database().asDb(), purpose = 'subscription';
    const terms = subscriptionTerms('month');
    const adapter = provider({
        retrievePayment: async () => ({
            ...paymentSnapshot, correlation: { operationId: request.operationId, purpose }, kind: 'subscription_start',
            products: [], servicePeriods: [{ subscription, ...validDates }],
        }),
        recurring: {
            retrieve: async () => ({ subscription, customer, offer, status: 'active', cancelAtPeriodEnd: true, nextBillingAt: validDates.endsAt }),
            cancelAtPeriodEnd: async () => { throw new Error('Unexpected cancellation'); },
        },
    });
    let verified: VerifiedProviderPurchase | undefined;
    const deps = { db, adapter, fulfill: async (proof: VerifiedProviderPurchase) => { verified = proof; } };
    await startProviderPurchase({ ...start, request: { ...request, purpose, interval: 'month' }, terms }, deps);
    assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, deps))?.status, 'paid');
    assert.equal(verified?.purpose, 'subscription');
    assert.equal(verified.periodStart.toISOString(), validDates.startsAt);
    assert.equal(verified.periodEnd.toISOString(), validDates.endsAt);
    assert.equal(verified.cancelAtPeriodEnd, true);
    assert.deepEqual(verified.terms, terms);
    const staleRequest: CheckoutRequest = { ...request, operationId: 'stale-new-purchase', purpose, interval: 'month' };
    assert.deepEqual(await startProviderPurchase({ ...start, request: staleRequest, terms }, deps),
        { operationId: request.operationId, status: 'paid' });
});

test('initial recurring checkout verifies exact calendar terms with separate tax, including delayed fulfillment', async t => {
    const cases = [
        { name: 'month-end crossing leap February', interval: 'month', startsAt: '2028-01-31T15:24:36.429Z', endsAt: '2028-02-29T15:24:36.429Z' },
        { name: 'annual leap-day anchor', interval: 'year', startsAt: '2028-02-29T17:23:54.000Z', endsAt: '2029-02-28T17:23:54.000Z' },
        { name: 'delayed initial payment reconciliation after one or more provider renewals', interval: 'month', ...validDates,
            currentStart: '2027-01-01T00:00:00.000Z', nextBilling: '2027-02-01T00:00:00.000Z' },
    ] as const;
    for (const sample of cases) await t.test(sample.name, async () => {
        const { interval, startsAt, endsAt } = sample;
        const saved = { ...start, request: { ...request, purpose: 'subscription' as const, interval }, terms: subscriptionTerms(interval) };
        const db = database().asDb();
        const adapter = provider({
            retrievePayment: async () => ({ ...paymentSnapshot, kind: 'subscription_start', subscription, products: [],
                correlation: { purpose: 'subscription', operationId: request.operationId },
                servicePeriods: [{ subscription, startsAt, endsAt, prorationFactor: '1.0' }] }),
            recurring: {
                retrieve: async () => ({ subscription, customer, offer, interval, status: 'active', cancelAtPeriodEnd: true,
                    currentPeriodStartsAt: 'currentStart' in sample ? sample.currentStart : startsAt,
                    nextBillingAt: 'nextBilling' in sample ? sample.nextBilling : endsAt }),
                cancelAtPeriodEnd: async () => { throw new Error('Unexpected cancellation'); },
            },
        });
        const observed: VerifiedProviderPurchase[] = [];
        let at = new Date(startsAt);
        const deps = { db, adapter, now: () => at, fulfill: async (proof: VerifiedProviderPurchase) => { observed.push(proof); } };
        assert.equal((await startProviderPurchase(saved, deps)).status, 'checkout_ready');
        if ('currentStart' in sample) at = new Date('2027-01-10T00:00:00.000Z');
        assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, deps))?.status, 'paid');
        assert.equal((await reconcileProviderPurchase(start.subject, request.operationId, deps))?.status, 'paid');
        const [proof] = observed;
        assert.equal(observed.length, 1);
        assert.equal(proof.purpose, 'subscription');
        assert.equal(proof.periodStart.toISOString(), startsAt);
        assert.equal(proof.periodEnd.toISOString(), endsAt);
        assert.equal(proof.cancelAtPeriodEnd, true);
        assert.deepEqual(proof.price, { currency: 'USD', amountMinor: 500 });
    });
});

test('initial recurring checkout sends unsupported dates, interval or original subscription evidence to review', async t => {
    const coverage: PaymentSnapshot['servicePeriods'][number] = { subscription, ...validDates };
    const contract: SubscriptionSnapshot = { subscription, customer, offer, interval: 'month', status: 'active', cancelAtPeriodEnd: false,
        currentPeriodStartsAt: validDates.startsAt, nextBillingAt: validDates.endsAt };
    const cases = [
        { name: 'one charge grants two months', service: { endsAt: '2027-01-01T00:00:00.000Z' }, remote: { nextBillingAt: '2027-01-01T00:00:00.000Z' } },
        { name: 'shorter service term', service: { endsAt: '2026-11-30T00:00:00.000Z' } },
        { name: 'fractional proration', service: { prorationFactor: '0.5' } },
        { name: 'different payment subscription', paymentSubscription: externalReference(scope, 'subscription', 'different') },
        { name: 'different recurring interval', remote: { interval: 'year' as const } },
        { name: 'provider boundary precedes paid end', remote: { nextBillingAt: '2026-11-30T00:00:00.000Z' } },
        { name: 'provider active period overlaps but was not the paid window after an interrupted first settlement',
            remote: { currentPeriodStartsAt: '2026-11-02T00:00:00.000Z' }, interrupted: true },
    ];
    for (const sample of cases) await t.test(sample.name, async () => {
        const db = database().asDb();
        const saved = { ...start, terms: subscriptionTerms('month'), request: { ...request, purpose: 'subscription' as const, interval: 'month' as const } };
        let remote = contract;
        const adapter = provider({
            retrievePayment: async () => ({ ...paymentSnapshot, kind: 'subscription_start', subscription: sample.paymentSubscription ?? subscription,
                products: [], correlation: { purpose: 'subscription', operationId: request.operationId }, servicePeriods: [{ ...coverage, ...sample.service }] }),
            recurring: { retrieve: async () => remote, cancelAtPeriodEnd: async () => assert.fail() },
        });
        const deps = { db, adapter, fulfill: async () => assert.fail('A conflicting initial payment cannot grant paid access') };
        await startProviderPurchase(saved, deps);
        if (sample.interrupted) {
            await assert.rejects(reconcileProviderPurchase(start.subject, request.operationId, {
                ...deps, fulfill: async () => { throw new Error('Interrupted fulfillment'); },
            }), /Interrupted fulfillment/);
        }
        remote = { ...contract, ...sample.remote };
        await assert.rejects(reconcileProviderPurchase(start.subject, request.operationId, deps), { code: 'invalid_request' });
        assert.equal((await getProviderPurchaseStatus(start.subject, request.operationId, db))?.status, 'needs_review');
    });
});

test('the inbox persists a signed event once and retries a failed reconciliation with a backoff', async () => {
    const db = database().asDb(), adapter = provider();
    let at = new Date(validDates.startsAt), processed = 0;
    const now = () => at;
    const event: ProviderEvent = { ...scope, eventId: 'fixture-event', occurredAt: validDates.startsAt, resource: payment };
    const data = { body: new Uint8Array(), headers: new Headers() };
    assert.deepEqual(await acceptProviderEvent(data, { db, adapter, now }), event);
    await acceptProviderEvent(data, { db, adapter, now });
    const deps = {
        db, resolveAdapter: () => adapter, now,
        reconcile: async (received: ProviderEvent) => {
            assert.deepEqual(received, event);
            if (++processed === 1) throw new Error('retry required');
        },
    };
    assert.deepEqual(await processProviderEvents(deps), { processed: 0, retried: 1, review: 0 });
    assert.deepEqual(await processProviderEvents(deps), { processed: 0, retried: 0, review: 0 });
    at = new Date(at.getTime() + 60_000);
    assert.deepEqual(await processProviderEvents(deps), { processed: 1, retried: 0, review: 0 });
    assert.equal(processed, 2);
});
