import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { confirmManualWalletPurchase } from '../confirmed-wallet-payment';
import { externalReference, NATIVE_USAGE_EVENT_NAMES, type CheckoutRequest, type UsageMeters } from './contract';
import { createDodoAdapter } from './dodo';

const secret = Buffer.from('synthetic Dodo webhook fixture');
const config = {
    merchantAccount: 'business_demo', brandId: 'brand_demo', environment: 'test' as const,
    apiKey: 'example-only', webhookSecret: `whsec_${secret.toString('base64')}`,
    appOrigin: 'https://app.example.com',
    manualWalletTopupsEnabled: true,
};
const scope = { provider: 'dodo', merchantAccount: config.merchantAccount, environment: config.environment };
const checkout = externalReference(scope, 'checkout', 'session_demo');
const customer = externalReference(scope, 'customer', 'customer_demo');
const offer = externalReference(scope, 'offer', 'offer_demo');
const payment = externalReference(scope, 'payment', 'payment_demo');
const subscription = externalReference(scope, 'subscription', 'subscription_demo');
const authorization = externalReference(scope, 'authorization', 'mandate_demo');
const intent = { operationId: 'operation_demo', purpose: 'wallet_topup' as const };
const checkoutInput: CheckoutRequest = {
    ...intent, customer, offer, price: { amountMinor: 500, currency: 'USD' },
    returnUrl: 'https://app.example.com/billing', cancelUrl: 'https://app.example.com/billing',
};
const product = {
    product_id: offer.id, business_id: config.merchantAccount, brand_id: config.brandId, is_recurring: false, credit_entitlements: [],
    price: { type: 'one_time_price', currency: 'USD', price: 500, pay_what_you_want: true },
};
const paymentData = {
    payment_id: payment.id, business_id: config.merchantAccount, brand_id: config.brandId,
    customer: { customer_id: customer.id }, currency: 'USD', total_amount: 560, tax: 60, status: 'succeeded',
    checkout_session_id: checkout.id, metadata: { callery_operation_id: intent.operationId, callery_purpose: intent.purpose },
    subscription_ids: [], is_multi_subscription: false, includes_usage: false, is_update_payment_method: false,
    refunds: [], disputes: [], service_periods: [], product_cart: [{ product_id: offer.id, quantity: 1 }],
};
const mandate = {
    subscription_id: authorization.id, brand_id: config.brandId, customer: { customer_id: customer.id }, product_id: offer.id,
    status: 'active', on_demand: true, has_payment_method: true, cancel_at_next_billing_date: false,
    next_billing_date: '2026-12-01T00:00:00Z', metadata: { callery_operation_id: 'authorize_demo', callery_purpose: 'funding_authorization' },
};

function stub(responses: (object | Error)[]) {
    const calls: { url: string; method?: string; body: unknown }[] = [];
    const fetch: typeof globalThis.fetch = async (url, init) => {
        calls.push({ url: String(url), method: init?.method, body: typeof init?.body === 'string' ? JSON.parse(init.body) : null });
        const result = responses.shift();
        if (!result) throw new Error('Unexpected outbound request');
        if (result instanceof Error) throw result;
        if (result instanceof Response) return result;
        return Response.json(result);
    };
    return { fetch, calls };
}

test('validates the offer and starts a hosted USD top-up linked to its saved operation', async () => {
    const expectedUrl = 'https://test.checkout.dodopayments.com/session/session_demo';
    const transport = stub([product, { session_id: checkout.id, checkout_url: expectedUrl, client_secret: 'not returned to caller' }]);
    const adapter = createDodoAdapter(config, transport);
    const result = await adapter.startCheckout(checkoutInput);
    assert.deepEqual(result, { checkout, redirectUrl: expectedUrl });
    assert.deepEqual(transport.calls, [
        { url: 'https://test.dodopayments.com/products/offer_demo', method: 'GET', body: null },
        { url: 'https://test.dodopayments.com/checkouts', method: 'POST', body: {
            product_cart: [{ product_id: offer.id, quantity: 1, amount: 500 }],
            customer: { customer_id: customer.id }, billing_currency: 'USD', confirm: false,
            feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: false },
            return_url: checkoutInput.returnUrl, cancel_url: checkoutInput.cancelUrl,
            metadata: { callery_operation_id: intent.operationId, callery_purpose: intent.purpose },
        } },
    ]);
});

test('allows only the accepted live offer and leaves checkout reads available after approval expires', async () => {
    const liveScope = { ...scope, environment: 'live' as const };
    const liveOffer = externalReference(liveScope, 'offer', offer.id);
    const liveCheckout = externalReference(liveScope, 'checkout', checkout.id);
    const appOrigin = 'https://app.getcallery.com';
    const live = { ...config, apiKey: 'dodo_live_fixture', environment: 'live' as const, appOrigin };
    const purchase: CheckoutRequest = { ...checkoutInput, purpose: 'lifetime', offer: liveOffer,
        customer: { email: 'customer@example.test' }, returnUrl: appOrigin, cancelUrl: appOrigin };
    const validUntil = '2026-12-01T00:00:00Z';
    let now = Date.parse('2026-11-29T00:00:00Z');
    const redirectUrl = 'https://checkout.dodopayments.com/session/session_demo';
    const transport = stub([
        { ...product, price: { ...product.price, pay_what_you_want: false } },
        { session_id: liveCheckout.id, checkout_url: redirectUrl },
        { id: liveCheckout.id, payment_id: null, payment_status: null },
    ]);
    await assert.rejects(createDodoAdapter(live, transport).startCheckout(purchase), /paused/);
    const adapter = createDodoAdapter({ ...live, newCollectionEnabled: true, collectionPolicy: {
        offers: [{ offer: liveOffer, purpose: 'lifetime', price: purchase.price }], scheduledPlanChanges: false, validUntil,
    } }, { ...transport, now: () => now });
    await assert.rejects(adapter.startCheckout({ ...purchase, price: { currency: 'USD', amountMinor: 650 } }), /outside the accepted/);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await adapter.startCheckout(purchase), { checkout: liveCheckout, redirectUrl });
    now = Date.parse(validUntil);
    await assert.rejects(adapter.startCheckout(purchase), /paused/);
    assert.equal((await adapter.retrieveCheckout(liveCheckout)).status, 'pending');
    assert.deepEqual(transport.calls.map(call => call.method), ['GET', 'POST', 'GET']);
    assert.ok(transport.calls.every(call => new URL(call.url).hostname === 'live.dodopayments.com'));
});

