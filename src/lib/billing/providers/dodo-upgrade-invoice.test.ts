import assert from 'node:assert/strict';
import test from 'node:test';
import { externalReference } from './contract';
import { createDodoAdapter } from './dodo';
import type { ImmediateUpgradeInvoiceTerms } from '../upgrade-invoice';

const scope = { provider: 'dodo', merchantAccount: 'upgrade_business', environment: 'test' as const };
const brandId = 'upgrade_brand';
const config = { ...scope, apiKey: 'example-only', brandId, webhookSecret: Buffer.from('upgrade test').toString('base64'),
    appOrigin: 'https://app.example.test' };
const invoice = externalReference(scope, 'invoice', 'invoice_fixture');
const payment = externalReference(scope, 'payment', 'payment_fixture');
const targetOffer = externalReference(scope, 'offer', 'pro_fixture');
const sourceOffer = externalReference(scope, 'offer', 'base_fixture');
const subscription = externalReference(scope, 'subscription', 'subscription_fixture');
const customer = externalReference(scope, 'customer', 'customer_fixture');
const now = Date.parse('2026-11-25T00:00:00Z');
const terms: ImmediateUpgradeInvoiceTerms = { operationId: 'upgrade_fixture', customer, subscription, targetOffer, sourceOffer, interval: 'month',
    sourcePaidThrough: '2026-12-01T00:00:00Z', expiresAt: '2026-11-27T00:00:00Z',
    principal: { currency: 'USD', amountMinor: 600 }, gross: { currency: 'USD', amountMinor: 630 }, targetPrice: { currency: 'USD', amountMinor: 1500 } };
const hostedInvoiceOrigin = 'https://invoice.example.test';
const hostedUrl = `${hostedInvoiceOrigin}/invoice-fixture`;
const invoicePath = `/billing/invoices/${invoice.id}`;
const subscriptionPath = `/subscriptions/${subscription.id}`;

