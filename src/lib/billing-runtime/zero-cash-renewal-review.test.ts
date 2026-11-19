import assert from 'node:assert/strict';
import test from 'node:test';
import { randomUUID } from 'node:crypto';
import { MongoClient } from 'mongodb';
import type { User } from '@/lib/db/types';
import { Collections } from '@/lib/mongodb';
import { prepareOfferPublication } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import { createDodoAdapter } from '@/lib/billing/providers/dodo';
import { userFixture } from '@/lib/stripe/test-support';
import { reviewZeroCashRenewal } from './zero-cash-renewal-review';

const mongo = process.env.VOSIFT_TEST_MONGODB_URI;
const scope = { provider: 'dodo', merchantAccount: 'renewal_review_fixture', environment: 'test' } as const;
const customer = externalReference(scope, 'customer', 'buyer');
const offer = externalReference(scope, 'offer', 'standard_yearly');
const subscription = externalReference(scope, 'subscription', 'yearly_contract');
const payment = externalReference(scope, 'payment', 'last_payment');
const invoice = externalReference(scope, 'invoice', 'zero_cash_renewal');

test('manual evidence follows the saved yearly boundary and leaves coverage, wallet, and usage untouched', { skip: !mongo }, async () => {
    const client = await MongoClient.connect(mongo!);
    const db = client.db(`callery_zero_cash_${randomUUID().replaceAll('-', '')}`);
    try {
        const users = db.collection<User>(Collections.USERS);
        const draft = prepareOfferPublication({ offers: [{ key: 'standard', name: 'Standard', description: '', features: [], interval: 'year',
            amountMinor: 3000, storageBytes: 1000, weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02',
            transcriptionCentsPerWeightedBlock: '0.25' }], bindings: [{ key: 'standard', productId: offer.id }] }, scope).offers[0];
        const start = new Date('2024-02-29T05:00:00Z'), end = new Date('2025-02-28T05:00:00Z');
        const newEnd = '2026-02-28T05:00:00.000Z', now = new Date('2025-03-01T00:00:00Z');
        const user = userFixture({ billingProviderSelection: 'dodo', localBilling: { version: 1, contractId: 'existing', source: 'subscription',
            state: 'active', customer, offer, subscription, initialPayment: payment, terms: draft, tariffs: draft.tariffs, allowance: draft.allowance,
            activatedAt: start, paidThrough: { start, end, payment } } });
        await users.insertOne(user);
        const original = await users.findOne({ _id: user._id });
        const paths: string[] = [];
        let changeDuringRead = false;
        const adapter = createDodoAdapter({ merchantAccount: scope.merchantAccount, environment: scope.environment, brandId: 'fixture_brand',
            apiKey: 'example-only', webhookSecret: `whsec_${Buffer.from('synthetic zero cash review').toString('base64')}`,
            appOrigin: 'https://app.example.test' }, { fetch: async (request, options) => {
            const path = new URL(String(request)).pathname;
            paths.push(path);
            assert.equal(options?.method, 'GET');
            if (path === `/billing/invoices/${invoice.id}`) {
                return Response.json({ invoice_id: invoice.id, business_id: scope.merchantAccount, customer: { customer_id: customer.id },
                    subscription_ids: [subscription.id], status: 'paid', created_at: end.toISOString(), finalized_at: end.toISOString(),
                    billing_mode: 'normal', collection_method: 'auto_charge', currency: 'USD', credits: -3000, discount_ids: [],
                    amount_due: 0, amount_paid: 0, amount_refunded: 0, retry_count: 0, total_amount: 3000, tax: 0, tags: [], refund_ids: [],
                    frequency: { type: 'recurring', interval: 'Year', count: 1 }, payments: [],
                    lines: [{ kind: 'subscription', product_id: offer.id, subscription_id: subscription.id,
                        period_start: end.toISOString(), period_end: newEnd, quantity: 1, unit_amount: 3000,
                        amount: 3000, tax: 0, tax_inclusive: false }] });
            }
            assert.equal(path, `/subscriptions/${subscription.id}`);
            if (changeDuringRead) await users.updateOne({ _id: user._id }, { $set: { 'localBilling.cancelAtPeriodEnd': true } });
            return Response.json({ subscription_id: subscription.id, brand_id: 'fixture_brand', customer: { customer_id: customer.id },
                product_id: offer.id, on_demand: false, status: 'active', cancel_at_next_billing_date: false, next_billing_date: newEnd,
                previous_billing_date: end.toISOString(), has_payment_method: true, metadata: {}, billing_mode: 'normal',
                payment_frequency_interval: 'Year', payment_frequency_count: 1, quantity: 1, currency: 'USD', addons: [], meters: [],
                credit_entitlement_cart: [], meter_credit_entitlement_cart: [] });
        } });
        assert.deepEqual(await reviewZeroCashRenewal(db, adapter, 'another_subject', invoice, now), { state: 'needs_review', reason: 'account_not_eligible' });
        assert.deepEqual(await reviewZeroCashRenewal(db, adapter, user.authSubject, invoice, start), { state: 'needs_review', reason: 'boundary_unavailable' });
        assert.deepEqual(paths, []);
        const report = await reviewZeroCashRenewal(db, adapter, user.authSubject, invoice, now);
        assert.equal(report.state, 'evidence_verified');
        assert.equal(report.reviewReason, 'invoice_origin_unverified');
        assert.deepEqual(report.period, { startsAt: end.toISOString(), endsAt: newEnd });
        assert.deepEqual(await users.findOne({ _id: user._id }), original);
        assert.deepEqual((await db.listCollections().toArray()).map(row => row.name), [Collections.USERS]);
        changeDuringRead = true;
        assert.deepEqual(await reviewZeroCashRenewal(db, adapter, user.authSubject, invoice, now), { state: 'needs_review', reason: 'account_changed' });
        assert.deepEqual((await users.findOne({ _id: user._id }))?.localBilling?.paidThrough, { start, end, payment });
    } finally {
        await db.dropDatabase();
        await client.close();
    }
});