test('rejects a different environment and unexpected redirect targets', async () => {
    const transport = stub([product, { session_id: checkout.id, checkout_url: 'https://checkout.dodopayments.com/session/session_demo' }]);
    const adapter = createDodoAdapter(config, transport);
    await assert.rejects(adapter.startCheckout({ ...checkoutInput, offer: { ...offer, environment: 'live' } }), { code: 'invalid_request' });
    await assert.rejects(adapter.startCheckout({ ...checkoutInput, returnUrl: 'https://unrelated.example.com' }), { code: 'invalid_request' });
    assert.equal(transport.calls.length, 0);
    await assert.rejects(adapter.startCheckout(checkoutInput), { code: 'uncertain', reference: checkout });
    assert.equal(transport.calls.length, 2);
});

test('rejects provider offers with different amounts, interval, tax handling, or meters before checkout', async () => {
    for (const [input, response] of [
        [checkoutInput, { ...product, price: { ...product.price, price: 700 } }],
        [checkoutInput, { ...product, price: { ...product.price, tax_inclusive: true } }],
        [{ ...checkoutInput, purpose: 'subscription' as const, interval: 'month' as const }, {
            ...product, is_recurring: true, price: { ...product.price, type: 'recurring_price', payment_frequency_count: 1, payment_frequency_interval: 'Year' },
        }],
        [{ ...checkoutInput, purpose: 'subscription' as const, interval: 'month' as const }, {
            ...product, is_recurring: true, price: { ...product.price, type: 'usage_based_price' },
        }],
    ] as const) {
        const transport = stub([response]);
        await assert.rejects(createDodoAdapter(config, transport).startCheckout(input), { code: 'invalid_request' });
        assert.equal(transport.calls.length, 1);
    }
});

test('checks that the prepaid subscription term permits renewal', async () => {
    const monthly = { ...checkoutInput, purpose: 'subscription' as const, interval: 'month' as const };
    const recurring = {
        ...product, is_recurring: true, price: {
            type: 'recurring_price', currency: 'USD', price: 500, payment_frequency_count: 1,
            payment_frequency_interval: 'Month', subscription_period_count: 1, subscription_period_interval: 'Month',
        },
    };
    const transport = stub([
        recurring,
        { ...recurring, price: { ...recurring.price, subscription_period_count: 20, subscription_period_interval: 'Year' } },
        { session_id: checkout.id, checkout_url: 'https://test.checkout.dodopayments.com/session/session_demo' },
    ]);
    const adapter = createDodoAdapter(config, transport);
    await assert.rejects(adapter.startCheckout(monthly), { code: 'invalid_request' });
    assert.equal(transport.calls.length, 1);
    assert.equal((await adapter.startCheckout(monthly)).checkout.id, checkout.id);
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
});

const usageMeters: UsageMeters = {
    transcription: { meterId: 'meter_audio', unitAmountDecimal: '0.15' },
    storage: { meterId: 'meter_storage', unitAmountDecimal: '0.025' },
};
const nativeMeterPrices = Object.values(usageMeters).map(meter => ({
    meter_id: meter.meterId, currency: 'USD', free_threshold: 0, price_per_unit: meter.unitAmountDecimal,
}));
const meteredProduct = {
    ...product, is_recurring: true, price: {
        type: 'usage_based_price', currency: 'USD', fixed_price: 0, meters: nativeMeterPrices,
        payment_frequency_count: 1, payment_frequency_interval: 'Month', subscription_period_count: 20, subscription_period_interval: 'Year',
    },
};
const nativeMeterDefinitions = Object.entries(NATIVE_USAGE_EVENT_NAMES).map(([kind, eventName]) => ({
    id: usageMeters[kind as keyof UsageMeters].meterId, business_id: config.merchantAccount,
    event_name: eventName, filter: null, aggregation: { type: 'sum', key: 'quantity' },
}));
const zeroBaseCheckout: CheckoutRequest = {
    ...checkoutInput, purpose: 'subscription', interval: 'month', price: { currency: 'USD', amountMinor: 0 }, usageMeters,
};

test('checks the published Dodo meter rates and definitions before a zero-base usage checkout', async () => {
    const transport = stub([meteredProduct, ...nativeMeterDefinitions, {
        session_id: checkout.id, checkout_url: 'https://test.checkout.dodopayments.com/session/session_demo',
    }]);
    const adapter = createDodoAdapter(config, transport);
    assert.equal((await adapter.startCheckout(zeroBaseCheckout)).checkout.id, checkout.id);
    assert.deepEqual(transport.calls.map(call => new URL(call.url).pathname), ['/products/offer_demo', '/meters/meter_audio', '/meters/meter_storage', '/checkouts']);
    for (const [product, definition] of [
        [{ ...meteredProduct, price: { ...meteredProduct.price, fixed_price: 5 } }, nativeMeterDefinitions[0]],
        [{ ...meteredProduct, price: { ...meteredProduct.price, meters: [{ ...nativeMeterPrices[0], free_threshold: 1 }, nativeMeterPrices[1]] } }, nativeMeterDefinitions[0]],
        [{ ...meteredProduct, price: { ...meteredProduct.price, meters: [{ ...nativeMeterPrices[0], price_per_unit: '0.16' }, nativeMeterPrices[1]] } }, nativeMeterDefinitions[0]],
        [meteredProduct, { ...nativeMeterDefinitions[0], aggregation: { type: 'max', key: 'quantity' } }],
        [meteredProduct, { ...nativeMeterDefinitions[0], event_name: NATIVE_USAGE_EVENT_NAMES.storage }],
    ] as const) {
        const rejected = stub([product, definition]);
        await assert.rejects(createDodoAdapter(config, rejected).startCheckout(zeroBaseCheckout), { code: 'invalid_request' });
        assert.equal(rejected.calls.some(call => call.method === 'POST'), false);
    }
    const anonymous = stub([]);
    await assert.rejects(createDodoAdapter(config, anonymous).startCheckout({ ...zeroBaseCheckout, customer: { email: 'customer@example.test' } }),
        { code: 'invalid_request' });
    assert.equal(anonymous.calls.length, 0);
});

test('finds only a correlated zero-base metered subscription with verified saved payment method and period', async () => {
    const start = '2026-11-01T00:00:00Z';
    const row = { ...mandate, subscription_id: subscription.id, on_demand: false,
        previous_billing_date: start, recurring_pre_tax_amount: 0, currency: 'USD', billing_mode: 'normal', quantity: 1,
        payment_frequency_count: 1, payment_frequency_interval: 'Month', addons: [], meters: nativeMeterPrices,
        credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
        metadata: { callery_operation_id: zeroBaseCheckout.operationId, callery_purpose: 'subscription' } };
    const transport = stub([{ items: [{ ...row, subscription_id: 'other_subscription', metadata: {} }, row] }, row,
        { items: [row] }, { ...row, has_payment_method: false }]);
    const { recurring } = createDodoAdapter(config, transport);
    const target = { customer, offer, interval: 'month' as const, principal: zeroBaseCheckout.price, usageMeters, operationId: zeroBaseCheckout.operationId };
    const verified = await recurring!.findMeteredSubscription!(target);
    assert.deepEqual(verified?.subscription, subscription);
    assert.equal(verified?.currentPeriodStartsAt, start);
    assert.equal(verified?.nextBillingAt, row.next_billing_date);
    assert.equal(await recurring!.findMeteredSubscription!(target), null);
    assert.equal(transport.calls.some(call => call.url.endsWith('/other_subscription')), false);
});