function fixture() {
    const state = {
        time: now, createResponseLost: false, switchResponseLost: false, finalizeResponseLost: false, finalizedTaxIncrease: false, selectedProduct: sourceOffer.id,
        invoiceReadStatus: 200, deleteResponseLost: false, renewalDate: terms.sourcePaidThrough, targetRenewalPrice: 1500,
        metadata: {} as Record<string, string>, link: { hosted_url: hostedUrl, expires_at: terms.expiresAt },
        invoice: {
            invoice_id: invoice.id, business_id: scope.merchantAccount, customer: { customer_id: customer.id },
            row_version: 4, status: 'draft', billing_mode: 'invoice_led', frequency: { type: 'one_time' },
            collection_method: 'manual', due_at: terms.expiresAt, review_deadline: null, sent_at: null as string | null, hosted_url: null as string | null,
            currency: 'USD', total_amount: 630, tax: 30, credits: 0, discount_ids: [] as string[],
            amount_due: 0, amount_paid: 0, amount_refunded: 0, refund_ids: [] as string[], tags: [] as string[], subscription_ids: [] as string[],
            allowed_actions: ['finalize', 'delete'], editable_fields: ['items', 'billing_address'],
            reminder_settings: { reminders_enabled: false },
            lines: [{ kind: 'custom', quantity: 1, description: 'Callery upgrade for the rest of the paid period', unit_amount: 600,
                tax: 30, tax_inclusive: false }],
            payments: [] as { payment_id: string; amount: number; status: string }[],
        },
        payment: {
            payment_id: payment.id, business_id: scope.merchantAccount, brand_id: brandId, customer: { customer_id: customer.id },
            invoice_id: invoice.id, currency: 'USD', total_amount: 630, tax: 30, status: 'succeeded', card_last_four: '4242',
            refunds: [] as object[], disputes: [] as object[], subscription_ids: [] as string[], service_periods: [] as object[],
            is_multi_subscription: false, includes_usage: false, is_update_payment_method: false, charge_type: null,
        },
    };
    const calls: { path: string; method: string | undefined; headers: Headers; body: unknown }[] = [];
    const transport: Parameters<typeof createDodoAdapter>[1] = {
        now: () => state.time, upgradeInvoiceTestAcceptance: { hostedInvoiceOrigin },
        fetch: async (raw, init) => {
            const url = new URL(String(raw)), path = url.pathname, method = init?.method;
            assert.equal(url.origin, 'https://test.dodopayments.com');
            const body = JSON.parse(String(init?.body ?? 'null'));
            calls.push({ path, method, headers: new Headers(init?.headers), body });
            if (path === subscriptionPath && method === 'GET') return Response.json({
                subscription_id: subscription.id, brand_id: brandId, customer: { customer_id: customer.id }, product_id: state.selectedProduct,
                status: 'active', has_payment_method: true, on_demand: false, cancel_at_next_billing_date: false, metadata: {},
                next_billing_date: state.renewalDate, currency: 'USD', quantity: 1,
                recurring_pre_tax_amount: state.selectedProduct === targetOffer.id ? state.targetRenewalPrice : 500,
                billing_mode: 'normal', payment_frequency_count: 1, payment_frequency_interval: 'Month', addons: [], meters: [],
                credit_entitlement_cart: [], meter_credit_entitlement_cart: [], discounts: [],
            });
            if (path === `/products/${targetOffer.id}` && method === 'GET') return Response.json({
                product_id: targetOffer.id, business_id: scope.merchantAccount, brand_id: brandId, is_recurring: true, credit_entitlements: [],
                price: { type: 'recurring_price', currency: 'USD', price: 1500, payment_frequency_interval: 'Month', payment_frequency_count: 1,
                    subscription_period_interval: 'Year', subscription_period_count: 1 },
            });
            if (path === '/billing/invoices' && method === 'POST') {
                if (!Object.keys(state.metadata).length) state.metadata = body.metadata;
                if (state.createResponseLost) throw new Error('Lost create response');
                return Response.json({ invoice_id: invoice.id });
            }
            if (path === invoicePath && method === 'GET') {
                if (state.invoiceReadStatus !== 200) return new Response(null, { status: state.invoiceReadStatus });
                return Response.json({ ...state.invoice, metadata: state.metadata });
            }
            if (path === `${invoicePath}/finalize` && method === 'POST') {
                Object.assign(state.invoice, { status: 'open', amount_due: 630, row_version: 5, allowed_actions: ['void'], editable_fields: ['due_at'] });
                if (state.finalizedTaxIncrease) Object.assign(state.invoice, { amount_due: 640, total_amount: 640, tax: 40 });
                if (state.finalizeResponseLost) throw new Error('Lost finalize response');
                return Response.json({ ...state.invoice, metadata: state.metadata });
            }
            if (path === `${invoicePath}/hosted-link` && method === 'POST') {
                Object.assign(state.invoice, { sent_at: new Date(state.time).toISOString(), hosted_url: state.link.hosted_url });
                return Response.json(state.link);
            }
            if (path === `${invoicePath}/void` && method === 'POST') {
                Object.assign(state.invoice, { status: 'void', amount_due: 0, row_version: 6, allowed_actions: [] });
                return Response.json({ ...state.invoice, metadata: state.metadata });
            }
            if (path === invoicePath && method === 'DELETE') {
                state.invoiceReadStatus = 404;
                if (state.deleteResponseLost) throw new Error('Lost delete response');
                return new Response(undefined, { status: 204 });
            }
            if (path === `/payments/${payment.id}` && method === 'GET') return Response.json(state.payment);
            if (path === `${subscriptionPath}/change-plan` && method === 'POST') {
                state.selectedProduct = targetOffer.id;
                if (state.switchResponseLost) throw new Error('Lost switch response');
                return Response.json({});
            }
            throw new Error(`Unexpected request ${method} ${path}`);
        },
    };
    const adapter = createDodoAdapter(config, transport);
    const settlement = createDodoAdapter({ ...config, newCollectionEnabled: false }, transport).immediateUpgradeInvoices!;
    function settle() {
        Object.assign(state.invoice, { status: 'paid', row_version: 6, amount_due: 0, amount_paid: 630, allowed_actions: [],
            editable_fields: ['metadata'], payments: [{ status: 'succeeded', amount: 630, payment_id: payment.id }] });
    }
    return { capability: adapter.immediateUpgradeInvoices!, settlement, state, calls, settle };
}

test('invoice upgrades stay closed for a configured Dodo adapter without provider acceptance', () => {
    assert.equal(createDodoAdapter(config).immediateUpgradeInvoices, undefined);
    assert.equal(createDodoAdapter(config, { upgradeInvoiceTestAcceptance: { hostedInvoiceOrigin } }).immediateUpgradeInvoices, undefined);
    assert.equal(createDodoAdapter({ ...config, environment: 'live' }, {
        fetch: async () => { throw new Error('Unexpected call'); }, upgradeInvoiceTestAcceptance: { hostedInvoiceOrigin },
    }).immediateUpgradeInvoices, undefined);
});

