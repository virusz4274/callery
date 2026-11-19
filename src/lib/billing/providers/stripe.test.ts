import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { createStripeClient } from '@/lib/stripe';
import { confirmManualWalletPurchase } from '../confirmed-wallet-payment';
import { externalReference, type CheckoutRequest } from './contract';
import { createStripePaymentAdapter } from './stripe';

const config = {
    merchantAccount: 'acct_fixture', environment: 'test' as const, appOrigin: 'https://app.example.test',
    webhookSecret: 'whsec_synthetic_fixture',
};
const scope = { provider: 'stripe', merchantAccount: config.merchantAccount, environment: config.environment };
const checkout = externalReference(scope, 'checkout', 'cs_test_fixture');
const payment = externalReference(scope, 'payment', 'pi_fixture');
const customer = externalReference(scope, 'customer', 'cus_fixture');
const offer = externalReference(scope, 'offer', 'price_fixture');
const subscription = externalReference(scope, 'subscription', 'sub_fixture');
const chargedAt = 1_800_000_000;
const amount = { currency: 'USD', amountMinor: 500 };
const checkoutRequest: CheckoutRequest = {
    operationId: 'fixture-operation', purpose: 'wallet_topup', offer, customer, price: amount,
    returnUrl: 'https://app.example.test/return', cancelUrl: 'https://app.example.test/cancel',
};
const metadata = { callery_operation_id: checkoutRequest.operationId, callery_purpose: checkoutRequest.purpose };
const price = { id: offer.id, type: 'one_time', active: true, billing_scheme: 'per_unit', currency: 'usd', unit_amount: 500, livemode: false };
const intent = {
    id: payment.id, customer: customer.id, livemode: false, status: 'succeeded', currency: 'usd', amount_received: 560, created: chargedAt,
    metadata, latest_charge: { id: 'ch_fixture', livemode: false, payment_intent: payment.id, customer: customer.id,
        captured: true, paid: true, currency: 'usd', amount_captured: 560, amount_refunded: 0, disputed: false, refunded: false },
};
const completed = {
    id: checkout.id, livemode: false, customer: customer.id, payment_intent: payment.id, mode: 'payment',
    status: 'complete', payment_status: 'paid', currency: 'usd', amount_total: 560, expires_at: chargedAt,
    total_details: { amount_tax: 60, amount_shipping: 0 }, metadata, client_reference_id: checkoutRequest.operationId,
    url: 'https://checkout.stripe.com/c/pay/cs_test_fixture',
};
const contract = {
    id: subscription.id, customer: customer.id, livemode: false, status: 'active', cancel_at_period_end: false,
    items: { has_more: false, data: [{ quantity: 1, price: { ...price, recurring: { usage_type: 'licensed', interval: 'month', interval_count: 1 } },
        current_period_start: chargedAt - 31 * 86_400, current_period_end: chargedAt }] },
};
const list = <T>(...data: T[]) => ({ data, has_more: false });
const account = { retrieve: async (_ownAccount: null) => ({ id: config.merchantAccount }) };
const mock = (overrides: object = {}) => ({
    accounts: account,
    paymentIntents: { retrieve: async () => intent },
    checkout: { sessions: {
        list: async () => list(completed), listLineItems: async () => list({ quantity: 1, price }), retrieve: async () => completed,
    } },
    refunds: { list: async () => list() }, disputes: { list: async () => list() },
    ...overrides,
}) as unknown as Stripe;

test('rejects the wrong Stripe account and the wrong object environment', async () => {
    await assert.rejects(createStripePaymentAdapter({ ...config, merchantAccount: 'acct_elsewhere' }, { stripe: mock() }), { code: 'invalid_request' });
    const stripe = mock({ paymentIntents: { retrieve: async () => ({ ...intent, livemode: true }) } });
    const adapter = await createStripePaymentAdapter(config, { stripe });
    await assert.rejects(adapter.retrievePayment(payment), { code: 'invalid_response' });
    await assert.rejects(adapter.retrievePayment({ ...payment, merchantAccount: 'acct_elsewhere' }), { code: 'invalid_request' });
    await assert.rejects(adapter.startCheckout(checkoutRequest), { code: 'unsupported' });
});

test('normalizes a directly linked Stripe checkout and a captured one-time wallet payment', async () => {
    const adapter = await createStripePaymentAdapter(config, { stripe: mock() });
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'succeeded', expiresAt: new Date(chargedAt * 1000).toISOString() });
    const evidence = await adapter.retrievePayment(payment);
    assert.equal(evidence.status, 'succeeded');
    assert.deepEqual(evidence.total, { currency: 'USD', amountMinor: 560 });
    assert.equal(evidence.netMinor, 500);
    assert.equal(confirmManualWalletPurchase({
        operationId: checkoutRequest.operationId, checkout, customer, offer, credit: amount,
    }, evidence).amountMicros, 5_000_000);
});