test('delivers an immutable scoped Dodo usage event and reads it back after an existing event is skipped', async () => {
    const timestamp = '2026-11-13T00:00:00.000Z';
    const event = { eventId: 'usage_demo', customer, eventName: NATIVE_USAGE_EVENT_NAMES.transcription, timestamp, quantity: 120 };
    const stored = { event_id: event.eventId, business_id: config.merchantAccount, customer_id: customer.id,
        event_name: event.eventName, timestamp, metadata: { quantity: event.quantity } };
    const transport = stub([{ ingested_count: 1 }, { ingested_count: 0 }, stored, new Response(null, { status: 404 }),
        { ...stored, business_id: 'different_business' }]);
    const { usage } = createDodoAdapter(config, { ...transport, now: () => Date.parse(timestamp) });
    assert.equal(await usage!.ingest([event]), 1);
    assert.equal(await usage!.ingest([event]), 0);
    assert.deepEqual(await usage!.retrieve(event.eventId), event);
    assert.equal(await usage!.retrieve(event.eventId), null);
    await assert.rejects(usage!.retrieve(event.eventId), { code: 'invalid_response' });
    await assert.rejects(usage!.ingest([{ ...event, timestamp: '2026-11-12T22:59:59Z' }]), { code: 'invalid_request' });
    await assert.rejects(usage!.ingest([event, event]), { code: 'invalid_request' });
    assert.deepEqual(transport.calls[0], {
        url: 'https://test.dodopayments.com/events/ingest', method: 'POST',
        body: { events: [{ event_id: event.eventId, customer_id: customer.id, event_name: event.eventName, timestamp, metadata: { quantity: event.quantity } }] },
    });
    assert.equal(transport.calls.length, 5);
});

test('distinguishes a Dodo usage validation refusal from uncertain delivery', async () => {
    const timestamp = '2026-11-13T00:00:00.000Z';
    const event = { eventId: 'usage_demo', customer, eventName: NATIVE_USAGE_EVENT_NAMES.storage, timestamp, quantity: 120 };
    const transport = stub([400, 422, 429, 500].map(status => new Response(null, { status })));
    const { usage } = createDodoAdapter(config, { ...transport, now: () => Date.parse(timestamp) });
    for (const code of ['invalid_request', 'invalid_request', 'uncertain', 'uncertain']) {
        await assert.rejects(usage!.ingest([event]), { code });
    }
});

test('fails closed on lost checkout responses without submitting a replacement', async () => {
    const transport = stub([product, new Error('connection lost'), product]);
    await assert.rejects(createDodoAdapter(config, transport).startCheckout(checkoutInput), { code: 'uncertain' });
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
});

test('reads checkout and payment evidence without exposing sensitive provider payload fields', async () => {
    const transport = stub([
        { id: checkout.id, payment_id: payment.id, payment_status: 'processing' },
        { ...paymentData, billing: { street: 'synthetic private address' }, payment_provider: 'unrelated-provider' },
        { ...paymentData, refund_status: 'partial' },
        { ...paymentData, tax: null, disputes: [{ dispute_status: 'dispute_opened' }] },
    ]);
    const adapter = createDodoAdapter(config, transport);
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'pending' });
    const confirmed = await adapter.retrievePayment(payment);
    assert.deepEqual(confirmed, {
        payment, customer, checkout, status: 'succeeded', total: { currency: 'USD', amountMinor: 560 }, taxMinor: 60, netMinor: 500,
        correlation: intent, kind: 'one_time', products: [{ offer, quantity: 1 }], servicePeriods: [], reversals: 'none',
    });
    const receipt = confirmManualWalletPurchase({ operationId: intent.operationId, checkout, customer, offer, credit: checkoutInput.price }, confirmed);
    assert.equal(receipt.amountMicros, 5_000_000);
    assert.equal(receipt.reference, payment.id);
    assert.equal((await adapter.retrievePayment(payment)).reversals, 'partial');
    const disputed = await adapter.retrievePayment(payment);
    assert.equal(disputed.reversals, 'disputed');
    assert.equal(disputed.netMinor, undefined);
});

test('treats old hosted checkout as expired only when Dodo shows no payment', async () => {
    const created_at = '2026-11-01T00:00:00Z';
    const transport = stub([
        { id: checkout.id, created_at, payment_id: null, payment_status: null },
        { id: checkout.id, created_at, payment_id: payment.id, payment_status: 'processing' },
        { id: checkout.id, created_at, payment_id: null, payment_status: 'processing' },
        { id: checkout.id, created_at, payment_id: payment.id, payment_status: 'failed' },
        { id: checkout.id, created_at, payment_id: payment.id, payment_status: 'cancelled' },
        { id: 'unrelated-checkout', created_at, payment_id: null, payment_status: null },
    ]);
    const adapter = createDodoAdapter(config, { ...transport, now: () => Date.parse('2026-11-02T00:06:00Z') });
    const expiresAt = '2026-11-02T00:05:00.000Z';
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, status: 'canceled', closedWithoutPayment: true, expiresAt });
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'pending', expiresAt });
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, status: 'pending', expiresAt });
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'failed', expiresAt });
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'canceled', expiresAt });
    await assert.rejects(adapter.retrieveCheckout(checkout), { code: 'invalid_response' });
});