test('lost draft and finalize responses resume the same exact invoice before exposing its approved hosted URL', async () => {
    const { capability, state, calls } = fixture();
    state.createResponseLost = true;
    await assert.rejects(capability.createDraft(terms), { code: 'uncertain' });
    state.createResponseLost = false;
    const draft = await capability.createDraft(terms);
    assert.deepEqual(draft, { invoice, revision: '4' });
    const creates = calls.filter(call => call.path === '/billing/invoices');
    assert.equal(creates.length, 2);
    assert.match(creates[0].headers.get('idempotency-key') ?? '', /^callery-upgrade-[a-f0-9]{64}$/);
    assert.equal(creates[1].headers.get('idempotency-key'), creates[0].headers.get('idempotency-key'));
    assert.deepEqual(creates[1].body, {
        collection_method: 'manual', currency: 'USD', customer_id: customer.id, due_at: terms.expiresAt,
        items: [{ kind: 'custom', description: 'Callery upgrade for the rest of the paid period', tax_category: 'digital_products', quantity: 1, unit_amount: 600 }],
        dunning: { reminders_enabled: false, offsets_days: [] }, metadata: state.metadata,
    });
    state.finalizeResponseLost = true;
    await assert.rejects(capability.makePayable(terms, draft), { code: 'uncertain' });
    assert.deepEqual(await capability.makePayable(terms, draft), { invoice, redirectUrl: hostedUrl, expiresAt: terms.expiresAt });
    assert.deepEqual(await capability.inspect(terms, invoice), { state: 'unpaid' });
    const finalizations = calls.filter(call => call.path.endsWith('/finalize'));
    assert.equal(finalizations.length, 1);
    assert.deepEqual(finalizations[0].body, { send: false });
    assert.equal(finalizations[0].headers.get('if-match'), '4');
});

test('changed draft revision, immutable pricing, payment window and source contract fail closed', async t => {
    await t.test('rejects amount or currency drift before any hosted link', async () => {
        const { capability, state, calls } = fixture();
        state.invoice.total_amount++;
        const draft = await capability.createDraft(terms);
        await assert.rejects(capability.makePayable(terms, draft), { code: 'invalid_response', reference: invoice });
        state.invoice.total_amount--;
        state.invoice.currency = 'EUR';
        await assert.rejects(capability.makePayable(terms, draft), { code: 'invalid_response', reference: invoice });
        assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'void' });
        assert.equal(calls.find(call => call.method === 'DELETE')?.headers.get('if-match'), '4');
        assert.equal(calls.some(call => call.path.endsWith('/hosted-link') || call.path.endsWith('/finalize')), false);
    });
    await t.test('rejects changed draft revision or source offer', async () => {
        const { capability, state, calls } = fixture();
        const draft = await capability.createDraft(terms);
        state.invoice.row_version++;
        await assert.rejects(capability.makePayable(terms, draft), { code: 'preflight_failed' });
        state.selectedProduct = 'elsewhere_fixture';
        await assert.rejects(capability.makePayable(terms, draft), { code: 'preflight_failed' });
        assert.equal(calls.some(call => call.path.endsWith('/finalize')), false);
    });
    await t.test('does not request a link when the issued invoice exceeds the verified draft amount', async () => {
        const { capability, state, calls } = fixture();
        const draft = await capability.createDraft(terms);
        state.finalizedTaxIncrease = true;
        await assert.rejects(capability.makePayable(terms, draft), { code: 'invalid_response', reference: invoice });
        assert.equal(calls.some(call => call.path.endsWith('/hosted-link')), false);
        assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'void' });
        assert.equal(calls.find(call => call.path.endsWith('/void'))?.headers.get('if-match'), '5');
    });
    await t.test('does not return a later-expiring or foreign hosted link', async () => {
        const { capability, state } = fixture();
        const draft = await capability.createDraft(terms);
        state.link.expires_at = '2026-11-28T00:00:00Z';
        await assert.rejects(capability.makePayable(terms, draft), /outlive/);
        state.link = { hosted_url: 'https://unrelated.example.test/invoice', expires_at: terms.expiresAt };
        await assert.rejects(capability.makePayable(terms, draft), /redirect origin/);
    });
});

