import assert from 'node:assert/strict';
import test from 'node:test';
import { externalReference, type MeteredRenewalTarget, type RenewalRecoveryTarget } from './contract';
import { createDodoAdapter } from './dodo';

const scope = { provider: 'dodo', merchantAccount: 'business_demo', environment: 'test' } as const;
const brandId = 'brand_demo';
const buyer = externalReference(scope, 'customer', 'buyer');
const offer = externalReference(scope, 'offer', 'monthly_plan');
const subscription = externalReference(scope, 'subscription', 'standard_subscription');
const paymentRef = externalReference(scope, 'payment', 'renewal_payment');
const invoiceId = 'renewal_invoice';
const seller = scope.merchantAccount;
const startsAt = '2026-10-31T00:00:00Z', endsAt = '2026-11-30T00:00:00Z';
const target: RenewalRecoveryTarget = { customer: buyer, subscription, offer, startsAt, endsAt, interval: 'month', principal: { currency: 'USD', amountMinor: 1000 } };
const config = {
    merchantAccount: seller, brandId, environment: scope.environment, apiKey: 'example-only',
    webhookSecret: `whsec_${Buffer.from('synthetic renewal webhook fixture').toString('base64')}`, appOrigin: 'https://app.example.test',
};

function fixture(netMinor = 600) {
    const tax = netMinor ? 30 : 0;
    const total = netMinor + tax;
    const customer = { customer_id: buyer.id };
    const discounts = [{ discount_id: 'retail_discount', business_id: seller, restricted_to: [offer.id] }];
    return {
        payment: {
            payment_id: paymentRef.id, business_id: seller, brand_id: brandId, customer, currency: 'USD',
            total_amount: total, tax, status: 'succeeded', metadata: {}, invoice_id: invoiceId, discounts,
            subscription_id: subscription.id, subscription_ids: [subscription.id], charge_type: 'renewal',
            is_multi_subscription: false, includes_usage: false, is_update_payment_method: false,
            refunds: [], disputes: [], service_periods: [{ subscription_id: subscription.id, starts_at: startsAt, ends_at: endsAt, proration_factor: '1' }],
        },
        subscription: {
            subscription_id: subscription.id, brand_id: brandId, customer, product_id: offer.id,
            on_demand: false, status: 'active', cancel_at_next_billing_date: false, next_billing_date: endsAt,
            has_payment_method: true, metadata: {}, billing_mode: 'normal', payment_frequency_interval: 'Month', payment_frequency_count: 1,
            quantity: 1, currency: 'USD', addons: [], meters: [], credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
        },
        invoice: {
            invoice_id: invoiceId, business_id: seller, customer, subscription_ids: [subscription.id], status: 'paid',
            finalized_at: startsAt, billing_mode: 'normal', collection_method: 'auto_charge', currency: 'USD', credits: 0,
            discount_ids: [discounts[0].discount_id], amount_due: 0, amount_paid: total, amount_refunded: 0, total_amount: total, tax,
            tags: [], refund_ids: [], frequency: { type: 'recurring', interval: 'Month', count: 1 },
            lines: [{ kind: 'subscription', product_id: offer.id, subscription_id: subscription.id, period_start: startsAt,
                period_end: endsAt, quantity: 1, unit_amount: target.principal.amountMinor, amount: netMinor, tax, tax_inclusive: false }],
            payments: [{ payment_id: paymentRef.id, amount: total, status: 'succeeded' }],
        },
    };
}

function transport(...rows: object[]) {
    const paths: string[] = [];
    const adapter = createDodoAdapter(config, { fetch: async (input, options) => {
        const url = new URL(String(input));
        assert.equal(url.origin, 'https://test.dodopayments.com');
        assert.equal(options?.method, 'GET');
        paths.push(url.pathname);
        const body = rows.shift();
        assert.ok(body);
        return Response.json(body);
    } });
    return { paths, adapter, verify: adapter.recurring!.verifyDiscountedRenewal! };
}

test('a scoped automatic renewal invoice verifies positive discounts and documented zero-dollar payments with exact service periods', async () => {
    for (const netMinor of [600, 0]) {
        const row = fixture(netMinor);
        const { paths, adapter, verify } = transport(row.payment, row.payment, row.subscription, row.invoice);
        const payment = await adapter.retrievePayment(paymentRef);
        assert.equal(await verify(target, payment), true);
        assert.deepEqual(paths, [`/payments/${paymentRef.id}`, `/payments/${paymentRef.id}`, `/subscriptions/${subscription.id}`, `/billing/invoices/${invoiceId}`]);
    }
});