test('reads the matching-mode payment link without reusing a consumed session or making a provider write', async () => {
    const link = 'https://test.checkout.dodopayments.com/pay/payment_demo';
    const transport = stub([
        { ...paymentData, status: 'failed', payment_link: link },
        { ...paymentData, status: 'cancelled', payment_link: link },
        { ...paymentData, status: 'failed', payment_link: link.replace('test.checkout', 'checkout') },
        { ...paymentData, status: 'failed', payment_link: `https://test.checkout.dodopayments.com/session/${checkout.id}?used=true` },
        { ...paymentData, status: 'failed', payment_link: link, checkout_session_id: null },
        { ...paymentData, status: 'failed', payment_link: link, metadata: { ...paymentData.metadata, callery_purpose: 'funding_authorization' } },
        { ...paymentData, status: 'failed', payment_link: link, charge_type: 'renewal', metadata: { ...paymentData.metadata, callery_purpose: 'subscription' } },
        { ...paymentData, status: 'processing', payment_link: link },
    ]);
    const adapter = createDodoAdapter(config, transport);
    const declined = await adapter.retrievePayment(payment);
    assert.equal(declined.status, 'failed');
    assert.equal(declined.customerActionUrl, link);
    const canceled = await adapter.retrievePayment(payment);
    assert.equal(canceled.status, 'canceled');
    assert.equal(canceled.customerActionUrl, link);
    for (let index = 0; index < 6; index++) assert.equal((await adapter.retrievePayment(payment)).customerActionUrl, undefined);
    assert.equal(transport.calls.length, 8);
    assert.ok(transport.calls.every(call => call.method === 'GET'));
});

test('withholds new manual top-ups while preserving evidence for previously started purchases', async () => {
    const transport = stub([paymentData]);
    const adapter = createDodoAdapter({ ...config, manualWalletTopupsEnabled: undefined }, transport);
    await assert.rejects(adapter.startCheckout(checkoutInput), { code: 'unsupported' });
    const evidence = await adapter.retrievePayment(payment);
    assert.equal(evidence.netMinor, 500);
    assert.equal(confirmManualWalletPurchase({
        operationId: intent.operationId, checkout, customer, offer, credit: checkoutInput.price,
    }, evidence).amountMicros, 5_000_000);
    assert.equal(transport.calls.length, 1);
});

test('uses payment-specific coverage and provides no coverage for pending and usage-only renewals', async () => {
    const interval = { subscription_id: subscription.id, starts_at: '2026-11-01T00:00:00Z', ends_at: '2026-12-01T00:00:00Z', proration_factor: '1' };
    const renewal = {
        ...paymentData, metadata: {}, charge_type: 'renewal', product_cart: null,
        subscription_id: subscription.id, subscription_ids: [subscription.id], service_periods: [interval],
    };
    const transport = stub([
        renewal, { ...renewal, includes_usage: true, service_periods: [] },
        { ...renewal, status: 'processing' }, { ...renewal, business_id: 'different_merchant' },
    ]);
    const adapter = createDodoAdapter(config, transport);
    assert.deepEqual((await adapter.retrievePayment(payment)).servicePeriods, [
        { subscription, startsAt: interval.starts_at, endsAt: interval.ends_at, prorationFactor: '1' },
    ]);
    assert.deepEqual((await adapter.retrievePayment(payment)).servicePeriods, []);
    assert.deepEqual((await adapter.retrievePayment(payment)).servicePeriods, []);
    await assert.rejects(adapter.retrievePayment(payment), { code: 'invalid_response' });
});

test('uses a distinct mandate and never spends provider balances on a top-up charge', async () => {
    const transport = stub([mandate, mandate, { payment_id: payment.id }, { ...mandate, on_demand: false }]);
    const adapter = createDodoAdapter({ ...config, automaticTopupsEnabled: true }, transport);
    await assert.rejects(createDodoAdapter(config, transport).automaticTopups!.charge({
        operationId: 'automatic_demo', authorization, customer, amount: checkoutInput.price,
    }), { code: 'unsupported' });
    assert.equal((await adapter.automaticTopups!.retrieve(authorization)).status, 'ready');
    const charge = { operationId: intent.operationId, authorization, customer, amount: checkoutInput.price };
    assert.deepEqual(await adapter.automaticTopups!.charge(charge), payment);
    assert.deepEqual(transport.calls[2], {
        url: 'https://test.dodopayments.com/subscriptions/mandate_demo/charge', method: 'POST', body: {
            product_price: 500, product_currency: 'USD',
            customer_balance_config: { allow_customer_credits_purchase: false, allow_customer_credits_usage: false },
            metadata: { callery_operation_id: intent.operationId, callery_purpose: intent.purpose },
        },
    });
    await assert.rejects(adapter.automaticTopups!.charge(charge), { code: 'invalid_request' });
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
});

test('distinguishes a failed read before submission from an uncertain charge', async () => {
    const transport = stub([new Error('product read unavailable'), new Error('mandate read unavailable'), mandate, new Error('POST response lost')]);
    const adapter = createDodoAdapter({ ...config, automaticTopupsEnabled: true }, transport);
    const charge = { operationId: 'automatic_demo', authorization, customer, amount: checkoutInput.price };
    await assert.rejects(adapter.startCheckout(checkoutInput), { code: 'preflight_failed' });
    await assert.rejects(adapter.automaticTopups!.charge(charge), { code: 'preflight_failed' });
    await assert.rejects(adapter.automaticTopups!.charge(charge), { code: 'uncertain' });
    assert.deepEqual(transport.calls.map(call => call.method), ['GET', 'GET', 'GET', 'POST']);
});

test('lists only scoped history candidates and keeps paging past unrelated operations', async () => {
    const listing = { payment_id: payment.id, brand_id: config.brandId, customer: paymentData.customer, metadata: paymentData.metadata };
    const transport = stub([{ items: [{ ...listing, metadata: {} }] }, { items: [listing] }, { items: [mandate] }]);
    const adapter = createDodoAdapter(config, transport);
    const expected = { customer, subscription, since: new Date('2026-11-01'), status: 'succeeded' as const, operationId: intent.operationId, limit: 1 };
    assert.deepEqual(await adapter.paymentHistory!.list(expected), { payments: [], nextPage: 1 });
    assert.deepEqual(await adapter.paymentHistory!.list({ ...expected, page: 1 }), { payments: [payment], nextPage: 2 });
    assert.deepEqual(await adapter.automaticTopups!.listAuthorizations!(customer, expected.since, 1), { authorizations: [authorization], nextPage: 1 });
    const query = new URL(transport.calls[0].url).searchParams;
    assert.equal(query.get('brand_id'), config.brandId);
    assert.equal(query.get('customer_id'), customer.id);
    assert.equal(query.get('subscription_id'), subscription.id);
    assert.equal(query.get('created_at_gte'), expected.since.toISOString());
});