test('paused collection still allows a verified no-charge switch and recovers its lost response', async () => {
    const { capability, settlement, state, calls, settle } = fixture();
    await assert.rejects(settlement.createDraft(terms), /collection is paused/);
    await assert.rejects(settlement.makePayable(terms, { invoice, revision: '4' }), /collection is paused/);
    assert.equal(calls.length, 0);
    const draft = await capability.createDraft(terms);
    await capability.makePayable(terms, draft);
    await assert.rejects(capability.switchPaid(terms, invoice, payment), { code: 'preflight_failed' });
    settle();
    state.payment.brand_id = 'different_brand';
    await assert.rejects(capability.inspect(terms, invoice), { code: 'invalid_response' });
    state.payment.brand_id = brandId;
    state.payment.invoice_id = 'different_invoice';
    await assert.rejects(capability.inspect(terms, invoice), { code: 'invalid_response' });
    state.payment.invoice_id = invoice.id;
    state.payment.refunds = [{}];
    await assert.rejects(capability.inspect(terms, invoice), { code: 'invalid_response' });
    state.payment.refunds = [];
    assert.deepEqual(await capability.inspect(terms, invoice), { state: 'paid', payment });
    assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'paid', payment });
    state.switchResponseLost = true;
    await assert.rejects(settlement.switchPaid(terms, invoice, payment), { code: 'uncertain' });
    const resumed = await settlement.switchPaid(terms, invoice, payment);
    assert.deepEqual(resumed.offer, targetOffer);
    assert.equal(resumed.nextBillingAt, terms.sourcePaidThrough);
    const switches = calls.filter(call => call.path.endsWith('/change-plan'));
    assert.equal(switches.length, 1);
    assert.deepEqual(switches[0].body, {
        product_id: targetOffer.id, quantity: 1, effective_at: 'immediately', proration_billing_mode: 'do_not_bill',
        on_payment_failure: 'prevent_change', metadata: { callery_immediate_upgrade_id: terms.operationId },
    });
});

test('a lost draft deletion requires explicit recovery and authoritative 404 evidence', async () => {
    const { capability, state, calls } = fixture();
    await capability.createDraft(terms);
    state.deleteResponseLost = true;
    await assert.rejects(capability.voidUnpaid(terms, invoice), { code: 'uncertain' });
    assert.equal(calls.find(call => call.method === 'DELETE')?.headers.get('if-match'), '4');
    await assert.rejects(capability.inspect(terms, invoice), { code: 'unavailable' });
    assert.deepEqual(await capability.inspect(terms, invoice, { allowDeletedDraft: true }), { state: 'void' });
    state.invoiceReadStatus = 403;
    await assert.rejects(capability.inspect(terms, invoice, { allowDeletedDraft: true }), { code: 'unavailable' });
    state.invoiceReadStatus = 401;
    await assert.rejects(capability.inspect(terms, invoice, { allowDeletedDraft: true }), { code: 'unavailable' });
    state.invoiceReadStatus = 204;
    await assert.rejects(capability.inspect(terms, invoice, { allowDeletedDraft: true }), { code: 'invalid_response' });
});

test('recovering a submitted switch reads only the exact owned target renewal terms', async () => {
    const { settlement, state, calls } = fixture();
    assert.equal(await settlement.verifyAppliedSwitch(terms), undefined);
    state.selectedProduct = targetOffer.id;
    assert.equal((await settlement.verifyAppliedSwitch(terms))?.nextBillingAt, terms.sourcePaidThrough);
    state.renewalDate = '2027-01-01T00:00:00Z';
    assert.equal((await settlement.verifyAppliedSwitch(terms))?.nextBillingAt, state.renewalDate);
    state.targetRenewalPrice++;
    assert.equal(await settlement.verifyAppliedSwitch(terms), undefined);
    state.targetRenewalPrice--;
    state.renewalDate = '2026-11-30T00:00:00Z';
    assert.equal(await settlement.verifyAppliedSwitch(terms), undefined);
    assert.ok(calls.every(call => call.method === 'GET' && call.path === subscriptionPath));
});

test('unpaid cancellation is invoice-version fenced and cannot discard a payment in flight', async () => {
    const { capability, state, calls } = fixture();
    const draft = await capability.createDraft(terms);
    await capability.makePayable(terms, draft);
    state.invoice.payments = [{ status: 'processing', amount: 630, payment_id: payment.id }];
    assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'pending' });
    assert.equal(calls.some(call => call.path.endsWith('/void')), false);
    state.invoice.payments[0].status = 'failed';
    assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'void' });
    assert.equal(calls.find(call => call.path.endsWith('/void'))?.headers.get('if-match'), '5');
    assert.deepEqual(await capability.voidUnpaid(terms, invoice), { state: 'void' });
    assert.equal(calls.filter(call => call.path.endsWith('/void')).length, 1);
});