const meteredTarget: MeteredRenewalTarget = {
    ...target,
    usageStartsAt: '2026-09-30T00:00:00Z',
    usageEndsAt: startsAt,
    usageMeters: {
        transcription: { meterId: 'audio_meter', unitAmountDecimal: '0.15' },
        storage: { meterId: 'storage_meter', unitAmountDecimal: '0.025' },
    },
};

function meteredRenewalFixture(audio: number, storage: number, baseMinor = 1000) {
    const typedTarget = { ...meteredTarget, principal: { ...meteredTarget.principal, amountMinor: baseMinor } };
    const usageMinor = audio + storage;
    const row = fixture(baseMinor + usageMinor);
    const meters = Object.values(typedTarget.usageMeters).map(meter => ({
        meter_id: meter.meterId, currency: 'USD', price_per_unit: meter.unitAmountDecimal, free_threshold: 0,
    }));
    const history = { items: [{ start_date: typedTarget.usageStartsAt, end_date: typedTarget.usageEndsAt,
        meters: meters.map((meter, index) => {
            const charge = index === 0 ? audio : storage;
            const units = String(Math.floor(charge / Number(meter.price_per_unit)));
            return { id: meter.meter_id, currency: meter.currency, price_per_unit: meter.price_per_unit,
                free_threshold: meter.free_threshold, chargeable_units: units, consumed_units: units, total_price: charge };
        }) }] };
    const line = { ...row.invoice.lines[0], amount: baseMinor, unit_amount: baseMinor };
    return {
        target: typedTarget, history,
        payment: { ...row.payment, includes_usage: usageMinor > 0, discounts: [] },
        subscription: { ...row.subscription, previous_billing_date: startsAt, recurring_pre_tax_amount: baseMinor, meters },
        invoice: { ...row.invoice, discount_ids: [], lines: [
            ...(baseMinor ? [line] : []),
            ...[audio, storage].filter(amount => amount > 0).map((amount, index) => ({
                ...line, kind: 'meter', amount, unit_amount: amount, tax: !baseMinor && index === 0 ? line.tax : 0,
                period_start: typedTarget.usageStartsAt, period_end: typedTarget.usageEndsAt,
            })),
        ] },
    };
}

test('verifies base and exact prior-cycle metered renewal evidence, including positive usage on zero base', async () => {
    for (const row of [meteredRenewalFixture(15, 5), meteredRenewalFixture(15, 0, 0), meteredRenewalFixture(0, 0)]) {
        const { paths, adapter } = transport(row.payment, row.payment, row.subscription, row.history, row.invoice);
        const payment = await adapter.retrievePayment(paymentRef);
        assert.equal(payment.kind, 'renewal');
        assert.equal(payment.servicePeriods.length, 1);
        const [audio, storage] = row.history.items[0].meters;
        assert.deepEqual(await adapter.recurring!.verifyMeteredRenewal!(row.target, payment), {
            usageMinor: payment.netMinor! - row.target.principal.amountMinor,
            quantities: { transcription: Number(audio.chargeable_units), storage: Number(storage.chargeable_units) },
        });
        assert.deepEqual(paths, [
            `/payments/${paymentRef.id}`, `/payments/${paymentRef.id}`, `/subscriptions/${subscription.id}`,
            `/subscriptions/${subscription.id}/usage-history`,
            `/billing/invoices/${invoiceId}`,
        ]);
    }
});

test('quantifies metered usage that rounds to zero even when the provider charged only the base', async () => {
    const row = meteredRenewalFixture(0, 0);
    const [period] = row.history.items;
    const [audio, storage] = period.meters;
    const subCent = { ...audio, chargeable_units: '1', consumed_units: '1' };
    const { adapter } = transport(row.payment, row.payment, row.subscription,
        { items: [{ ...period, meters: [subCent, storage] }] }, row.invoice);
    assert.deepEqual(await adapter.recurring!.verifyMeteredRenewal!(row.target, await adapter.retrievePayment(paymentRef)), {
        usageMinor: 0, quantities: { transcription: 1, storage: 0 },
    });
    const empty = transport(row.payment, row.payment, row.subscription, { items: [] }, row.invoice);
    assert.deepEqual(await empty.adapter.recurring!.verifyMeteredRenewal!(row.target, await empty.adapter.retrievePayment(paymentRef)), {
        usageMinor: 0, quantities: { transcription: 0, storage: 0 },
    });
});