test('derives refund principal only from an exact full refund or a tax-free partial amount', async () => {
    const refund = { refund_id: 'refund_demo', payment_id: payment.id, business_id: config.merchantAccount, status: 'succeeded', amount: 560, currency: 'USD', is_partial: false };
    const transport = stub([
        { ...paymentData, refund_status: 'full', refunds: [refund] },
        { ...paymentData, refund_status: 'partial', refunds: [{ ...refund, is_partial: true, amount: 100 }] },
        { ...paymentData, refund_status: 'partial', total_amount: 500, tax: 0, refunds: [{ ...refund, is_partial: true, amount: 100 }] },
    ]);
    const adapter = createDodoAdapter(config, transport);
    const reference = externalReference(scope, 'refund', refund.refund_id);
    assert.deepEqual((await adapter.retrievePayment(payment)).reversalDetails, [
        { reference, status: 'reversed', full: true, amount: { currency: 'USD', amountMinor: 500 } },
    ]);
    assert.deepEqual((await adapter.retrievePayment(payment)).reversalDetails, [{ reference, status: 'reversed' }]);
    assert.deepEqual((await adapter.retrievePayment(payment)).reversalDetails, [
        { reference, status: 'reversed', amount: { currency: 'USD', amountMinor: 100 } },
    ]);
});

test('lists dated refund and dispute candidates and verifies the exact original payment and brand in detail', async () => {
    const created_at = '2026-11-01T00:00:00Z';
    const relation = { business_id: config.merchantAccount, created_at, payment_id: payment.id };
    const refund = { ...relation, refund_id: 'refund_demo' };
    const dispute = { ...relation, dispute_id: 'dispute_demo' };
    const detail = { ...refund, status: 'succeeded', customer: paymentData.customer };
    const transport = stub([
        { items: [refund] }, { items: [dispute] },
        { ...detail, brand_id: config.brandId },
        { ...detail, brand_id: 'another_brand' },
        { ...detail, brand_id: config.brandId, payment_id: 'wrong_payment' },
    ]);
    const history = createDodoAdapter(config, transport).reversalHistory!;
    const from = new Date('2026-10-31T00:00:00Z'), to = new Date('2026-11-02T00:00:00Z');
    const reference = externalReference(scope, 'refund', refund.refund_id);
    const candidate = { reference, payment, createdAt: new Date(created_at).toISOString() };
    assert.equal(history.partition, config.brandId);
    assert.deepEqual(await history.list({ kind: 'refund', from, to, limit: 1, page: 1 }), { candidates: [candidate], nextPage: 2 });
    const disputes = await history.list({ kind: 'dispute', from, to, limit: 2, page: 0 });
    assert.deepEqual(disputes, { candidates: [{ ...candidate, reference: externalReference(scope, 'dispute', dispute.dispute_id) }] });
    assert.deepEqual(await history.retrieve(candidate), { customer, status: 'reversed' });
    assert.equal(await history.retrieve(candidate), null);
    await assert.rejects(history.retrieve(candidate), { code: 'invalid_response' });
    const original = new URL(transport.calls[0].url);
    assert.equal(original.pathname, '/refunds');
    assert.deepEqual(Object.fromEntries(original.searchParams), {
        page_size: '1', page_number: '1', created_at_gte: from.toISOString(), created_at_lte: to.toISOString(),
    });
    assert.equal(new URL(transport.calls[1].url).pathname, '/disputes');
    assert.equal(new URL(transport.calls[2].url).pathname, '/refunds/refund_demo');
});

test('schedules next-billing changes without charging and confirms cancellation by exact scheduled reference', async () => {
    const prior = { ...mandate, subscription_id: subscription.id, on_demand: false };
    const next = externalReference(scope, 'offer', 'smaller-plan');
    const change = { id: 'schedule_demo', product_id: next.id, effective_at: prior.next_billing_date, quantity: 1 };
    const changed = { ...prior, scheduled_change: change };
    const transport = stub([prior, {}, changed, changed, new Response(null, { status: 204 }), prior]);
    const adapter = createDodoAdapter(config, transport);
    const scheduled = await adapter.scheduledPlanChanges!.schedule({ subscription, offer: next, operationId: 'change_demo' });
    assert.deepEqual(scheduled.scheduledChange, { id: change.id, offer: next, effectiveAt: prior.next_billing_date });
    assert.deepEqual(transport.calls[1], {
        url: `https://test.dodopayments.com/subscriptions/${subscription.id}/change-plan`, method: 'POST',
        body: { product_id: next.id, quantity: 1, effective_at: 'next_billing_date', proration_billing_mode: 'do_not_bill',
            on_payment_failure: 'prevent_change', metadata: { callery_plan_change_id: 'change_demo' } },
    });
    assert.equal((await adapter.scheduledPlanChanges!.cancel(subscription, change.id)).scheduledChange, undefined);
    assert.deepEqual(transport.calls[4], {
        url: `https://test.dodopayments.com/subscriptions/${subscription.id}/change-plan/scheduled`, method: 'DELETE', body: null,
    });
});

test('sets up a mandate without charging or granting a base plan', async () => {
    const transport = stub([
        { ...product, is_recurring: true, price: { type: 'recurring_price', currency: 'USD', price: 500 } },
        { session_id: checkout.id, checkout_url: 'https://test.checkout.dodopayments.com/session/session_demo' },
        { ...paymentData, total_amount: 0, tax: 0, charge_type: 'new', subscription_id: mandate.subscription_id,
            subscription_ids: [mandate.subscription_id], product_cart: null, metadata: mandate.metadata },
    ]);
    const adapter = createDodoAdapter({ ...config, automaticTopupsEnabled: true }, transport);
    await adapter.startCheckout({
        ...checkoutInput, operationId: 'authorize_demo', purpose: 'funding_authorization', price: { amountMinor: 0, currency: 'USD' },
    });
    assert.deepEqual((transport.calls[1].body as { subscription_data: unknown }).subscription_data, {
        on_demand: { mandate_only: true },
    });
    const proof = await adapter.retrievePayment(payment);
    assert.equal(proof.kind, 'authorization');
    assert.deepEqual(proof.authorization, authorization);
    assert.deepEqual(proof.servicePeriods, []);
    assert.throws(() => confirmManualWalletPurchase({
        operationId: intent.operationId, checkout, customer, offer, credit: checkoutInput.price,
    }, proof), /unreversed one-time payment/);
});

test('schedules recurring cancellation once and rejects an on-demand mandate on the recurring path', async () => {
    const recurring = { ...mandate, subscription_id: subscription.id, on_demand: false };
    const transport = stub([recurring, { ...recurring, cancel_at_next_billing_date: true }, { ...recurring, cancel_at_next_billing_date: true }, {
        ...recurring, on_demand: true,
    }]);
    const adapter = createDodoAdapter(config, transport);
    assert.equal((await adapter.recurring!.cancelAtPeriodEnd(subscription)).cancelAtPeriodEnd, true);
    assert.equal((await adapter.recurring!.cancelAtPeriodEnd(subscription)).cancelAtPeriodEnd, true);
    await assert.rejects(adapter.recurring!.cancelAtPeriodEnd(subscription), { code: 'invalid_request' });
    assert.deepEqual(transport.calls.filter(call => call.method === 'PATCH'), [{
        url: 'https://test.dodopayments.com/subscriptions/subscription_demo', method: 'PATCH', body: { cancel_at_next_billing_date: true },
    }]);
});

