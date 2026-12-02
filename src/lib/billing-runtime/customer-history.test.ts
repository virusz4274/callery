import assert from 'node:assert/strict';
import test from 'node:test';
import { externalReference, type PaymentProviderAdapter, type PaymentSnapshot } from '@/lib/billing/providers/contract';
import { listCustomerPaymentHistory } from './customer-history';

const scope = { provider: 'dodo', merchantAccount: 'merchant-fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'customer-fixture');
const payment = externalReference(scope, 'payment', 'payment-fixture');

function adapter(patch: Partial<PaymentSnapshot> = {}): PaymentProviderAdapter {
    const unexpected = async () => assert.fail('History should only read payments.');
    return {
        scope, startCheckout: unexpected, retrieveCheckout: unexpected, verifyWebhook: unexpected,
        paymentHistory: { list: async input => {
            assert.deepEqual(input, { customer, limit: 12, page: 1 });
            return { payments: [payment], nextPage: 2 };
        } },
        retrievePayment: async () => ({
            payment, customer, kind: 'on_demand', status: 'succeeded', total: { currency: 'USD', amountMinor: 1000 },
            postpaidCorrelation: { operationId: 'collection-fixture', purpose: 'charge' },
            createdAt: '2026-11-01T00:00:00.000Z', reversals: 'none', products: [], servicePeriods: [], ...patch,
        }),
    };
}

test('Dodo history returns a paginated display row for an owned payment', async () => {
    const result = await listCustomerPaymentHistory(adapter(), customer, 12, 1);
    assert.equal(result.nextPage, 2);
    assert.equal(result.invoices[0].status, 'Paid');
    assert.equal(result.invoices[0].amount, 10);
    assert.notEqual(result.invoices[0].id, payment.id);
});

test('Dodo history rejects a payment owned by another customer', async () => {
    const wrong = externalReference(scope, 'customer', 'unrelated-customer');
    await assert.rejects(listCustomerPaymentHistory(adapter({ customer: wrong }), customer, 12, 1), /could not be verified/);
});

test('Dodo history excludes payment-method authorizations and preserves pagination', async () => {
    const result = await listCustomerPaymentHistory(adapter({ kind: 'authorization' }), customer, 12, 1);
    assert.deepEqual(result, { invoices: [], nextPage: 2 });
});