test('rejects mismatched usage-period, unknown meters, provider invoice drift and usage-only payments', async () => {
    const row = meteredRenewalFixture(15, 5);
    const [period] = row.history.items;
    const [meter, otherMeter] = period.meters;
    const [base, usage, otherUsage] = row.invoice.lines;
    for (const proof of [
        { history: { items: [{ ...period, start_date: '2026-10-01T00:00:00Z' }] }, invoice: row.invoice },
        { history: { items: [{ ...period, meters: [{ ...meter, id: 'other_meter' }, otherMeter] }] }, invoice: row.invoice },
        { history: { items: [{ ...period, meters: [{ ...meter, total_price: 10 }, otherMeter] }] }, invoice: row.invoice },
        { history: row.history, invoice: { ...row.invoice, lines: [base, { ...usage, kind: 'credit_overage' }, otherUsage] } },
        { history: row.history, invoice: { ...row.invoice, lines: [base, { ...usage, amount: 14, unit_amount: 14 }, otherUsage] } },
    ]) {
        const { adapter } = transport(row.payment, row.payment, row.subscription, proof.history, proof.invoice);
        assert.equal(await adapter.recurring!.verifyMeteredRenewal!(row.target, await adapter.retrievePayment(paymentRef)), null);
    }
    const { paths, adapter } = transport({ ...row.payment, service_periods: [] });
    const noService = await adapter.retrievePayment(paymentRef);
    assert.deepEqual(noService.servicePeriods, []);
    assert.equal(await adapter.recurring!.verifyMeteredRenewal!(row.target, noService), null);
    assert.deepEqual(paths, [`/payments/${paymentRef.id}`]);
});

test('zero-base no-payment rollover requires contiguous active subscription and no preceding provider usage', async () => {
    const zero = meteredRenewalFixture(0, 0, 0);
    for (const history of [{ items: [] }, zero.history]) {
        const { adapter, paths } = transport(zero.subscription, history);
        const proof = await adapter.recurring!.verifyZeroMeteredRenewal!(zero.target);
        assert.equal(proof?.currentPeriodStartsAt, startsAt);
        assert.equal(proof?.nextBillingAt, endsAt);
        assert.deepEqual(paths, [`/subscriptions/${subscription.id}`, `/subscriptions/${subscription.id}/usage-history`]);
    }
    const positive = meteredRenewalFixture(15, 0, 0);
    const [period] = zero.history.items;
    for (const history of [
        positive.history,
        { items: [{ ...period, start_date: '2026-09-29T00:00:00Z' }] },
        { items: [period, period] },
    ]) {
        const { adapter } = transport(zero.subscription, history);
        assert.equal(await adapter.recurring!.verifyZeroMeteredRenewal!(zero.target), null);
    }
    const { adapter, paths } = transport({ ...zero.subscription, previous_billing_date: endsAt });
    assert.equal(await adapter.recurring!.verifyZeroMeteredRenewal!(zero.target), null);
    assert.deepEqual(paths, [`/subscriptions/${subscription.id}`]);
});

test('invoice proof rejects unpaid, void, draft, reversed, credited or mismatched frozen periods and cash', async () => {
    const row = fixture();
    const invoice = row.invoice;
    const [line] = invoice.lines;
    for (const changes of [
        { status: 'open' }, { status: 'void' }, { status: 'draft' }, { status: 'uncollectable' },
        { invoice_id: 'other_invoice' }, { business_id: 'other_business' }, { customer: { customer_id: 'other_customer' } },
        { subscription_ids: ['other_subscription'] }, { billing_mode: 'invoice_led' }, { collection_method: 'manual' },
        { currency: 'EUR' }, { credits: -1 }, { amount_refunded: 1 }, { amount_due: 1 }, { amount_paid: 629 },
        { tags: ['disputed'] }, { refund_ids: ['refund'] }, { discount_ids: ['unrelated_discount'] },
        { frequency: { type: 'recurring', interval: 'Year', count: 1 } },
        { lines: [line, { ...line, kind: 'meter' }] }, { lines: [{ ...line, kind: 'one_time' }] },
        { lines: [{ ...line, product_id: 'wrong_product' }] }, { lines: [{ ...line, unit_amount: 900 }] },
        { lines: [{ ...line, tax_inclusive: true }] }, { lines: [{ ...line, tax: 29 }] },
        { lines: [{ ...line, period_end: '2026-12-31T00:00:00Z' }] },
        { payments: [] }, { payments: [{ ...invoice.payments[0], payment_id: 'different_payment' }] },
        { payments: [...invoice.payments, { payment_id: 'unresolved_attempt', amount: 1, status: 'processing' }] },
    ]) {
        const { adapter, verify } = transport(row.payment, row.payment, row.subscription, { ...invoice, ...changes });
        assert.equal(await verify(target, await adapter.retrievePayment(paymentRef)), false, JSON.stringify(changes));
    }
});