test('verifies raw signed webhooks, distinguishes mandates, and rejects stale or mismatched events', async () => {
    const now = Date.parse('2026-11-01T00:00:00Z');
    const adapter = createDodoAdapter(config, { now: () => now });
    const event = {
        business_id: config.merchantAccount, type: 'subscription.active', timestamp: new Date(now).toISOString(),
        data: { brand_id: config.brandId, subscription_id: authorization.id, on_demand: true },
    };
    const signed = (value = event, timestamp = String(now / 1000)) => {
        const body = Buffer.from(JSON.stringify(value, null, 2));
        const signature = createHmac('sha256', secret).update(`event_demo.${timestamp}.`).update(body).digest('base64');
        return { body, headers: new Headers({
            'webhook-id': 'event_demo', 'webhook-timestamp': timestamp, 'webhook-signature': `v2,unknown v1,${signature}`,
        }) };
    };
    assert.deepEqual(await adapter.verifyWebhook(signed()), {
        ...scope, eventId: 'event_demo', occurredAt: event.timestamp, resource: authorization, providerEventType: 'subscription.active',
    });
    await assert.rejects(adapter.verifyWebhook({ ...signed(), body: Buffer.from(JSON.stringify(event)) }), { code: 'invalid_webhook' });
    await assert.rejects(adapter.verifyWebhook(signed(event, String(now / 1000 - 301))), { code: 'invalid_webhook' });
    await assert.rejects(adapter.verifyWebhook(signed({ ...event, business_id: 'different_merchant' })), { code: 'invalid_webhook' });
    await assert.rejects(adapter.verifyWebhook(signed({ ...event, data: { ...event.data, brand_id: 'different_brand' } })), { code: 'invalid_webhook' });
});

test('previews an immediate same-interval upgrade through the nonmutating endpoint and rejects zero or shifted periods', async () => {
    const startsAt = '2026-10-01T00:00:00Z', endsAt = '2026-11-01T00:00:00Z', effectiveAt = '2026-10-18T00:00:00Z';
    const target = {
        subscription_id: subscription.id, customer: { customer_id: customer.id }, product_id: offer.id, brand_id: config.brandId,
        currency: 'USD', previous_billing_date: startsAt, next_billing_date: endsAt, recurring_pre_tax_amount: 2000,
        payment_frequency_interval: 'Month', payment_frequency_count: 1, quantity: 1, billing_mode: 'normal',
        status: 'active', on_demand: false, tax_inclusive: false, cancel_at_next_billing_date: false, trial_period_days: 0,
        addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [], discounts: null, discount_id: null,
    };
    const charge = { currency: 'USD', customer_credits: 0, customer_credits_currency: 'USD', total_amount: 490, tax: 40 };
    const preview = (summary = charge, plan = target) => ({
        immediate_charge: { effective_at: effectiveAt, summary }, new_plan: plan,
    });
    const transport = stub([preview(), preview({ ...charge, total_amount: 0, tax: 0 }),
        preview(charge, { ...target, next_billing_date: '2026-12-01T00:00:00Z' }), preview({ ...charge, customer_credits: 20 })]);
    const adapter = createDodoAdapter(config, transport);
    const request = { subscription, customer, targetOffer: offer, targetPrice: { currency: 'USD', amountMinor: 2000 }, interval: 'month' as const,
        paidPeriod: { startsAt, endsAt } };
    assert.deepEqual(await adapter.previewImmediatePlanChange!(request), { due: { currency: 'USD', amountMinor: 490 }, taxMinor: 40, effectiveAt });
    for (let response = 0; response < 3; response++) {
        await assert.rejects(adapter.previewImmediatePlanChange!(request), { code: 'invalid_response' });
    }
    assert.equal(transport.calls.length, 4);
    assert.deepEqual(transport.calls[0], {
        url: 'https://test.dodopayments.com/subscriptions/subscription_demo/change-plan/preview', method: 'POST',
        body: { product_id: offer.id, quantity: 1, effective_at: 'immediately', proration_billing_mode: 'prorated_immediately_keep_cycle', on_payment_failure: 'prevent_change' },
    });
    assert.ok(transport.calls.every(call => call.url.endsWith('/change-plan/preview')));
});

test('an annual-to-monthly change uses full payment at the next renewal and preserves the annual source until then', async () => {
    const effectiveAt = '2027-01-01T00:00:00Z';
    const annualOffer = externalReference(scope, 'offer', 'annual_source');
    const annual = {
        subscription_id: subscription.id, customer: { customer_id: customer.id }, product_id: annualOffer.id, brand_id: config.brandId,
        billing_mode: 'normal', currency: 'USD', payment_frequency_interval: 'Year', payment_frequency_count: 1, quantity: 1,
        status: 'active', on_demand: false, has_payment_method: true, cancel_at_next_billing_date: false, next_billing_date: effectiveAt, metadata: {},
        addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
    };
    const scheduled = { ...annual, scheduled_change: { id: 'scheduled_interval', product_id: offer.id, quantity: 1, effective_at: effectiveAt } };
    const monthly = { ...product, is_recurring: true, price: {
        type: 'recurring_price', currency: 'USD', price: 1000, payment_frequency_count: 1, payment_frequency_interval: 'Month',
        subscription_period_count: 1, subscription_period_interval: 'Year', tax_inclusive: false,
    } };
    const transport = stub([annual, monthly, { payment_id: null, payment_link: null }, scheduled,
        annual, monthly, { payment_id: 'unexpected_charge' }]);
    const adapter = createDodoAdapter(config, { ...transport, now: () => Date.parse('2026-12-01T00:00:00Z') });
    const input = { subscription, offer, operationId: 'year-to-month', fullRenewal: {
        from: 'year' as const, to: 'month' as const, customer, sourceOffer: annualOffer, effectiveAt, targetPrice: { amountMinor: 1000, currency: 'USD' },
    } };
    const result = await adapter.scheduledPlanChanges!.schedule(input);
    assert.deepEqual(result.offer, annualOffer);
    assert.equal(result.interval, 'year');
    assert.deepEqual(result.scheduledChange, { id: 'scheduled_interval', offer, effectiveAt });
    assert.deepEqual(transport.calls[2].body, {
        product_id: offer.id, quantity: 1, effective_at: 'next_billing_date', proration_billing_mode: 'full_immediately',
        on_payment_failure: 'prevent_change', metadata: { callery_plan_change_id: input.operationId },
    });
    await assert.rejects(adapter.scheduledPlanChanges!.schedule(input), { code: 'uncertain' });
});


