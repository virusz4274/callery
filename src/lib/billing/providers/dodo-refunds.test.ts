import test from 'node:test';
import assert from 'node:assert/strict';
import { createDodoAdapter } from './dodo';
import { externalReference } from './contract';

const config = { environment: 'test', merchantAccount: 'fixture_business', brandId: 'fixture_brand', apiKey: 'dodo_test_fixture',
    webhookSecret: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'), appOrigin: 'https://checkout-fixture.example.test' } as const;
const operationId = '757b36b3-8661-43f6-8af0-2f1e07f54c42';
const row = { brand_id: config.brandId, business_id: config.merchantAccount, payment_id: 'pay_original', refund_id: 'refund_original',
    customer: { customer_id: 'customer_owner' }, is_partial: false, created_at: '2026-11-18T20:00:00Z',
    amount: 550, currency: 'USD', status: 'succeeded', metadata: { callery_refund_operation: operationId } };

test('Dodo full refund posts one scoped original payment and retrieves distinct amount and terminal evidence', async () => {
    const calls: { method?: string; url: string; body?: unknown }[] = [];
    const adapter = createDodoAdapter(config, { fetch: async (input, init) => {
        calls.push({ method: init?.method, url: String(input), ...((init?.body) ? { body: JSON.parse(String(init.body)) } : {}) });
        return Response.json(row);
    } });
    const payment = externalReference(adapter.scope, 'payment', row.payment_id), customer = externalReference(adapter.scope, 'customer', row.customer.customer_id);
    const ref = await adapter.refunds!.createFull!({ payment, customer, operationId });
    assert.deepEqual(await adapter.refunds!.retrieve(ref), { refund: ref, payment, customer, operationId, full: true, status: 'reversed', amount: { amountMinor: 550, currency: 'USD' } });
    assert.deepEqual(calls, [
        { method: 'POST', url: 'https://test.dodopayments.com/refunds', body: { payment_id: row.payment_id, metadata: { callery_refund_operation: operationId } } },
        { method: 'GET', url: `https://test.dodopayments.com/refunds/${row.refund_id}` },
    ]);
});

test('refund validation rejects unrelated provider responses and disables unaccepted live creation before a request', async () => {
    const adapter = createDodoAdapter(config, { fetch: async () => Response.json({ ...row, brand_id: 'other_brand' }) });
    const payment = externalReference(adapter.scope, 'payment', row.payment_id), customer = externalReference(adapter.scope, 'customer', row.customer.customer_id);
    await assert.rejects(adapter.refunds!.createFull!({ payment, customer, operationId }), { code: 'uncertain' });
    await assert.rejects(adapter.refunds!.retrieve(externalReference(adapter.scope, 'refund', row.refund_id)), { code: 'invalid_response' });

    const live = createDodoAdapter({ ...config, environment: 'live', apiKey: 'dodo_live_fixture', appOrigin: 'https://app.getcallery.com' }, {
        fetch: async (input, init) => {
            assert.equal(init?.method, 'GET');
            assert.equal(String(input), 'https://live.dodopayments.com/refunds/refund_original');
            return Response.json(row);
        },
    });
    assert.equal(live.refunds?.createFull, undefined);
    assert.equal((await live.refunds!.retrieve(externalReference(live.scope, 'refund', row.refund_id))).status, 'reversed');
});

test('an accepted operator refund can submit when live checkout is paused and expires without a second POST', async () => {
    let now = Date.parse('2026-11-18T20:00:00Z');
    const validUntil = '2026-11-18T21:00:00Z';
    const requests: string[] = [];
    const adapter = createDodoAdapter({ ...config, environment: 'live', apiKey: 'dodo_live_fixture', appOrigin: 'https://app.getcallery.com',
        newCollectionEnabled: false, walletRefundPolicy: { validUntil } }, { now: () => now, fetch: async (input, init) => {
        requests.push(String(input));
        assert.equal(init?.method, 'POST');
        assert.deepEqual(JSON.parse(String(init?.body)), { payment_id: row.payment_id, metadata: { callery_refund_operation: operationId } });
        return Response.json(row);
    } });
    const payment = externalReference(adapter.scope, 'payment', row.payment_id), customer = externalReference(adapter.scope, 'customer', row.customer.customer_id);
    const result = await adapter.refunds!.createFull!({ payment, customer, operationId });
    assert.deepEqual(result, externalReference(adapter.scope, 'refund', row.refund_id));
    now = Date.parse(validUntil);
    await assert.rejects(adapter.refunds!.createFull!({ payment, customer, operationId }), { code: 'preflight_failed' });
    assert.deepEqual(requests, ['https://live.dodopayments.com/refunds']);
});

test('an uncertain refund is discovered only within its original customer, payment, and business', async () => {
    const since = new Date('2026-11-18T19:55:00Z');
    const adapter = createDodoAdapter(config, { fetch: async input => {
        const url = new URL(String(input));
        assert.equal(url.pathname, '/refunds');
        assert.equal(url.searchParams.get('customer_id'), row.customer.customer_id);
        assert.equal(url.searchParams.get('created_at_gte'), since.toISOString());
        return Response.json({ items: [row, { ...row, refund_id: 'elsewhere', business_id: 'another_business' },
            { ...row, refund_id: 'another_refund', payment_id: 'another_payment' }] });
    } });
    const payment = externalReference(adapter.scope, 'payment', row.payment_id), customer = externalReference(adapter.scope, 'customer', row.customer.customer_id);
    assert.deepEqual(await adapter.refunds!.listForPayment!({ payment, customer, since }), [externalReference(adapter.scope, 'refund', row.refund_id)]);
});