test('missing or altered source payment and subscription evidence cannot be replaced by invoice status', async () => {
    const row = fixture(0), [period] = row.payment.service_periods;
    for (const changes of [
        { service_periods: [] }, { service_periods: [{ ...period, proration_factor: '0.5' }] },
        { status: 'failed' }, { includes_usage: true }, { subscription_ids: [subscription.id, 'another_subscription'] },
        { invoice_id: null }, { refund_status: 'full' }, { charge_type: 'plan_change' },
    ]) {
        const { paths, adapter, verify } = transport(row.payment, { ...row.payment, ...changes });
        assert.equal(await verify(target, await adapter.retrievePayment(paymentRef)), false, JSON.stringify(changes));
        assert.equal(paths.length, 2);
    }
    for (const changes of [
        { billing_mode: 'invoice_led' }, { quantity: 2 }, { meters: ['usage_meter'] }, { status: 'on_hold' },
        { product_id: 'other_product' }, { next_billing_date: startsAt },
    ]) {
        const { paths, adapter, verify } = transport(row.payment, row.payment, { ...row.subscription, ...changes });
        assert.equal(await verify(target, await adapter.retrievePayment(paymentRef)), false, JSON.stringify(changes));
        assert.equal(paths.length, 3);
    }
    const { adapter, verify } = transport(row.payment, row.payment, row.subscription, { ...row.invoice, finalized_at: null });
    await assert.rejects(async () => verify(target, await adapter.retrievePayment(paymentRef)), { code: 'invalid_response' });
});

const invoiceRef = externalReference(scope, 'invoice', invoiceId);

function zeroCashFixture() {
    const row = fixture(0);
    return {
        invoice: { ...row.invoice, created_at: startsAt, retry_count: 0, payments: [] as typeof row.invoice.payments | null },
        subscription: { ...row.subscription, previous_billing_date: startsAt },
        discount: { discount_id: row.invoice.discount_ids[0], business_id: seller, type: 'percentage', amount: 10_000,
            restricted_to: [offer.id], created_at: '2026-10-01T00:00:00Z', customer_eligibility: 'existing', currency_options: [] },
    };
}

test('reports exact zero cash separately from a fully applied discount or provider wallet credit', async () => {
    const { invoice, subscription: recurring, discount } = zeroCashFixture();
    const discounted = transport(invoice, recurring, discount);
    assert.deepEqual(await discounted.adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef), {
        state: 'evidence_verified', reviewReason: 'invoice_origin_unverified', invoice: invoiceRef, finalizedAt: startsAt,
        subscription, offer, period: { startsAt, endsAt }, principal: { currency: 'USD', amountMinor: 1000 },
        cash: { currency: 'USD', amountMinor: 0 }, preCreditTotal: { currency: 'USD', amountMinor: 0 },
        coverage: { kind: 'discount', discountId: discount.discount_id, amount: { currency: 'USD', amountMinor: 1000 } },
    });
    assert.deepEqual(discounted.paths, [`/billing/invoices/${invoiceId}`, `/subscriptions/${subscription.id}`, `/discounts/${discount.discount_id}`]);
    const taxedWalletInvoice = { ...invoice, payments: null, discount_ids: [], credits: -1050, total_amount: 1050, tax: 50,
        lines: [{ ...invoice.lines[0], amount: 1000, tax: 50 }] };
    const credited = transport(taxedWalletInvoice, recurring);
    const proof = await credited.adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef);
    assert.equal(proof.state, 'evidence_verified');
    assert.deepEqual(proof.coverage, { kind: 'provider_credit', amount: { currency: 'USD', amountMinor: 1050 } });
    assert.deepEqual(proof.cash, { currency: 'USD', amountMinor: 0 });
    assert.equal(credited.paths.length, 2);
});