for (const from of ['month', 'year'] as const) {
    test(`a ${from}-to-year schedule verifies the annual target and accepts no immediate payment`, async () => {
        const effectiveAt = '2027-01-01T00:00:00Z';
        const sourceOffer = externalReference(scope, 'offer', 'source_demo');
        const source = {
            subscription_id: subscription.id, customer: { customer_id: customer.id }, product_id: sourceOffer.id, brand_id: config.brandId,
            billing_mode: 'normal', currency: 'USD', payment_frequency_interval: from === 'year' ? 'Year' : 'Month',
            payment_frequency_count: 1, quantity: 1, status: 'active', on_demand: false, has_payment_method: true,
            cancel_at_next_billing_date: false, next_billing_date: effectiveAt, metadata: {},
            addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
        };
        const yearly = { ...product, is_recurring: true, price: {
            type: 'recurring_price', currency: 'USD', price: 10000, payment_frequency_count: 1, payment_frequency_interval: 'Year',
            subscription_period_count: 2, subscription_period_interval: 'Year', tax_inclusive: false,
        } };
        const scheduled = { ...source, scheduled_change: { id: 'scheduled_year', product_id: offer.id, quantity: 1, effective_at: effectiveAt } };
        const transport = stub([source, yearly, { payment_id: null, payment_link: null }, scheduled,
            source, { ...yearly, price: { ...yearly.price, payment_frequency_interval: 'Month' } },
            { ...source, next_billing_date: '2027-02-01T00:00:00Z' }]);
        const adapter = createDodoAdapter(config, { ...transport, now: () => Date.parse('2026-12-01T00:00:00Z') });
        const input = { subscription, offer, operationId: `${from}-to-year`, fullRenewal: {
            from, to: 'year' as const, customer, sourceOffer, effectiveAt, targetPrice: { currency: 'USD', amountMinor: 10000 },
        } };
        const result = await adapter.scheduledPlanChanges!.schedule(input);
        assert.deepEqual(result.scheduledChange, { id: 'scheduled_year', offer, effectiveAt });
        assert.deepEqual(result.offer, sourceOffer);
        assert.equal(result.interval, from);
        assert.deepEqual(transport.calls[2].body, {
            product_id: offer.id, quantity: 1, effective_at: 'next_billing_date', proration_billing_mode: 'full_immediately',
            on_payment_failure: 'prevent_change', metadata: { callery_plan_change_id: input.operationId },
        });
        await assert.rejects(adapter.scheduledPlanChanges!.schedule(input), { code: 'invalid_request' });
        await assert.rejects(adapter.scheduledPlanChanges!.schedule(input), { code: 'invalid_request' });
        assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
    });
}

test('a renewal retry is scoped to the exact failed payment, unpaid invoice, and period before sending once', async () => {
    const startsAt = '2026-11-01T00:00:00Z', endsAt = '2026-12-01T00:00:00Z';
    const target = { customer, subscription, offer, startsAt, endsAt, interval: 'month' as const, principal: { currency: 'USD', amountMinor: 500 } };
    const renewal = {
        ...paymentData, subscription_id: subscription.id, subscription_ids: [subscription.id], checkout_session_id: null,
        metadata: {}, charge_type: 'renewal', created_at: startsAt, invoice_id: 'invoice_recurring', product_cart: null, status: 'failed',
    };
    const pastDue = {
        subscription_id: subscription.id, customer: { customer_id: customer.id }, product_id: offer.id, brand_id: config.brandId,
        billing_mode: 'normal', currency: 'USD', payment_frequency_interval: 'Month', payment_frequency_count: 1, quantity: 1,
        status: 'past_due', on_demand: false, has_payment_method: true, cancel_at_next_billing_date: false, next_billing_date: startsAt, metadata: {},
    };
    const invoice = {
        invoice_id: renewal.invoice_id, business_id: config.merchantAccount, customer: { customer_id: customer.id }, subscription_ids: [subscription.id],
        status: 'open', billing_mode: 'normal', collection_method: 'auto_charge', currency: 'USD', credits: 0, discount_ids: [],
        amount_due: renewal.total_amount, amount_paid: 0, amount_refunded: 0, total_amount: renewal.total_amount, tax: renewal.tax,
        lines: [{ kind: 'subscription', product_id: offer.id, subscription_id: subscription.id, period_start: startsAt, period_end: endsAt,
            quantity: 1, unit_amount: 500, tax_inclusive: false }],
        payments: [{ payment_id: payment.id, amount: renewal.total_amount, status: 'failed' }],
    };
    const candidates = { items: [{ payment_id: payment.id, brand_id: config.brandId, customer: { customer_id: customer.id } }] };
    const retry = { can_retry: true, sends_allowed: 1, sends_used: 0, next_automatic_retry_at: null, retry_available_at: null };
    const transport = stub([
        pastDue, candidates, renewal, invoice, retry,
        pastDue, renewal, { ...invoice, lines: [{ ...invoice.lines[0], period_end: '2026-12-02T00:00:00Z' }] },
        pastDue, renewal, invoice, { ...retry, next_automatic_retry_at: '2026-11-20T00:00:00Z' },
        pastDue, renewal, invoice, retry, { invoice_id: invoice.invoice_id, payment_id: 'new_attempt', sends_used: 1, is_manual_retry: true, status: 'processing' },
        { ...invoice, payments: [...invoice.payments, { payment_id: 'new_attempt', amount: invoice.total_amount, status: 'processing' }] },
    ]);
    const adapter = createDodoAdapter(config, transport);
    const availability = await adapter.renewalRecovery!.quote(target);
    assert.equal(availability.state, 'ready');
    assert.deepEqual(availability.quote.failedPayment, payment);
    assert.equal(availability.quote.due.amountMinor, invoice.amount_due);
    await assert.rejects(adapter.renewalRecovery!.retry(target, availability.quote), { code: 'preflight_failed' });
    await assert.rejects(adapter.renewalRecovery!.retry(target, availability.quote), { code: 'invalid_request' });
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 0);
    const retryRef = await adapter.renewalRecovery!.retry(target, availability.quote);
    assert.equal(retryRef.id, 'new_attempt');
    assert.deepEqual(transport.calls.filter(call => call.method === 'POST'), [{
        url: `https://test.dodopayments.com/payments/${payment.id}/retry`, method: 'POST', body: null,
    }]);
    assert.deepEqual(await adapter.renewalRecovery!.inspect(target, availability.quote.invoice), {
        paid: false, payments: [{ ref: payment, status: 'failed' }, { ref: retryRef, status: 'pending' }],
    });
    const invoiceReads = transport.calls.filter(call => call.url.includes('/invoices/'));
    assert.equal(invoiceReads.length, 5);
    assert.ok(invoiceReads.every(call => call.method === 'GET'
        && call.url === `https://test.dodopayments.com/billing/invoices/${invoice.invoice_id}`));
});

