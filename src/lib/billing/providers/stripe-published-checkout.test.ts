import assert from 'node:assert/strict';
import test from 'node:test';
import type Stripe from 'stripe';
import { externalReference, type CheckoutRequest, type PaymentProviderAdapter } from './contract';
import { stripePublishedCheckoutAdapter } from './stripe-published-checkout';

const scope = { provider: 'stripe', merchantAccount: 'acct_fixture', environment: 'test' } as const;
const subject = 'owner';
const request: CheckoutRequest = {
    purpose: 'subscription', interval: 'year', price: { currency: 'USD', amountMinor: 10_000 }, operationId: 'legacy-checkout',
    offer: externalReference(scope, 'offer', 'price_annual'), customer: externalReference(scope, 'customer', 'cus_owner'),
    returnUrl: 'https://app.example.com/success', cancelUrl: 'https://app.example.com/cancel',
};
const metadata = { authSubject: subject, checkoutAttemptId: request.operationId, billingCatalogVersion: 'published-version' };
const frozen = {
    subject, price: request.price, interval: request.interval, params: {
        customer: 'cus_owner', client_reference_id: subject, mode: 'subscription', metadata,
        subscription_data: { metadata, billing_mode: { type: 'flexible' } }, line_items: [{ price: 'price_annual', quantity: 1 }],
        success_url: request.returnUrl, cancel_url: request.cancelUrl, expires_at: 1_800_000_000,
    } satisfies Stripe.Checkout.SessionCreateParams,
};

test('published Stripe checkout exposes the typed transport while preserving its exact frozen annual request', async () => {
    const calls: { params: unknown; key?: string }[] = [];
    const stripe = {
        accounts: { retrieve: async () => ({ id: scope.merchantAccount }) },
        checkout: { sessions: { create: async (params: Stripe.Checkout.SessionCreateParams, options: Stripe.RequestOptions) => {
            calls.push({ params, key: options.idempotencyKey });
            return { id: 'cs_published', status: 'open', customer: 'cus_owner', client_reference_id: subject, metadata,
                livemode: false, mode: 'subscription', url: 'https://pay.example.com/checkout', expires_at: frozen.params.expires_at };
        } } },
    } as unknown as Stripe;
    const adapter: Pick<PaymentProviderAdapter, 'scope' | 'startCheckout'> = stripePublishedCheckoutAdapter(stripe, scope, frozen);
    await assert.rejects(adapter.startCheckout({ ...request, price: { ...request.price, amountMinor: 100 } }), { code: 'invalid_request' });
    await assert.rejects(adapter.startCheckout({ ...request, interval: 'month' }), { code: 'invalid_request' });
    await assert.rejects(adapter.startCheckout({ ...request, customer: { id: 'cus_owner', kind: 'customer', ...scope, environment: 'live' } }), { code: 'invalid_request' });
    assert.equal(calls.length, 0);
    const opened = await adapter.startCheckout(request);
    assert.deepEqual(opened.checkout, externalReference(scope, 'checkout', 'cs_published'));
    assert.equal(opened.redirectUrl, 'https://pay.example.com/checkout');
    assert.deepEqual(calls, [{ params: frozen.params, key: 'checkout:legacy-checkout' }]);
});

test('the archived merchant does not permit a checkout POST to another Stripe account', async () => {
    const stripe = {
        accounts: { retrieve: async () => ({ id: 'acct_different' }) },
        checkout: { sessions: { create: async () => { assert.fail('Stripe POST must not run'); } } },
    } as unknown as Stripe;
    const adapter = stripePublishedCheckoutAdapter(stripe, scope, frozen);
    await assert.rejects(adapter.startCheckout(request), { code: 'unsupported' });
});
