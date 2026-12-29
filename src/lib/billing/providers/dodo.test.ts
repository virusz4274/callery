import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { externalReference, PaymentProviderError, type CheckoutRequest, type PostpaidCheckoutRequest } from './contract';
import { createDodoAdapter } from './dodo';

const secret = Buffer.from('synthetic Dodo webhook fixture');
const config = {
    merchantAccount: 'business_demo', brandId: 'brand_demo', environment: 'test' as const,
    apiKey: 'example-only', webhookSecret: `whsec_${secret.toString('base64')}`,
    appOrigin: 'https://app.example.com',
};
const scope = { provider: 'dodo', merchantAccount: config.merchantAccount, environment: config.environment };
const checkout = externalReference(scope, 'checkout', 'session_demo');
const customer = externalReference(scope, 'customer', 'customer_demo');
const offer = externalReference(scope, 'offer', 'offer_demo');
const payment = externalReference(scope, 'payment', 'payment_demo');
const authorization = externalReference(scope, 'authorization', 'mandate_demo');
const intent = { operationId: 'operation_demo', purpose: 'lifetime' as const };
const checkoutInput: CheckoutRequest = {
    ...intent, customer, offer, price: { amountMinor: 500, currency: 'USD' },
    returnUrl: 'https://app.example.com/billing', cancelUrl: 'https://app.example.com/billing',
};
const product = {
    product_id: offer.id, business_id: config.merchantAccount, brand_id: config.brandId, is_recurring: false, credit_entitlements: [],
    price: { type: 'one_time_price', currency: 'USD', price: 500 },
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
    next_billing_date: '2026-12-01T00:00:00Z', metadata: {},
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

test('validates the offer and starts a fixed-price Lifetime checkout linked to its saved operation', async () => {
    const expectedUrl = 'https://test.checkout.dodopayments.com/session/session_demo';
    const transport = stub([product, { session_id: checkout.id, checkout_url: expectedUrl, client_secret: 'not returned to caller' }]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const result = await adapter.startCheckout(checkoutInput);
    assert.deepEqual(result, { checkout, redirectUrl: expectedUrl });
    assert.deepEqual(transport.calls, [
        { url: 'https://test.dodopayments.com/products/offer_demo', method: 'GET', body: null },
        { url: 'https://test.dodopayments.com/checkouts', method: 'POST', body: {
            product_cart: [{ product_id: offer.id, quantity: 1 }],
            customer: { customer_id: customer.id }, billing_currency: 'USD', confirm: false,
            feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: false },
            return_url: checkoutInput.returnUrl, cancel_url: checkoutInput.cancelUrl,
            metadata: { callery_operation_id: intent.operationId, callery_purpose: intent.purpose },
        } },
    ]);
});

test('allows only the verified live offer and leaves checkout reads available during a pause', async () => {
    const liveScope = { ...scope, environment: 'live' as const };
    const liveOffer = externalReference(liveScope, 'offer', offer.id);
    const liveCheckout = externalReference(liveScope, 'checkout', checkout.id);
    const appOrigin = 'https://app.getcallery.com';
    const live = { ...config, apiKey: 'dodo_live_fixture', environment: 'live' as const, appOrigin };
    const purchase: CheckoutRequest = { ...checkoutInput, offer: liveOffer,
        customer: { email: 'customer@example.test' }, returnUrl: appOrigin, cancelUrl: appOrigin };
    let paused = false;
    const redirectUrl = 'https://checkout.dodopayments.com/session/session_demo';
    const transport = stub([
        product,
        { session_id: liveCheckout.id, checkout_url: redirectUrl },
        product,
        { id: liveCheckout.id, payment_id: null, payment_status: null },
    ]);
    await assert.rejects(createDodoAdapter(live, transport).startCheckout(purchase), /paused/);
    const adapter = createDodoAdapter({ ...live, collectionPolicy: {
        lifetimeOffers: [{ offer: liveOffer, price: purchase.price }], postpaidOffers: [],
        beforeSubmit: async () => { if (paused) throw new PaymentProviderError('preflight_failed', 'Collection is paused.'); },
    } }, transport);
    await assert.rejects(adapter.startCheckout({ ...purchase, price: { currency: 'USD', amountMinor: 650 } }), /outside the verified/);
    assert.equal(transport.calls.length, 0);
    assert.deepEqual(await adapter.startCheckout(purchase), { checkout: liveCheckout, redirectUrl });
    paused = true;
    await assert.rejects(adapter.startCheckout(purchase), { code: 'preflight_failed' });
    assert.equal((await adapter.retrieveCheckout(liveCheckout)).status, 'pending');
    assert.deepEqual(transport.calls.map(call => call.method), ['GET', 'POST', 'GET', 'GET']);
    assert.ok(transport.calls.every(call => new URL(call.url).hostname === 'live.dodopayments.com'));
});

test('rejects a different environment and unexpected redirect targets', async () => {
    const transport = stub([product, { session_id: checkout.id, checkout_url: 'https://checkout.dodopayments.com/session/session_demo' }]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    await assert.rejects(adapter.startCheckout({ ...checkoutInput, offer: { ...offer, environment: 'live' } }), { code: 'invalid_request' });
    await assert.rejects(adapter.startCheckout({ ...checkoutInput, returnUrl: 'https://unrelated.example.com' }), { code: 'invalid_request' });
    assert.equal(transport.calls.length, 0);
    await assert.rejects(adapter.startCheckout(checkoutInput), { code: 'uncertain', reference: checkout });
    assert.equal(transport.calls.length, 2);
});

test('rejects non-Lifetime checkout and unapproved one-time product terms before a write', async () => {
    const transport = stub([
        { ...product, price: { ...product.price, price: 700 } },
        { ...product, price: { ...product.price, tax_inclusive: true } },
        { ...product, price: { ...product.price, pay_what_you_want: true } },
        { ...product, price: { ...product.price, meters: [{}] } },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    await assert.rejects(adapter.startCheckout({ ...checkoutInput, purpose: 'subscription', interval: 'month' }), { code: 'unsupported' });
    assert.equal(transport.calls.length, 0);
    for (let index = 0; index < 4; index++) {
        await assert.rejects(adapter.startCheckout(checkoutInput), { code: 'invalid_request' });
    }
    assert.ok(transport.calls.every(call => call.method === 'GET'));
});

test('fails closed on lost checkout responses without submitting a replacement', async () => {
    const transport = stub([product, new Error('connection lost'), product]);
    await assert.rejects(createDodoAdapter(collectionConfig, transport).startCheckout(checkoutInput), { code: 'uncertain' });
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
});

test('reads checkout and payment evidence without exposing sensitive provider payload fields', async () => {
    const transport = stub([
        { id: checkout.id, payment_id: payment.id, payment_status: 'processing' },
        { ...paymentData, billing: { street: 'synthetic private address' }, payment_provider: 'unrelated-provider' },
        { ...paymentData, refund_status: 'partial' },
        { ...paymentData, tax: null, disputes: [{ dispute_status: 'dispute_opened' }] },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    assert.deepEqual(await adapter.retrieveCheckout(checkout), { checkout, payment, status: 'pending' });
    const confirmed = await adapter.retrievePayment(payment);
    assert.deepEqual(confirmed, {
        payment, customer, checkout, status: 'succeeded', total: { currency: 'USD', amountMinor: 560 }, taxMinor: 60, netMinor: 500,
        correlation: intent, kind: 'one_time', products: [{ offer, quantity: 1 }], servicePeriods: [], reversals: 'none',
    });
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
        { ...paymentData, status: 'failed', payment_link: link, metadata: {} },
        { ...paymentData, status: 'failed', payment_link: link, charge_type: 'renewal', metadata: { ...paymentData.metadata, callery_purpose: 'subscription' } },
        { ...paymentData, status: 'processing', payment_link: link },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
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

test('lists only scoped history candidates and keeps paging past unrelated operations', async () => {
    const listing = { payment_id: payment.id, brand_id: config.brandId, customer: paymentData.customer, metadata: paymentData.metadata };
    const transport = stub([{ items: [{ ...listing, metadata: {} }] }, { items: [listing] }]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const expected = { customer, since: new Date('2026-11-01'), status: 'succeeded' as const, operationId: intent.operationId, limit: 1 };
    assert.deepEqual(await adapter.paymentHistory!.list(expected), { payments: [], nextPage: 1 });
    assert.deepEqual(await adapter.paymentHistory!.list({ ...expected, page: 1 }), { payments: [payment], nextPage: 2 });
    const query = new URL(transport.calls[0].url).searchParams;
    assert.equal(query.get('brand_id'), config.brandId);
    assert.equal(query.get('customer_id'), customer.id);
    assert.equal(query.get('created_at_gte'), expected.since.toISOString());
});

test('derives refund principal only from an exact full refund or a tax-free partial amount', async () => {
    const refund = { refund_id: 'refund_demo', payment_id: payment.id, business_id: config.merchantAccount, status: 'succeeded', amount: 560, currency: 'USD', is_partial: false };
    const transport = stub([
        { ...paymentData, refund_status: 'full', refunds: [refund] },
        { ...paymentData, refund_status: 'partial', refunds: [{ ...refund, is_partial: true, amount: 100 }] },
        { ...paymentData, refund_status: 'partial', total_amount: 500, tax: 0, refunds: [{ ...refund, is_partial: true, amount: 100 }] },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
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
    const history = createDodoAdapter(collectionConfig, transport).reversalHistory!;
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

const postpaidInput: PostpaidCheckoutRequest = {
    operationId: 'postpaid_setup_demo', customer, offer, interval: 'month', mandateOnly: false,
    price: { amountMinor: 900, currency: 'USD' }, returnUrl: checkoutInput.returnUrl, cancelUrl: checkoutInput.cancelUrl,
};
const collectionConfig = { ...config, collectionPolicy: {
    lifetimeOffers: [{ offer, price: checkoutInput.price }],
    postpaidOffers: [postpaidInput, { ...postpaidInput, mandateOnly: true, price: { currency: 'USD', amountMinor: 0 } }],
} };
const postpaidMetadata = (operationId: string, purpose: 'setup' | 'charge') => ({
    callery_postpaid_operation_id: operationId, callery_postpaid_purpose: purpose,
});
const postpaidProduct = {
    ...product, is_recurring: true, price: {
        type: 'recurring_price', currency: 'USD', price: 900, tax_inclusive: false, payment_frequency_count: 1,
        payment_frequency_interval: 'Month', subscription_period_count: 20, subscription_period_interval: 'Year',
    },
};
const postpaidMandate = {
    ...mandate, quantity: 1, currency: 'USD', billing_mode: 'normal', tax_inclusive: false, created_at: '2026-11-01T00:00:00Z',
    addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
    metadata: { ...postpaidMetadata(postpaidInput.operationId, 'setup'), unrelated_flag: true, unrelated_count: 2 },
};
const postpaidInitialPayment = {
    ...paymentData, subscription_id: authorization.id, subscription_ids: [authorization.id], charge_type: 'new',
    total_amount: 972, tax: 72, metadata: postpaidMandate.metadata,
};

test('requires an exact monthly postpaid product with a term beyond the first month', async () => {
    const transport = stub([
        { ...postpaidProduct, price: { ...postpaidProduct.price, payment_frequency_interval: 'Year' } },
        { ...postpaidProduct, price: { ...postpaidProduct.price, subscription_period_count: 1, subscription_period_interval: 'Month' } },
        { ...postpaidProduct, price: { ...postpaidProduct.price, type: 'usage_based_price' } },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    for (let index = 0; index < 3; index++) {
        await assert.rejects(adapter.postpaid!.startCheckout(postpaidInput), { code: 'invalid_request' });
    }
    assert.ok(transport.calls.every(call => call.method === 'GET'));
});

test('starts an exact paid initial postpaid checkout and reads its owned saved authorization', async () => {
    const redirectUrl = 'https://test.checkout.dodopayments.com/session/session_demo';
    const transport = stub([postpaidProduct, { session_id: checkout.id, checkout_url: redirectUrl }, postpaidInitialPayment, postpaidMandate]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    assert.deepEqual(await adapter.postpaid!.startCheckout(postpaidInput), { checkout, redirectUrl });
    assert.deepEqual(transport.calls[1], { url: 'https://test.dodopayments.com/checkouts', method: 'POST', body: {
        product_cart: [{ product_id: offer.id, quantity: 1 }], customer: { customer_id: customer.id }, billing_currency: 'USD', confirm: false,
        feature_flags: { allow_currency_selection: false, allow_discount_code: false, always_create_new_customer: false },
        return_url: postpaidInput.returnUrl, cancel_url: postpaidInput.cancelUrl,
        metadata: postpaidMetadata(postpaidInput.operationId, 'setup'), allowed_payment_method_types: ['credit', 'debit'],
        subscription_data: { on_demand: { mandate_only: false, product_price: 900, product_currency: 'USD' } },
    } });
    const evidence = await adapter.retrievePayment(payment);
    assert.equal(evidence.netMinor, 900);
    assert.equal(evidence.kind, 'on_demand');
    assert.equal(evidence.correlation, undefined);
    assert.deepEqual(evidence.checkout, checkout);
    assert.deepEqual(evidence.authorization, authorization);
    assert.deepEqual(evidence.servicePeriods, []);
    assert.deepEqual(evidence.postpaidCorrelation, { operationId: postpaidInput.operationId, purpose: 'setup' });
    assert.deepEqual(await adapter.postpaid!.retrieveAuthorization(authorization), {
        authorization, customer, offer, status: 'ready', operationId: postpaidInput.operationId,
        hasPaymentMethod: true, createdAt: postpaidMandate.created_at,
    });
});

test('a new Founder mandate can be found by its exact setup operation before the customer is known', async () => {
    const metadata = { ...postpaidMetadata('grant-setup', 'setup'), callery_founder_setup_id: 'grant-binding' };
    const match = { ...postpaidMandate, metadata };
    const transport = stub([{ items: [postpaidMandate, match] }, match]);
    const api = createDodoAdapter(collectionConfig, transport).postpaid!;
    const since = new Date('2026-11-01T12:00:00Z');
    assert.deepEqual(await api.listFounderSetups!('grant-setup', since, 24, 0), { authorizations: [authorization] });
    const query = new URL(transport.calls[0].url).searchParams;
    assert.equal(query.has('customer_id'), false);
    assert.equal(query.get('created_at_gte'), since.toISOString());
    assert.equal(query.get('brand_id'), collectionConfig.brandId);
    assert.equal((await api.retrieveAuthorization(authorization)).founderSetupId, 'grant-binding');
});

test('a documented Dodo checkout policy refusal releases the local attempt while ambiguous errors stay fenced', async () => {
    const transport = stub([
        postpaidProduct, Response.json({ code: 'CART_AMOUNT_EXCEEDS_LIMIT' }, { status: 422 }),
        postpaidProduct, Response.json({ code: 'UNFAMILIAR_ERROR' }, { status: 422 }),
        postpaidProduct, Response.json({ code: 'CART_AMOUNT_EXCEEDS_LIMIT' }, { status: 503 }),
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    await assert.rejects(adapter.postpaid!.startCheckout(postpaidInput), { code: 'preflight_failed' });
    await assert.rejects(adapter.postpaid!.startCheckout(postpaidInput), { code: 'uncertain' });
    await assert.rejects(adapter.postpaid!.startCheckout(postpaidInput), { code: 'uncertain' });
});

test('starts Lifetime postpaid setup as a saved mandate with zero initial charge', async () => {
    const redirectUrl = 'https://test.checkout.dodopayments.com/session/session_demo';
    const transport = stub([
        { ...postpaidProduct, price: { ...postpaidProduct.price, price: 0 } }, { session_id: checkout.id, checkout_url: redirectUrl },
        { ...postpaidInitialPayment, total_amount: 0, tax: 0, is_update_payment_method: true },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const setup = { ...postpaidInput, mandateOnly: true, price: { amountMinor: 0, currency: 'USD' } };
    assert.deepEqual(await adapter.postpaid!.startCheckout(setup), { checkout, redirectUrl });
    const body = transport.calls[1].body as { subscription_data: unknown };
    assert.deepEqual(body.subscription_data, { on_demand: { mandate_only: true } });
    const confirmation = await adapter.retrievePayment(payment);
    assert.equal(confirmation.netMinor, 0);
    assert.equal(confirmation.kind, 'authorization');
    assert.deepEqual(confirmation.authorization, authorization);
});

test('Lifetime setup recovery separates the consumed checkout, a provider action link and terminal authorization', async () => {
    const setup = { ...postpaidInitialPayment, total_amount: 0, tax: 0, is_update_payment_method: true, status: 'failed' };
    const action = 'https://test.checkout.dodopayments.com/pay/payment_demo';
    const transport = stub([
        { ...setup, payment_link: 'https://test.checkout.dodopayments.com/session/session_demo' },
        { ...setup, payment_link: action }, { ...setup, payment_link: 'https://checkout.dodopayments.com/pay/payment_demo' },
        { ...postpaidMandate, status: 'failed' },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const consumed = await adapter.retrievePayment(payment);
    assert.equal(consumed.postpaidSetupNoContinuation, true);
    assert.equal(consumed.customerActionUrl, undefined);
    const continuation = await adapter.retrievePayment(payment);
    assert.equal(continuation.postpaidSetupNoContinuation, undefined);
    assert.equal(continuation.customerActionUrl, action);
    const unexpected = await adapter.retrievePayment(payment);
    assert.equal(unexpected.postpaidSetupNoContinuation, undefined);
    assert.equal(unexpected.customerActionUrl, undefined);
    assert.equal((await adapter.postpaid!.retrieveAuthorization(authorization)).terminal, true);
});

test('submits the exact postpaid threshold and combined renewal, scoped to the same consent and without wallet credit', async () => {
    const transport = stub([
        postpaidMandate, { payment_id: 'threshold_payment' }, postpaidMandate, { payment_id: 'renewal_payment' },
        mandate, { ...postpaidMandate, has_payment_method: false },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const submit = { customer, authorization, offer, purchaseOperationId: postpaidInput.operationId };
    for (const charge of [{ id: 'threshold', amountMinor: 800 }, { id: 'renewal', amountMinor: 1115 }]) {
        const { id, amountMinor } = charge;
        const result = await adapter.postpaid!.charge({ ...submit, operationId: id, amount: { amountMinor, currency: 'USD' } });
        assert.deepEqual(result, externalReference(scope, 'payment', `${id}_payment`));
        assert.deepEqual(transport.calls.at(-1), { url: `https://test.dodopayments.com/subscriptions/${authorization.id}/charge`, method: 'POST', body: {
            product_price: amountMinor, product_currency: 'USD', metadata: postpaidMetadata(id, 'charge'),
            customer_balance_config: { allow_customer_credits_purchase: false, allow_customer_credits_usage: false },
        } });
    }
    await assert.rejects(adapter.postpaid!.charge({ ...submit, operationId: 'wrong-mandate', amount: postpaidInput.price }), { code: 'invalid_request' });
    await assert.rejects(adapter.postpaid!.charge({ ...submit, operationId: 'missing-card', amount: postpaidInput.price }), { code: 'unsupported' });
    assert.deepEqual(transport.calls.map(call => call.method), ['GET', 'POST', 'GET', 'POST', 'GET', 'GET']);
});

test('recovers exact postpaid operations, with payment history, status, and hosted continuation fenced by scope', async () => {
    const chargeMetadata = postpaidMetadata('charge_operation', 'charge');
    const failedCharge = {
        ...postpaidInitialPayment, checkout_session_id: null, charge_type: 'on_demand', status: 'requires_customer_action',
        payment_link: 'https://test.checkout.dodopayments.com/pay/payment_demo', metadata: chargeMetadata,
        created_at: '2026-11-01T00:00:00Z', invoice_id: 'invoice_demo',
    };
    const paymentRow = { payment_id: payment.id, brand_id: config.brandId, customer: paymentData.customer };
    const transport = stub([
        { items: [{ ...paymentRow, metadata: paymentData.metadata }] }, { items: [{ ...paymentRow, metadata: chargeMetadata }] },
        { items: [postpaidMandate, mandate] }, failedCharge, { ...failedCharge, subscription_ids: ['different_mandate'] },
        { ...failedCharge, service_periods: [{ subscription_id: authorization.id, starts_at: '2026-11-01T00:00:00Z', ends_at: '2026-12-01T00:00:00Z' }] },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const since = new Date('2026-11-01');
    assert.deepEqual(await adapter.postpaid!.listPayments({ operationId: 'charge_operation', since, limit: 1 }), { payments: [], nextPage: 1 });
    assert.deepEqual(await adapter.postpaid!.listPayments({ customer, authorization, operationId: 'charge_operation', since, limit: 1, page: 1 }), {
        payments: [payment], nextPage: 2,
    });
    assert.deepEqual(await adapter.postpaid!.listAuthorizations(customer, since), { authorizations: [authorization] });
    const query = new URL(transport.calls[1].url).searchParams;
    assert.equal(query.get('customer_id'), customer.id);
    assert.equal(query.get('subscription_id'), authorization.id);
    assert.equal(query.get('brand_id'), config.brandId);
    const evidence = await adapter.retrievePayment(payment);
    assert.equal(evidence.status, 'action_required');
    assert.equal(evidence.customerActionUrl, failedCharge.payment_link);
    assert.equal(evidence.invoiceReference, failedCharge.invoice_id);
    assert.equal(evidence.createdAt, failedCharge.created_at);
    assert.deepEqual(evidence.postpaidCorrelation, { operationId: 'charge_operation', purpose: 'charge' });
    assert.deepEqual(evidence.authorization, authorization);
    const inconsistent = await adapter.retrievePayment(payment);
    assert.equal(inconsistent.kind, 'unknown');
    assert.equal(inconsistent.authorization, undefined);
    assert.equal(inconsistent.customerActionUrl, undefined);
    const contradictoryPeriod = await adapter.retrievePayment(payment);
    assert.equal(contradictoryPeriod.kind, 'unknown');
    assert.equal(contradictoryPeriod.authorization, undefined);
});

test('only a terminal soft postpaid decline with no continuation link permits another charge on hold', async () => {
    const failure = {
        ...postpaidInitialPayment, checkout_session_id: null, charge_type: 'on_demand', status: 'failed',
        error_code: 'INSUFFICIENT_FUNDS', metadata: postpaidMetadata('charge_operation', 'charge'),
    };
    const onHold = { ...postpaidMandate, status: 'on_hold' };
    const transport = stub([
        failure, { ...failure, error_code: 'STOLEN_CARD' }, { ...failure, status: 'processing' },
        { ...failure, payment_link: 'https://test.checkout.dodopayments.com/pay/payment_demo' },
        { ...failure, payment_link: 'https://checkout.dodopayments.com/pay/payment_demo' },
        onHold, onHold, { payment_id: payment.id },
    ]);
    const adapter = createDodoAdapter(collectionConfig, transport);
    const retryable = await adapter.retrievePayment(payment);
    assert.equal(retryable.postpaidRetryable, true);
    assert.equal(retryable.postpaidChargeNoContinuation, true);
    const hardFailure = await adapter.retrievePayment(payment);
    assert.equal(hardFailure.postpaidRetryable, undefined);
    assert.equal(hardFailure.postpaidChargeNoContinuation, true);
    assert.equal((await adapter.retrievePayment(payment)).postpaidRetryable, undefined);
    assert.equal((await adapter.retrievePayment(payment)).postpaidRetryable, undefined);
    const malformedLink = await adapter.retrievePayment(payment);
    assert.equal(malformedLink.customerActionUrl, undefined);
    assert.equal(malformedLink.postpaidRetryable, undefined);
    assert.equal(malformedLink.postpaidChargeNoContinuation, undefined);
    assert.equal((await adapter.postpaid!.retrieveAuthorization(authorization)).status, 'unavailable');
    const result = await adapter.postpaid!.charge({
        customer, offer, authorization, purchaseOperationId: postpaidInput.operationId,
        operationId: 'confirmed-retry', amount: postpaidInput.price,
    });
    assert.deepEqual(result, payment);
    assert.equal(transport.calls.filter(call => call.method === 'POST').length, 1);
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