test('submits an opt-in, fixed Stripe Checkout with a durable idempotency key and matching metadata', async () => {
    const writes: Array<{ params: Stripe.Checkout.SessionCreateParams; options: Stripe.RequestOptions }> = [];
    const stripe = mock({ prices: { retrieve: async () => price }, checkout: { sessions: {
        create: async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
            writes.push({ params, options });
            return completed;
        },
    } } });
    const adapter = await createStripePaymentAdapter({ ...config, allowNewCheckout: true }, { stripe });
    assert.deepEqual(await adapter.startCheckout(checkoutRequest), { checkout, redirectUrl: completed.url });
    assert.equal(writes[0].options.idempotencyKey, `callery-checkout-v1:${checkoutRequest.operationId}`);
    assert.deepEqual(writes[0].params.metadata, metadata);
    assert.deepEqual(writes[0].params.payment_intent_data, { metadata });
    assert.deepEqual(writes[0].params.line_items, [{ price: offer.id, quantity: 1 }]);
    assert.deepEqual(writes[0].params.allowed_payment_method_types, ['card']);
    await assert.rejects(adapter.startCheckout({ ...checkoutRequest, purpose: 'subscription' }), { code: 'unsupported' });
    assert.equal(writes.length, 1);
});

test('uses Stripe invoice-line dates for a single licensed cash-paid renewal and withholds mixed invoice coverage', async () => {
    const service = { start: chargedAt, end: chargedAt + 30 * 86_400 };
    const line = { currency: 'usd', quantity: 1, period: service, pricing: { price_details: { price: offer.id } },
        parent: { subscription_item_details: { subscription: subscription.id, proration: false } } };
    const invoice = {
        id: 'in_fixture', customer: customer.id, currency: 'usd', livemode: false, status: 'paid', billing_reason: 'subscription_cycle',
        amount_remaining: 0, amount_paid: 560, total: 560, total_excluding_tax: 500, lines: list(line),
        parent: { subscription_details: { subscription: subscription.id } },
    };
    let mixed = false;
    const stripe = mock({
        checkout: { sessions: { list: async () => list() } },
        invoicePayments: { list: async () => list({ invoice: invoice.id, livemode: false, status: 'paid', currency: 'usd', amount_paid: 560,
            payment: { type: 'payment_intent', payment_intent: payment.id } }) },
        invoices: { retrieve: async () => mixed ? { ...invoice, lines: list(line, line) } : invoice },
        prices: { retrieve: async () => ({ ...price, recurring: { usage_type: 'licensed' } }) },
    });
    const adapter = await createStripePaymentAdapter(config, { stripe });
    const verified = await adapter.retrievePayment(payment);
    assert.equal(verified.kind, 'renewal');
    assert.deepEqual(verified.servicePeriods, [{ subscription, startsAt: new Date(service.start * 1000).toISOString(),
        endsAt: new Date(service.end * 1000).toISOString() }]);
    mixed = true;
    const ambiguous = await adapter.retrievePayment(payment);
    assert.equal(ambiguous.invoiceReference, invoice.id);
    assert.equal(ambiguous.kind, 'unknown');
    assert.deepEqual(ambiguous.servicePeriods, []);
});

test('loads the owned base subscription and requests end-of-period cancellation once', async () => {
    let canceled = false;
    let mutations = 0;
    const stripe = mock({ subscriptions: {
        retrieve: async () => ({ ...contract, cancel_at_period_end: canceled }),
        update: async (id: string, patch: Stripe.SubscriptionUpdateParams) => {
            assert.equal(id, subscription.id);
            assert.deepEqual(patch, { cancel_at_period_end: true });
            mutations++;
            canceled = true;
            return { ...contract, cancel_at_period_end: true };
        },
    } });
    const adapter = await createStripePaymentAdapter(config, { stripe });
    const active = await adapter.recurring!.retrieve(subscription);
    assert.equal(active.offer.id, offer.id);
    assert.equal(active.currentPeriodStartsAt, new Date((chargedAt - 31 * 86_400) * 1000).toISOString());
    assert.equal(active.nextBillingAt, new Date(chargedAt * 1000).toISOString());
    assert.equal(active.interval, 'month');
    await adapter.recurring!.cancelAtPeriodEnd(subscription);
    assert.equal((await adapter.recurring!.cancelAtPeriodEnd(subscription)).cancelAtPeriodEnd, true);
    assert.equal(mutations, 1);
});

test('verifies Stripe event bytes and rejects a signed delivery from another account', async () => {
    const { webhooks } = createStripeClient('sk_test_synthetic_fixture');
    const adapter = await createStripePaymentAdapter(config, { stripe: mock({ webhooks }) });
    const data = { id: 'evt_fixture', object: 'event', livemode: false, created: chargedAt, type: 'payment_intent.succeeded',
        data: { object: { id: payment.id, object: 'payment_intent' } } };
    function delivery(event: object) {
        const payload = JSON.stringify(event);
        return { body: Buffer.from(payload), headers: new Headers({ 'stripe-signature': webhooks.generateTestHeaderString({ payload, secret: config.webhookSecret }) }) };
    }
    assert.deepEqual((await adapter.verifyWebhook(delivery(data))).resource, payment);
    await assert.rejects(adapter.verifyWebhook(delivery({ ...data, account: 'acct_elsewhere' })), { code: 'invalid_webhook' });
    const changed = delivery(data);
    changed.body[3] = 0;
    await assert.rejects(adapter.verifyWebhook(changed), { code: 'invalid_webhook' });
});