test('payment-less invoice inspection leaves adverse, inexact and undocumented cases in review', async () => {
    const { invoice, subscription: recurring, discount } = zeroCashFixture();
    const [line] = invoice.lines;
    for (const [changes, reason] of [
        [{ status: 'void' }, 'invoice_not_finalized_paid'], [{ finalized_at: null }, 'invoice_not_finalized_paid'],
        [{ finalized_at: '2026-10-30T00:00:00Z' }, 'invoice_not_finalized_paid'],
        [{ tags: ['payment_reversed'] }, 'invoice_charge_or_reversal'], [{ refund_ids: ['refund'] }, 'invoice_charge_or_reversal'],
        [{ amount_refunded: 1 }, 'invoice_charge_or_reversal'], [{ amount_paid: 1 }, 'invoice_charge_or_reversal'],
        [{ amount_due: 1 }, 'invoice_charge_or_reversal'], [{ retry_count: 1 }, 'invoice_charge_or_reversal'],
        [{ payments: [{ payment_id: 'failed_payment', amount: 0, status: 'failed' }] }, 'invoice_charge_or_reversal'],
        [{ billing_mode: 'invoice_led' }, 'invoice_contract_mismatch'], [{ collection_method: 'manual' }, 'invoice_contract_mismatch'],
        [{ currency: 'EUR' }, 'invoice_contract_mismatch'], [{ subscription_ids: [subscription.id, 'another_subscription'] }, 'invoice_contract_mismatch'],
        [{ lines: [{ ...line, unit_amount: 999 }] }, 'invoice_contract_mismatch'],
        [{ lines: [{ ...line, period_end: '2026-12-30T00:00:00Z' }] }, 'invoice_contract_mismatch'],
        [{ frequency: { type: 'mixed' } }, 'invoice_contract_mismatch'], [{ lines: null }, 'invoice_contract_mismatch'],
        [{ discount_ids: [] }, 'coverage_unverified'], [{ credits: -1 }, 'coverage_unverified'],
        [{ discount_ids: [], total_amount: 1000, credits: -999, lines: [{ ...line, amount: 1000 }] }, 'coverage_unverified'],
    ] as const) {
        const { adapter } = transport({ ...invoice, ...changes }, recurring, discount);
        assert.deepEqual(await adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef),
            { state: 'needs_review', reason }, JSON.stringify(changes));
    }
    const invalid = transport({ ...invoice, payments: undefined });
    await assert.rejects(invalid.adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef), { code: 'invalid_response' });
    const wrongOwner = transport({ ...invoice, customer: { customer_id: 'somebody_else' } });
    await assert.rejects(wrongOwner.adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef), { code: 'invalid_response' });
    const wrongMode = transport();
    await assert.rejects(wrongMode.adapter.recurring!.inspectZeroCashRenewal!(target, { ...invoiceRef, environment: 'live' }), { code: 'invalid_request' });
    assert.deepEqual(wrongMode.paths, []);
});

test('invoice evidence needs the real subscription boundary and a scoped eligible full discount', async () => {
    const { invoice, subscription: recurring, discount } = zeroCashFixture();
    for (const changes of [
        { previous_billing_date: undefined }, { next_billing_date: '2026-12-31T00:00:00Z' },
        { product_id: 'another_offer' }, { quantity: 2 }, { status: 'on_hold' }, { cancel_at_next_billing_date: true },
    ]) {
        const { adapter } = transport(invoice, { ...recurring, ...changes });
        assert.deepEqual(await adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef), { state: 'needs_review', reason: 'subscription_mismatch' });
    }
    for (const changes of [
        { amount: 9_999 }, { business_id: 'another_merchant' }, { restricted_to: ['another_offer'] },
        { expires_at: startsAt }, { customer_eligibility: 'first_time' }, { currency_options: [{ currency: 'USD', max_amount_possible: 50 }] },
    ]) {
        const { adapter } = transport(invoice, recurring, { ...discount, ...changes });
        assert.deepEqual(await adapter.recurring!.inspectZeroCashRenewal!(target, invoiceRef), { state: 'needs_review', reason: 'coverage_unverified' });
    }
});