test('only ended standard subscriptions and exact void renewal attempts can clear for replacement', async () => {
    const remote = { ...mandate, subscription_id: subscription.id, on_demand: false, status: 'cancelled',
        billing_mode: 'normal', quantity: 1, payment_frequency_interval: 'Month', payment_frequency_count: 1,
        previous_billing_date: '2026-11-01T00:00:00Z',
        addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [] };
    const renewal = { ...paymentData, status: 'failed', checkout_session_id: null, metadata: {}, charge_type: 'renewal',
        subscription_id: subscription.id, subscription_ids: [subscription.id], invoice_id: 'void-renewal' };
    const invoice = {
        invoice_id: renewal.invoice_id, business_id: config.merchantAccount, customer: renewal.customer, subscription_ids: [subscription.id],
        status: 'void', billing_mode: 'normal', collection_method: 'auto_charge', currency: renewal.currency,
        amount_due: 0, amount_paid: 0, amount_refunded: 0, total_amount: renewal.total_amount, tax: renewal.tax, discount_ids: [], credits: 0,
        lines: [{ kind: 'subscription', product_id: offer.id, subscription_id: subscription.id, quantity: 1, unit_amount: 500, tax_inclusive: false }],
        payments: [{ payment_id: payment.id, amount: renewal.total_amount, status: 'failed' }],
    };
    const transport = stub([remote, { ...remote, status: 'failed' }, { ...remote, billing_mode: 'invoice_led' }, renewal,
        invoice, { ...invoice, status: 'open' }, { ...invoice, payments: [{ ...invoice.payments[0], status: 'processing' }] },
        { ...invoice, customer: { customer_id: 'foreign' } }]);
    const adapter = createDodoAdapter(config, transport);
    const ended = await adapter.recurring!.retrieve(subscription);
    assert.equal(ended.terminalForReplacement, true);
    assert.equal(ended.currentPeriodStartsAt, remote.previous_billing_date);
    assert.equal(ended.nextBillingAt, remote.next_billing_date);
    assert.equal(ended.interval, 'month');
    assert.equal((await adapter.recurring!.retrieve(subscription)).terminalForReplacement, undefined);
    assert.equal((await adapter.recurring!.retrieve(subscription)).terminalForReplacement, undefined);
    const unsuccessful = await adapter.retrievePayment(payment);
    assert.deepEqual(unsuccessful.subscription, subscription);
    assert.equal(await adapter.recurring!.verifyVoidedRenewal!(unsuccessful, subscription), true);
    for (let index = 0; index < 3; index++) assert.equal(await adapter.recurring!.verifyVoidedRenewal!(unsuccessful, subscription), false);
    assert.ok(transport.calls.every(call => call.method === 'GET'));
});

test('partial refunds bind the exact tax-free USD wallet capture, item, amount and operation metadata', async () => {
    const capture = { ...paymentData, total_amount: 500, tax: 0 };
    const lineItemId = 'fixture_single_line';
    const lines = { currency: 'USD', partial_refund_allowed: true, items: [{ items_id: lineItemId, amount: 500, tax: 0, refundable_amount: 500 }] };
    const operationId = 'operator_partial_1';
    const metadata = { callery_refund_operation: operationId, callery_refund_line_item: lineItemId };
    const refund = { refund_id: 'ref_partial', payment_id: payment.id, business_id: config.merchantAccount, brand_id: config.brandId,
        customer: { customer_id: customer.id }, amount: 200, currency: 'USD', is_partial: true, status: 'pending', metadata,
        created_at: '2026-11-19T01:00:00Z' };
    const transport = stub([capture, lines, capture, lines, refund, { ...refund, status: 'succeeded' }]);
    const adapter = createDodoAdapter(config, transport);
    const target = { payment, customer, capturedMinor: 500, alreadyRefundedMinor: 0, amount: { amountMinor: 200, currency: 'USD' } };
    const approval = await adapter.refunds!.quotePartial!(target);
    assert.deepEqual(approval, { lineItemId });
    const ref = await adapter.refunds!.createPartial!({ ...target, ...approval, operationId });
    assert.deepEqual(await adapter.refunds!.retrieve(ref), {
        refund: ref, payment, customer, operationId, full: false, status: 'reversed', lineItemId, amount: target.amount,
    });
    assert.deepEqual(transport.calls.filter(call => call.method === 'POST'), [{ url: 'https://test.dodopayments.com/refunds', method: 'POST',
        body: { payment_id: payment.id, currency: 'USD', items: [{ item_id: lineItemId, amount: 200, tax_inclusive: true }], metadata } }]);
    assert.equal(transport.calls.filter(call => call.url.endsWith(`/payments/${payment.id}/line-items?currency=USD`)).length, 2);
    const liveAdapter = createDodoAdapter({ ...config, environment: 'live', appOrigin: 'https://app.getcallery.com',
        apiKey: 'dodo_live_fixture', walletRefundPolicy: { validUntil: '2099-01-01T00:00:00Z' } }, stub([]));
    assert.equal(typeof liveAdapter.refunds?.createFull, 'function');
    assert.equal(liveAdapter.refunds?.createPartial, undefined);
});

test('partial refund preflight declines mixed lines, tax, unsupported methods and unproved prior returns before POST', async () => {
    const capture = { ...paymentData, total_amount: 500, tax: 0 };
    const line = { items_id: 'fixture_line', amount: 500, tax: 0, refundable_amount: 500 };
    const lines = { currency: 'USD', partial_refund_allowed: true, items: [line] };
    const target = { payment, customer, capturedMinor: 500, alreadyRefundedMinor: 0, amount: { amountMinor: 200, currency: 'USD' },
        operationId: 'operator_partial', lineItemId: line.items_id };
    for (const rows of [
        [{ ...capture, tax: 20 }], [capture, { ...lines, partial_refund_allowed: false }],
        [capture, { ...lines, items: [{ ...line, refundable_amount: 325 }] }],
        [capture, { ...lines, items: [line, { ...line, items_id: 'extra' }] }],
        [capture, { ...lines, items: [{ ...line, items_id: 'changed' }] }],
        [{ ...capture, refund_status: 'partial', refunds: [{ status: 'pending' }] }],
    ]) {
        const transport = stub(rows);
        const adapter = createDodoAdapter(config, transport);
        await assert.rejects(adapter.refunds!.createPartial!(target), { code: 'preflight_failed' });
        assert.ok(transport.calls.every(call => call.method === 'GET'));
    }
});
