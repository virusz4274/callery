import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import test from 'node:test';
import {
    assertNativeImmediateEvidence, inspectDodoProducts, launchDodoTestPortal, preflightDodoSandbox, refreshPending, submitRenewalRetryOnce,
    verifyDodoCancellation, verifyFailedRenewal, verifyImmediateUpgrade, verifyInitialDodoCheckout, verifyOperatorRefund, verifyRepeatedAutomaticTopups,
    verifyDodoTerminalCancellation, verifyRenewalBoundary, verifyRenewalRetry, verifyReplacement,
} from './dodo-app-sandbox.mjs';

const config = { business: 'business_fixture', brand: 'brand_fixture', key: 'dodo_test_fixture' };
const auth = { business_id: config.business, brand_id: config.brand, customer: { customer_id: 'customer_fixture' } };
const ref = (kind, id) => ({ provider: 'dodo', environment: 'test', merchantAccount: config.business, kind, id });
const customer = ref('customer', auth.customer.customer_id);
const subscription = ref('subscription', 'subscription_source');
const sourceOffer = ref('offer', 'product_source');
const targetOffer = ref('offer', 'product_target');
const initial = ref('payment', 'payment_initial');
const boundary = '2026-10-01T00:00:00Z', end = '2026-11-01T00:00:00Z';
const sourceAllowance = { storageBytes: 2 ** 30, transcriptionSeconds: 60 };
const targetAllowance = { storageBytes: 2 ** 31, transcriptionSeconds: 120 };
const wallet = { prepaidFundedMicros: 5_000_000, prepaidSpentMicros: 1234, prepaidReservedMicros: 0 };
const source = {
    contractId: 'initial-contract', customer, subscription, offer: sourceOffer, initialPayment: initial, catalogVersion: 'v1', planKey: 'standard',
    principalMinor: 1000, allowance: sourceAllowance, paidFrom: '2026-09-01T00:00:00Z', paidThrough: boundary, paidPaymentId: initial.id, wallet,
};
const noReversal = { refunds: [], disputes: [], refund_status: null, includes_usage: false, is_multi_subscription: false, is_update_payment_method: false };
const listRow = id => ({ ...auth, payment_id: id });
const recurringPayment = (id, subscriptionId, startsAt, endsAt, principal, charge_type = 'renewal') => ({
    ...auth, ...noReversal, payment_id: id, status: 'succeeded', currency: 'USD', tax: 83, total_amount: principal + 83, charge_type,
    subscription_ids: [subscriptionId], service_periods: [{ subscription_id: subscriptionId, starts_at: startsAt, ends_at: endsAt }],
});
const native = (reference, product, next, status = 'active') => ({
    ...auth, subscription_id: reference.id, product_id: product.id, next_billing_date: next, status, on_demand: false,
});
const local = (paidRef, localOffer = sourceOffer) => ({
    source: 'subscription', contractId: source.contractId, customer, subscription, offer: localOffer,
    terms: { catalogVersion: 'v1', planKey: 'standard', price: { amountMinor: source.principalMinor } },
    paidThrough: { start: new Date(boundary), end: new Date(end), payment: paidRef }, allowance: sourceAllowance,
});

function testProvider(read) {
    return async (url, request) => {
        assert.equal(url.origin, 'https://test.dodopayments.com');
        assert.equal(request.method, 'GET');
        assert.equal(request.redirect, 'error');
        return Response.json(read(url));
    };
}

function preflightFixture(app = 'https://dodo-test.example.invalid') {
    const route = `${app}/api/billing/webhooks/dodo`;
    const manifest = { environment: 'test', standard: 'product_standard', manualCredit: 'product_wallet', automaticMandate: 'product_mandate' };
    const product = (productId, price) => ({ product_id: productId, business_id: config.business, brand_id: config.brand,
        is_recurring: price.type === 'recurring_price', credit_entitlements: [], price: { currency: 'USD', tax_inclusive: false, ...price } });
    const recurring = { type: 'recurring_price', payment_frequency_interval: 'Month', payment_frequency_count: 1,
        subscription_period_interval: 'Year', subscription_period_count: 1 };
    const products = {
        [manifest.standard]: product(manifest.standard, { ...recurring, price: 1000 }),
        [manifest.manualCredit]: product(manifest.manualCredit, { type: 'one_time_price', price: 500 }),
        [manifest.automaticMandate]: product(manifest.automaticMandate, { ...recurring, price: 0 }),
    };
    const events = ['payment.succeeded', 'payment.failed', 'subscription.active', 'refund.succeeded', 'subscription.cancelled', 'subscription.expired'];
    const matching = { id: 'webhook_private_fixture', url: route, disabled: false, filter_types: events };
    const read = webhook => testProvider(url => {
        if (url.pathname === '/webhooks') {
            assert.equal(url.searchParams.get('limit'), '50');
            return webhook(url.searchParams.get('iterator'));
        }
        const productId = /^\/products\/([\w-]+)$/.exec(url.pathname)?.[1];
        assert.ok(products[productId], 'Readonly fixture must only retrieve selected Dodo Test Mode products or webhook configuration.');
        return products[productId];
    });
    return { app, route, manifest, products, events, matching, read };
}

test('Dodo preflight independently checks the fixture catalog and exact enabled Test Mode endpoint across pages', async () => {
    const fixture = preflightFixture(), seen = [];
    const privateCursor = 'opaque/continue?next=page';
    const fetcher = fixture.read(cursor => {
        seen.push(cursor);
        if (!cursor) return { done: false, iterator: privateCursor, data: [
            { id: 'wrong_stripe_route', url: `${fixture.app}/api/billing/webhooks/stripe` },
            { id: 'private_query', url: `${fixture.route}?token=private_value` },
            { id: 'disabled_fixture', url: fixture.route, disabled: true },
        ] };
        assert.equal(cursor, privateCursor);
        return { done: true, data: [fixture.matching] };
    });
    const result = await preflightDodoSandbox(fixture.manifest, config.key, fixture.app, fetcher);
    assert.deepEqual(seen, [null, privateCursor]);
    assert.equal(result.stage, 'preflight');
    assert.equal(result.environment, 'test');
    assert.equal(result.businessId, config.business);
    assert.equal(result.brandId, config.brand);
    assert.equal(result.products.standard.amountMinor, 1000);
    assert.deepEqual(result.webhook, { configured: true, requiredEvents: fixture.events, signedDelivery: 'pending' });
    assert.doesNotMatch(JSON.stringify(result), /private_fixture|private_value|opaque|example\.invalid|dodo_test_fixture/);
    const unfiltered = await preflightDodoSandbox(fixture.manifest, config.key, fixture.app,
        fixture.read(() => ({ done: true, data: [{ ...fixture.matching, disabled: null, filter_types: null }] })));
    assert.deepEqual(unfiltered.webhook, result.webhook);

    const tunnel = preflightFixture('https://callery-dodo-fixture.trycloudflare.com');
    const tunnelResult = await preflightDodoSandbox(tunnel.manifest, config.key, tunnel.app,
        tunnel.read(() => ({ done: true, data: [tunnel.matching] })));
    assert.deepEqual(tunnelResult.webhook, result.webhook);
});

test('Dodo preflight fails closed on isolation, webhook settings and incomplete fixture scope while inspect remains independent', async t => {
    for (const [label, rows, expected] of [
        ['no endpoint', [], /Register the Dodo Test Mode webhook/],
        ['different origin', [{ url: 'https://unrelated.invalid/api/billing/webhooks/dodo' }], /exact isolated app route/],
        ['query changes route', [{ url: 'https://dodo-test.example.invalid/api/billing/webhooks/dodo?secret=redact' }], /exact isolated app route/],
        ['disabled', [{ disabled: true }], /Enable the Dodo Test Mode webhook/],
        ['no events', [{ filter_types: [] }], /missing required event filters: payment\.succeeded/],
        ['missing one event', [{ filter_types: ['payment.succeeded', 'payment.failed', 'subscription.active'] }], /missing required event filters: refund\.succeeded/],
        ['missing terminal expiry', [{ filter_types: ['payment.succeeded', 'payment.failed', 'subscription.active', 'refund.succeeded',
            'subscription.cancelled'] }], /missing required event filters: subscription\.expired/],
        ['invalid filter shape', [{ filter_types: 'all' }], /invalid webhook event filters/],
        ['duplicate delivery', [{}, { id: 'webhook_duplicate' }], /More than one enabled Dodo webhook/],
    ]) await t.test(label, async () => {
        const fixture = preflightFixture(), fetcher = fixture.read(() => ({ done: true, data: rows.map(row => ({ ...fixture.matching, ...row })) }));
        await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, fixture.app, fetcher), expected);
    });
    const fixture = preflightFixture(), unexpected = () => assert.fail('Preflight must validate scope first.');
    for (const app of ['https://app.getcallery.com', 'https://app.getcallery.com.', 'https://getcallery.com', 'https://getcallery.com.',
        'http://dodo-test.example.invalid', `${fixture.app}/path`, 'https://private:secret@dodo-test.example.invalid']) {
        await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, app, unexpected), /isolated HTTPS test app origin/);
    }
    await assert.rejects(preflightDodoSandbox(fixture.manifest, 'dodo_live_fixture', fixture.app, unexpected), /test-mode API key/);
    await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, fixture.app,
        fixture.read(() => ({ done: false, data: [], iterator: 'repeat' }))), /invalid webhook pagination cursor/);
    await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, fixture.app,
        fixture.read(cursor => ({ done: false, data: [], iterator: `${cursor ?? ''}next` }))), /pagination exceeded the preflight read budget/);

    fixture.products[fixture.manifest.manualCredit].brand_id = 'different_brand';
    await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, fixture.app, fixture.read(unexpected)), /one business and brand/);
    fixture.products[fixture.manifest.manualCredit].brand_id = config.brand;
    fixture.products[fixture.manifest.manualCredit].price.price = 501;
    await assert.rejects(preflightDodoSandbox(fixture.manifest, config.key, fixture.app, fixture.read(unexpected)), /does not match its fixture role/);
    const inspected = await inspectDodoProducts(fixture.manifest, config.key, fixture.read(unexpected));
    assert.equal(inspected.stage, 'inspect');
    assert.deepEqual(inspected.products.manualCredit.issues, ['manual_product_cannot_sell_500_minor_units']);
    assert.equal(inspected.webhook, undefined);
});

function initialDodoCheckoutFixture(interval = 'month') {
    const startsAt = interval === 'month' ? '2027-01-31T04:12:00.000Z' : '2028-02-29T04:12:00.000Z';
    const endsAt = interval === 'month' ? '2027-02-28T04:12:00.000Z' : '2029-02-28T04:12:00.000Z';
    const pending = { stage: 'checkout', plan: 'standard', offerVersion: 'v1', operationId: 'operation_fixture' };
    const checkout = ref('checkout', 'checkout_fixture');
    const price = { currency: 'USD', amountMinor: 1_000 };
    const purchase = { _id: pending.operationId, offerVersion: pending.offerVersion, purpose: 'subscription', offer: sourceOffer, checkout,
        price, terms: { planKey: pending.plan, interval, allowance: sourceAllowance } };
    const account = { ...local(initial), contractId: pending.operationId, initialPayment: initial, activatedAt: new Date(startsAt),
        terms: { ...local(initial).terms, interval }, paidThrough: { payment: initial, start: new Date(startsAt), end: new Date(endsAt) } };
    const payment = { ...recurringPayment(initial.id, subscription.id, startsAt, endsAt, price.amountMinor, 'new'), checkout_session_id: checkout.id,
        metadata: { callery_operation_id: pending.operationId, callery_purpose: 'subscription' } };
    const nativeSubscription = { ...native(subscription, sourceOffer, endsAt), previous_billing_date: startsAt,
        payment_frequency_count: 1, payment_frequency_interval: interval === 'month' ? 'Month' : 'Year' };
    const fetcher = testProvider(url => {
        assert.equal(url.pathname, `/subscriptions/${subscription.id}`);
        assert.equal(url.search, '');
        return nativeSubscription;
    });
    const profile = { localBilling: account, storageAllocation: sourceAllowance.storageBytes, transcriptionAllocation: sourceAllowance.transcriptionSeconds };
    return { account, profile, payment, nativeSubscription,
        verify: () => verifyInitialDodoCheckout(config, profile, pending, purchase, payment, fetcher) };
}

test('initial checkout checks native unprorated month and year coverage, including an already advanced provider subscription', async () => {
    const monthly = initialDodoCheckoutFixture(), annual = initialDodoCheckoutFixture('year');
    await monthly.verify();
    await annual.verify();
    monthly.nativeSubscription.previous_billing_date = monthly.nativeSubscription.next_billing_date;
    monthly.nativeSubscription.next_billing_date = '2027-03-31T04:12:00.000Z';
    await monthly.verify();
    monthly.account.paidThrough = { payment: ref('payment', 'payment_renewed'), start: new Date('2027-02-28T04:12:00.000Z'),
        end: new Date('2027-03-31T04:12:00.000Z') };
    await monthly.verify();
});

test('initial checkout rejects changed checkout scope, principal, period and native subscription cadence or dates', async t => {
    for (const [label, change, expected] of [
        ['other checkout', fixture => { fixture.payment.checkout_session_id = 'other_checkout'; }, /saved checkout do not match/],
        ['other tenant', fixture => { fixture.payment.business_id = 'other_tenant'; }, /saved checkout do not match/],
        ['incorrect calendar period in app and provider payment', fixture => {
            fixture.payment.service_periods[0].ends_at = '2027-03-01T04:12:00.000Z';
            fixture.account.paidThrough.end = new Date(fixture.payment.service_periods[0].ends_at);
        }, /app does not retain the full original subscription period/],
        ['wrong principal', fixture => { fixture.payment.total_amount -= 1; }, /exact recurring principal/],
        ['wrong local storage allowance', fixture => {
            fixture.account.allowance = { ...sourceAllowance, storageBytes: 0 };
        }, /purchased storage and transcription allowances/],
        ['wrong user transcription allocation', fixture => {
            fixture.profile.transcriptionAllocation = 0;
        }, /purchased storage and transcription allowances/],
        ['prorated', fixture => { fixture.payment.service_periods[0].proration_factor = '0.5'; }, /unprorated period/],
        ['other product', fixture => { fixture.nativeSubscription.product_id = targetOffer.id; }, /purchased product and payment cadence/],
        ['wrong cadence', fixture => { fixture.nativeSubscription.payment_frequency_count = 2; }, /purchased product and payment cadence/],
        ['shifted date inside the initial term', fixture => {
            fixture.nativeSubscription.previous_billing_date = '2027-02-01T04:12:00.000Z';
        }, /billing dates do not support the original paid coverage/],
        ['wrong ending date', fixture => { fixture.nativeSubscription.next_billing_date = '2027-03-01T04:12:00.000Z'; }, /billing dates do not support/],
    ]) await t.test(label, async () => {
        const fixture = initialDodoCheckoutFixture();
        change(fixture);
        await assert.rejects(fixture.verify(), expected);
    });
});

function dodoCancellationFixture() {
    const scope = { ...config, app: 'https://private-dodo-cancel.example.invalid' };
    const token = 'fixture_auth_token', refreshed = 'fixture_refreshed_auth';
    const state = { run: 'signed_fixture', subject: 'subject_fixture', email: 'callery-dodo-signed-fixture@example.invalid',
        sessionToken: token, password: 'synthetic-fixture-password-only',
        checks: [{ stage: 'checkout', paymentId: initial.id, automaticDelivery: true }] };
    const profile = { localBilling: { ...local(initial), state: 'active', initialPayment: initial, cancelAtPeriodEnd: false },
        billingAccount: { prepaidFundedMicros: 5_000_000, prepaidSpentMicros: 1_000_000, prepaidReservedMicros: 0 } };
    const nativeSubscription = { ...native(subscription, sourceOffer, end), previous_billing_date: boundary, cancel_at_next_billing_date: false };
    const payment = recurringPayment(initial.id, subscription.id, boundary, end, source.principalMinor, 'new');
    const fixture = { scope, state, profile, nativeSubscription, payment, appSubmissions: 0, nativeSchedules: 0, calls: [],
        recordings: [{ _id: 'private-recording-one' }], exports: [], events: [], payments: new Map([[initial.id, payment]]), invoices: [],
        authExpired: false, logins: 0, authUser: { id: state.subject, email: state.email },
        status: { usageReady: true, subscription: { cancelAtPeriodEnd: true, paidThrough: end }, prepaid: { availableMicros: 4_000_000 } },
        schedule() {
            if (!nativeSubscription.cancel_at_next_billing_date) {
                fixture.nativeSchedules++;
                nativeSubscription.cancel_at_next_billing_date = true;
            }
            profile.localBilling.cancelAtPeriodEnd = true;
            return Response.json({ cancelAtPeriodEnd: true });
        },
    };
    const db = { collection(name) {
        if (name === 'users') return { findOne(query) {
            assert.deepEqual(query, { authSubject: state.subject, email: state.email, dodoSandboxFixtureRunId: state.run });
            return structuredClone(profile);
        } };
        if (name === 'billing_provider_event_inbox') return { find(query) {
            assert.equal(query.status, 'processed');
            assert.deepEqual(query.discoveryPartition, { $exists: false });
            assert.equal(query['event.provider'], 'dodo');
            assert.equal(query['event.environment'], 'test');
            assert.equal(query['event.merchantAccount'], config.business);
            assert.equal(query['event.resource.kind'], 'subscription');
            assert.equal(query['event.resource.id'], subscription.id);
            assert.equal(query['event.providerEventType'], `subscription.${nativeSubscription.status}`);
            return { sort: () => ({ limit: () => ({ toArray: () => structuredClone(fixture.events) }) }) };
        } };
        assert.ok(['recordings', 'export_jobs'].includes(name));
        return { find(query) {
            assert.equal(query.authSubject, state.subject);
            const rows = name === 'recordings' ? fixture.recordings : fixture.exports;
            return { limit: () => ({ toArray: () => structuredClone(rows) }) };
        } };
    } };
    const fetcher = async (url, request) => {
        fixture.calls.push(`${request.method} ${url.pathname}`);
        if (url.origin === scope.app) {
            assert.equal(request.headers.Origin, scope.app);
            assert.equal(request.redirect, 'manual');
            if (url.pathname === '/api/auth/sign-in/email') {
                assert.equal(request.method, 'POST');
                assert.equal(request.headers.Authorization, undefined);
                assert.deepEqual(JSON.parse(request.body), { email: state.email, password: state.password });
                fixture.logins++;
                return Response.json({ user: fixture.authUser, token: refreshed });
            }
            if (url.pathname === '/api/auth/get-session') {
                assert.equal(request.method, 'GET');
                assert.equal(request.headers.Authorization, `Bearer ${token}`);
                assert.equal(url.search, '?disableRefresh=true');
                return Response.json(fixture.authExpired ? null : { user: fixture.authUser });
            }
            assert.equal(request.headers.Authorization, `Bearer ${fixture.authExpired ? refreshed : token}`);
            if (request.method === 'GET') {
                assert.equal(url.pathname, '/api/billing/status');
                return Response.json(fixture.status);
            }
            assert.equal(request.method, 'POST');
            assert.equal(url.pathname, '/api/billing/subscription/cancel');
            assert.equal(request.body, undefined);
            fixture.appSubmissions++;
            return fixture.schedule();
        }
        assert.equal(url.origin, 'https://test.dodopayments.com');
        assert.equal(request.method, 'GET');
        assert.equal(request.headers.Authorization, `Bearer ${scope.key}`);
        assert.equal(request.redirect, 'error');
        if (url.pathname === `/subscriptions/${subscription.id}`) return Response.json(nativeSubscription);
        if (['/payments', '/billing/invoices'].includes(url.pathname)) {
            assert.equal(url.searchParams.get('customer_id'), customer.id);
            assert.equal(url.searchParams.get('subscription_id'), subscription.id);
            assert.equal(url.searchParams.get('page_number'), '0');
            assert.equal(url.searchParams.get('status'), null);
            if (url.pathname === '/billing/invoices') return Response.json({ items: fixture.invoices });
            assert.equal(url.searchParams.get('brand_id'), config.brand);
            return Response.json({ items: [...fixture.payments].map(([id]) => listRow(id)) });
        }
        const match = /^\/payments\/([\w-]+)$/.exec(url.pathname);
        assert.ok(match && fixture.payments.has(match[1]));
        return Response.json(fixture.payments.get(match[1]));
    };
    return Object.assign(fixture, { verify: () => verifyDodoCancellation(scope, db, state, structuredClone(profile), token, fetcher,
        new Date('2026-10-15T00:00:00Z')),
    verifyTerminal: (now = new Date('2026-11-01T00:01:00Z')) => verifyDodoTerminalCancellation(scope, db, state, fetcher, now),
    });
}

test('Dodo period-end cancellation proves the same paid coverage before and after the authenticated app action', async () => {
    const fixture = dodoCancellationFixture();
    const proof = await fixture.verify();
    const { source: saved, ...summary } = proof;
    assert.deepEqual(summary, { stage: 'cancel', cancelAtPeriodEnd: true, providerVerified: true,
        paidThrough: new Date(end).toISOString(), verifiedAt: '2026-10-15T00:00:00.000Z' });
    assert.equal(saved.payment.id, initial.id);
    assert.deepEqual(saved.retained.recordings, ['private-recording-one']);
    assert.equal(saved.wallet.prepaidFundedMicros, 5_000_000);
    assert.deepEqual(fixture.calls, [
        `GET /subscriptions/${subscription.id}`, `GET /payments/${initial.id}`, 'POST /api/billing/subscription/cancel',
        `GET /subscriptions/${subscription.id}`, `GET /payments/${initial.id}`, 'GET /api/billing/status',
    ]);
    assert.equal(fixture.nativeSchedules, 1);
    const replay = await fixture.verify();
    assert.equal(replay.paidThrough, proof.paidThrough);
    assert.equal(fixture.appSubmissions, 1);
    assert.equal(fixture.nativeSchedules, 1);
});

test('a failed app response with an already scheduled native cancellation can be reconciled without a second provider mutation', async () => {
    const fixture = dodoCancellationFixture(), apply = fixture.schedule;
    fixture.schedule = () => {
        apply();
        fixture.profile.localBilling.cancelAtPeriodEnd = false;
        return new Response(null, { status: 503 });
    };
    await assert.rejects(fixture.verify(), /returned HTTP 503/);
    assert.equal(fixture.nativeSubscription.cancel_at_next_billing_date, true);
    assert.equal(fixture.profile.localBilling.cancelAtPeriodEnd, false);
    fixture.schedule = apply;
    assert.equal((await fixture.verify()).providerVerified, true);
    assert.equal(fixture.appSubmissions, 2);
    assert.equal(fixture.nativeSchedules, 1);
});

test('Dodo cancellation checks fixture ownership, native schedule and retained paid access independently', async t => {
    for (const [label, modify, error, expectedSubmissions] of [
        ['live key', fixture => { fixture.scope.key = 'dodo_live_fixture'; }, /Dodo Test Mode credentials and scope/, 0],
        ['live app', fixture => { fixture.scope.app = 'https://app.getcallery.com'; }, /isolated HTTPS test app origin/, 0],
        ['live subscription', fixture => { fixture.profile.localBilling.subscription = { ...subscription, environment: 'live' }; }, /owned paid recurring fixture/, 0],
        ['missing signed initial proof', fixture => { fixture.state.checks = []; }, /owned paid recurring fixture/, 0],
        ['other subscription owner', fixture => { fixture.nativeSubscription.customer = { customer_id: 'customer_elsewhere' }; }, /does not match this fixture/, 0],
        ['other payment owner', fixture => { fixture.payment.customer = { customer_id: 'customer_elsewhere' }; }, /different fixture customer/, 0],
        ['other payment subscription', fixture => { fixture.payment.subscription_id = 'subscription_elsewhere'; }, /exact paid subscription/, 0],
        ['different original term', fixture => { fixture.payment.service_periods[0].starts_at = '2026-10-02T00:00:00Z'; }, /exact recurring principal/, 0],
        ['local-only cancellation', fixture => { const apply = fixture.schedule; fixture.schedule = () => {
            const result = apply(); fixture.nativeSubscription.cancel_at_next_billing_date = false; return result;
        }; }, /has not proved the future cancellation/, 1],
        ['immediate remote cancellation', fixture => { const apply = fixture.schedule; fixture.schedule = () => {
            const result = apply(); fixture.nativeSubscription.status = 'cancelled'; return result;
        }; }, /same active subscription, product and future paid term/, 1],
        ['shortened remote paid term', fixture => { const apply = fixture.schedule; fixture.schedule = () => {
            const result = apply(); fixture.nativeSubscription.next_billing_date = '2026-10-16T00:00:00Z'; return result;
        }; }, /same active subscription, product and future paid term/, 1],
        ['different payment tax after cancel', fixture => { const apply = fixture.schedule; fixture.schedule = () => {
            const result = apply(); fixture.payment.tax++; fixture.payment.total_amount++; return result;
        }; }, /unchanged original payment/, 1],
        ['local period changed', fixture => { const apply = fixture.schedule; fixture.schedule = () => {
            const result = apply(); fixture.profile.localBilling.paidThrough.start = new Date('2026-10-02T00:00:00Z'); return result;
        }; }, /preserve the app’s original paid subscription and coverage/, 1],
        ['early loss of access', fixture => { fixture.status.usageReady = false; }, /must keep paid access/, 1],
    ]) await t.test(label, async () => {
        const fixture = dodoCancellationFixture();
        modify(fixture);
        await assert.rejects(fixture.verify(), error);
        assert.equal(fixture.appSubmissions, expectedSubmissions);
    });
});

async function terminalCancellationFixture(status = 'cancelled') {
    const fixture = dodoCancellationFixture();
    fixture.state.checks.push(await fixture.verify());
    fixture.nativeSubscription.status = status;
    fixture.nativeSubscription.cancel_at_next_billing_date = false;
    fixture.profile.localBilling.cancelAtPeriodEnd = false;
    fixture.status.subscription.cancelAtPeriodEnd = false;
    fixture.status.usageReady = false;
    fixture.events.push({ status: 'processed', event: { provider: 'dodo', environment: 'test', merchantAccount: config.business,
        resource: subscription, providerEventType: `subscription.${status}`, occurredAt: end } });
    fixture.calls.length = 0;
    return fixture;
}

function originalPaidCancellationInvoice() {
    return { invoice_id: 'invoice_original', business_id: config.business, customer: auth.customer, subscription_ids: [subscription.id],
        status: 'paid', amount_paid: 1083, amount_due: 0, amount_refunded: 0,
        payments: [{ payment_id: initial.id, status: 'succeeded', amount: 1083 }],
        lines: [{ kind: 'subscription', subscription_id: subscription.id, period_start: boundary, period_end: end }] };
}

test('terminal Dodo cancellation proves signed terminal delivery and retained paid history without a billing mutation', async () => {
    for (const status of ['cancelled', 'expired']) {
        const fixture = await terminalCancellationFixture(status);
        if (status === 'cancelled') fixture.invoices.push(originalPaidCancellationInvoice());
        const proof = await fixture.verifyTerminal();
        assert.deepEqual(proof, { stage: 'verify-cancel', verified: true, terminalStatus: status, signedEvent: `subscription.${status}`,
            paidThrough: new Date(end).toISOString(), walletAvailableMicros: 4_000_000, retainedRecordings: 1, retainedExports: 0 });
        assert.equal(fixture.appSubmissions, 1);
        assert.ok(fixture.calls.every(call => call.startsWith('GET ')));
        assert.ok(fixture.calls.includes('GET /billing/invoices'));
        assert.doesNotMatch(JSON.stringify(proof), /private-recording|fixture_auth_token|signed-fixture|payment_initial/);
    }
});

test('terminal cancellation accepts an expired saved session after one same-fixture auth refresh and a conclusively voided attempt', async () => {
    const fixture = await terminalCancellationFixture();
    fixture.authExpired = true;
    const id = 'failed_renewal';
    fixture.payments.set(id, { ...recurringPayment(id, subscription.id, end, '2026-12-01T00:00:00Z', source.principalMinor),
        status: 'failed', invoice_id: 'invoice_void' });
    fixture.invoices.push({ invoice_id: 'invoice_void', business_id: config.business, customer: auth.customer, subscription_ids: [subscription.id],
        status: 'void', amount_paid: 0, amount_due: 0, amount_refunded: 0, payments: [{ payment_id: id, status: 'failed', amount: 1083 }] });
    assert.equal((await fixture.verifyTerminal()).terminalStatus, 'cancelled');
    assert.equal(fixture.logins, 1);
    assert.equal(fixture.state.sessionToken, 'fixture_auth_token');
    assert.deepEqual(fixture.calls.filter(call => call.startsWith('POST ')), ['POST /api/auth/sign-in/email']);
});

test('terminal cancellation rejects early, unowned, unpaid, unresolved, and destructive outcomes', async t => {
    for (const [label, modify, expected, when] of [
        ['legacy proof missing baseline', fixture => { delete fixture.state.checks[1].source; }, /verified cancellation stage/],
        ['date not reached', () => {}, /await its end/, '2026-10-31T23:59:59Z'],
        ['wrong terminal date', fixture => { fixture.nativeSubscription.next_billing_date = '2026-12-01T00:00:00Z'; }, /no later billing boundary/],
        ['not terminal', fixture => { fixture.nativeSubscription.status = 'active'; }, /subscription terminal/],
        ['foreign-native subscription', fixture => { fixture.nativeSubscription.brand_id = 'other_brand'; }, /does not match this fixture/],
        ['missing signed event', fixture => { fixture.events = []; }, /processed signed Dodo terminal/],
        ['signed matching resource but too early', fixture => { fixture.events[0].event.occurredAt = boundary; }, /processed signed Dodo terminal/],
        ['synthetic discovery', fixture => { fixture.events[0].discoveryPartition = config.brand; }, /processed signed Dodo terminal/],
        ['other merchant event', fixture => { fixture.events[0].event.merchantAccount = 'other_business'; }, /processed signed Dodo terminal/],
        ['other subscription event', fixture => { fixture.events[0].event.resource = ref('subscription', 'other'); }, /processed signed Dodo terminal/],
        ['original payment absent', fixture => { fixture.payments.clear(); }, /exact original paid receipt/],
        ['successor charged early', fixture => {
            fixture.payments.set('early_success', recurringPayment('early_success', subscription.id, end, '2026-12-01T00:00:00Z', source.principalMinor));
        }, /successor, overlapping, or unverified successful/],
        ['successor still processing', fixture => {
            fixture.payments.set('late_pending', { ...recurringPayment('late_pending', subscription.id, end, '2026-12-01T00:00:00Z', source.principalMinor),
                status: 'processing' });
        }, /possible or unresolved subscription payment/],
        ['unmatched invoice retry', fixture => { fixture.invoices.push({ invoice_id: 'invoice_open', business_id: config.business, customer: auth.customer,
            subscription_ids: [subscription.id], status: 'open', amount_due: 1083, next_retry_at: '2026-11-02T00:00:00Z' }); }, /collectible or unverified invoice/],
        ['paid invoice claims successor with the old payment', fixture => {
            const invoice = originalPaidCancellationInvoice();
            invoice.lines[0].period_end = '2026-12-01T00:00:00Z';
            fixture.invoices.push(invoice);
        }, /does not explain the exact paid subscription interval/],
        ['failed renewal without linked closed invoice', fixture => {
            fixture.payments.set('unclosed_renewal', { ...recurringPayment('unclosed_renewal', subscription.id, end, '2026-12-01T00:00:00Z', source.principalMinor),
                status: 'failed', invoice_id: 'unclosed_invoice' });
        }, /no verified closed invoice/],
        ['empty recording baseline', fixture => { fixture.state.checks[1].source.retained.recordings = []; }, /saved recording and positive available/],
        ['removed recording', fixture => { fixture.recordings = []; }, /removed a saved recording/],
        ['archive purging', fixture => { fixture.profile.billingRecovery = { purgingAt: new Date() }; }, /must not start archive deletion/],
        ['debited wallet', fixture => { fixture.profile.billingAccount.prepaidFundedMicros = 0; }, /changed the saved wallet balances/],
        ['app still grants access', fixture => { fixture.status.usageReady = true; }, /original paid access must end/],
        ['wrong fixture session', fixture => { fixture.authUser = { id: 'other_subject', email: fixture.state.email }; }, /existing session does not belong/],
    ]) await t.test(label, async () => {
        const fixture = await terminalCancellationFixture();
        modify(fixture);
        await assert.rejects(fixture.verifyTerminal(when ? new Date(when) : undefined), expected);
        assert.equal(fixture.appSubmissions, 1);
    });
});

function inbox(paymentId, delivered = true) {
    return { collection(name) {
        assert.equal(name, 'billing_provider_event_inbox');
        return { findOne: async query => {
            assert.equal(query['event.provider'], 'dodo');
            assert.equal(query['event.environment'], 'test');
            assert.equal(query['event.merchantAccount'], config.business);
            assert.equal(query['event.resource.id'], paymentId);
            assert.equal(query['event.providerEventType'], 'payment.succeeded');
            assert.deepEqual(query.discoveryPartition, { $exists: false });
            assert.equal(query.status, 'processed');
            return delivered ? { _id: 'signed-payment' } : null;
        } };
    } };
}

function repeatedAutomaticTopupFixture() {
    const authorization = ref('authorization', 'auto_mandate_fixture'), enrollmentId = 'saved-enrollment-fixture';
    const firstId = 'payment_block_first', secondId = 'payment_block_second';
    const firstDate = '2026-10-09', secondDate = '2026-10-10', month = '2026-10';
    const scope = { ...auth, subscription_id: authorization.id };
    const payment = (id, operation, timestamp, tax) => ({ ...scope, ...noReversal, payment_id: id, created_at: timestamp,
        status: 'succeeded', charge_type: 'on_demand', currency: 'USD', total_amount: 500 + tax, tax,
        metadata: { callery_operation_id: operation, callery_purpose: 'wallet_topup' }, subscription_ids: [authorization.id], service_periods: [] });
    const first = payment(firstId, 'first-charge-operation', `${firstDate}T14:00:00Z`, 37);
    const second = payment(secondId, 'second-charge-operation', `${secondDate}T14:00:00Z`, 63);
    const setup = { ...scope, ...noReversal, payment_id: 'zero-authorization-fixture', status: 'succeeded', charge_type: 'new', total_amount: 0,
        metadata: { callery_operation_id: enrollmentId, callery_purpose: 'funding_authorization' } };
    const payments = [second, setup, first];
    const mandate = { ...scope, on_demand: true, status: 'active', has_payment_method: true, cancel_at_next_billing_date: false,
        metadata: { callery_purpose: 'funding_authorization', callery_operation_id: enrollmentId } };
    const state = { subject: 'repeat-wallet-fixture', checks: [{ stage: 'mandate', automaticDelivery: true },
        { stage: 'auto', paymentId: firstId, verifiedAt: `${firstDate}T14:00:30Z`, automaticDelivery: true,
            capCounters: { daily: { period: firstDate, amountMinor: 500 }, monthly: { period: month, amountMinor: 500 } } }] };
    const funding = { enabled: true, authorization, authorizedEnrollmentId: enrollmentId, amountMinor: 500, thresholdMinor: 100,
        dailyCapMinor: 500, monthlyCapMinor: 1000, daily: { period: secondDate, amountMinor: 500 }, monthly: { period: month, amountMinor: 1000 } };
    const bill = { prepaidFundedMicros: 10_000_000, prepaidSpentMicros: 4_200_000, prepaidReservedMicros: 100_000, fundingLots: {} };
    const digest = value => createHash('sha256').update(value).digest('hex');
    const receipt = (id, timestamp, spentMicros) => {
        const receiptId = `wallet-payment:${digest(JSON.stringify(['dodo', config.business, 'test', id]))}`, key = digest(receiptId);
        const lot = { id: receiptId, reference: id, amountMicros: 5_000_000, kind: 'prepaid', source: 'dodo', creditedMicros: 0,
            createdAt: new Date(timestamp), spentMicros };
        bill.fundingLots[key] = lot;
        return { key, lot };
    };
    const firstReceipt = receipt(firstId, `${firstDate}T14:00:15Z`, 4_200_000), secondReceipt = receipt(secondId, `${secondDate}T14:00:16Z`, 0);
    const profile = { localBilling: { customer }, billingSettings: { allowOverage: true }, billingAccount: bill, localAutomaticTopup: funding };
    const archive = new Map(), delivered = new Set([firstId, secondId]);
    const db = { collection(name) {
        if (name === 'billing_wallet_archive') return { findOne: async query => {
            assert.equal(query.authSubject, state.subject);
            assert.equal(query.kind, 'funding');
            return archive.has(query._id) ? { data: archive.get(query._id) } : null;
        } };
        assert.equal(name, 'billing_provider_event_inbox');
        return { findOne: async query => {
            assert.deepEqual(query, { 'event.provider': 'dodo', 'event.merchantAccount': config.business, 'event.environment': 'test',
                'event.resource.id': query['event.resource.id'], 'event.providerEventType': 'payment.succeeded', discoveryPartition: { $exists: false }, status: 'processed' });
            return delivered.has(query['event.resource.id']) ? { _id: 'signed-delivery' } : null;
        } };
    } };
    const rows = () => ({ items: payments.map(row => listRow(row.payment_id)) });
    let listing = rows;
    const fetcher = testProvider(url => {
        if (url.pathname === '/payments') {
            assert.equal(url.searchParams.get('customer_id'), customer.id);
            assert.equal(url.searchParams.get('brand_id'), config.brand);
            assert.equal(url.searchParams.get('subscription_id'), authorization.id);
            assert.equal(url.searchParams.get('status'), null);
            return listing();
        }
        if (url.pathname === `/subscriptions/${authorization.id}`) return mandate;
        assert.ok(url.pathname.startsWith('/payments/'));
        return payments.find(row => row.payment_id === url.pathname.split('/').at(-1));
    });
    return { firstId, secondId, first, second, payments, mandate, profile, funding, firstReceipt, secondReceipt, bill, archive, delivered, state,
        setListing(value) { listing = value; }, rows, verify: () => verifyRepeatedAutomaticTopups(config, db, profile, state, fetcher) };
}

test('two ordinary automatic blocks prove distinct native receipts, signed successes, and principal-only UTC caps', async () => {
    const fixture = repeatedAutomaticTopupFixture(), before = structuredClone(fixture.profile);
    const expected = { stage: 'verify-auto-repeat', verified: true, automaticDelivery: true, purchases: 2, principalPerPurchaseMinor: 500,
        grossTotalMinor: 1100, currency: 'USD', utcChargeDays: ['2026-10-09', '2026-10-10'], firstCapCountersObserved: true,
        daily: { period: '2026-10-10', amountMinor: 500, capMinor: 500 }, monthly: { period: '2026-10', amountMinor: 1000, capMinor: 1000 } };
    assert.deepEqual(await fixture.verify(), expected);
    assert.deepEqual(await fixture.verify(), expected);
    assert.deepEqual(fixture.profile, before);
    assert.doesNotMatch(JSON.stringify(expected), /auto_mandate_fixture|first-charge-operation|payment_block_first/);
});

test('ordinary repeats support an older first-check record and a consumed first wallet lot archived before verification', async () => {
    const fixture = repeatedAutomaticTopupFixture();
    delete fixture.state.checks[1].capCounters;
    fixture.bill.prepaidSpentMicros = fixture.firstReceipt.lot.spentMicros = 5_000_000;
    delete fixture.bill.fundingLots[fixture.firstReceipt.key];
    fixture.archive.set(`funding:${fixture.firstReceipt.key}`, fixture.firstReceipt.lot);
    const proof = await fixture.verify();
    assert.equal(proof.purchases, 2);
    assert.equal(proof.firstCapCountersObserved, false);
});

test('repeat acceptance fails closed on scope, duplicate attempts, chronology, caps, and unmatched funding', async t => {
    for (const [scenario, change, expected] of [
        ['different mandate owner', f => { f.mandate.customer = { customer_id: 'other-owner' }; }, /same active test mandate/],
        ['third pending collection', f => { f.payments.push({ ...f.second, payment_id: 'unexpected_charge', status: 'processing' }); }, /no additional charge attempts/],
        ['third failed collection', f => { f.payments.push({ ...f.second, payment_id: 'unexpected_charge', status: 'failed' }); }, /no additional charge attempts/],
        ['one operation billed twice', f => { f.second.metadata.callery_operation_id = f.first.metadata.callery_operation_id; }, /distinct successful/],
        ['ambiguous mandate association', f => { f.second.subscription_ids.push('unrelated-subscription'); }, /distinct successful/],
        ['native list repeats one ID', f => { f.setListing(() => ({ items: [...f.rows().items, listRow(f.firstId)] })); }, /listing repeats a payment identifier/],
        ['second block same day', f => { f.second.created_at = '2026-10-09T18:00:00Z'; }, /later UTC day of the same month/],
        ['next month', f => { f.second.created_at = '2026-11-01T18:00:00Z'; }, /later UTC day of the same month/],
        ['late settling first receipt', f => { f.firstReceipt.lot.createdAt = new Date('2026-10-10T14:00:01Z'); }, /first paid wallet receipt/],
        ['tax counted toward the monthly cap', f => { f.funding.monthly.amountMinor = 1100; }, /principal before tax/],
        ['wrong first-day counter', f => { f.state.checks[1].capCounters.daily.amountMinor = 1000; }, /saved first-charge cap counters/],
        ['complimentary or discounted principal', f => { f.second.total_amount = f.second.tax; }, /distinct successful/],
        ['queued usage authorization', f => { f.funding.coverRequestedUsage = true; }, /threshold-only fixture/],
        ['missing signed delivery', f => { f.delivered.delete(f.secondId); }, /signed Dodo delivery/],
        ['wrong original funding key', f => { f.secondReceipt.lot.reference = f.firstId; }, /original USD 5 wallet lot/],
        ['double credited wallet principal', f => { f.bill.prepaidFundedMicros = 15_000_000; }, /USD 10 credited once/],
        ['balance not used through ordinary fixture use', f => { f.bill.prepaidSpentMicros = f.firstReceipt.lot.spentMicros = 1_000_000; }, /Spend the first deposit down/],
    ]) await t.test(scenario, async () => {
        const fixture = repeatedAutomaticTopupFixture();
        change(fixture);
        await assert.rejects(fixture.verify(), expected);
    });
});

function portalFixture() {
    const app = { ...config, app: 'https://callery-sandbox.example.invalid' };
    const state = { subject: 'fixture-owner', email: 'fixture@example.invalid', run: 'portal-fixture-run', sessionToken: 'isolated-synthetic-session',
        checks: [{ stage: 'checkout', automaticDelivery: true, paymentId: initial.id }] };
    const session = { user: { id: state.subject, email: state.email } };
    const status = { capabilities: { portal: true }, usageReady: true, subscription: { paidThrough: end, cancelAtPeriodEnd: false } };
    const profile = { localBilling: { ...local(initial), initialPayment: initial, state: 'active' }, billingAccount: { ...wallet },
        billingEntitlement: { source: 'subscription' } };
    const nativeCustomer = { customer_id: customer.id, email: state.email, business_id: config.business, blocked_at: null };
    const nativeSubscription = { ...native(subscription, sourceOffer, end), cancel_at_next_billing_date: false, has_payment_method: true };
    const nativePayment = recurringPayment(initial.id, subscription.id, boundary, end, 1000, 'new');
    const portal = { url: `https://test.customer.dodopayments.com/login/${config.business}?session=private-synthetic-link`, cache: 'private, no-store' };
    const calls = [];
    const now = new Date('2026-10-06T00:00:00Z');
    let portalOpened = false;
    let changeAfterLaunch;
    const db = { collection(name) {
        assert.equal(name, 'users');
        return { findOne: async query => {
            assert.deepEqual(query, { authSubject: state.subject, email: state.email, dodoSandboxFixtureRunId: state.run });
            return portalOpened && changeAfterLaunch ? changeAfterLaunch(structuredClone(profile)) : structuredClone(profile);
        } };
    } };
    const fetcher = async (url, options) => {
        calls.push([options.method, url.pathname]);
        if (url.origin === app.app) {
            assert.equal(options.headers.Origin, app.app);
            assert.equal(options.headers.Authorization, `Bearer ${state.sessionToken}`);
            assert.equal(options.redirect, 'manual');
            if (url.pathname === '/api/auth/get-session') return Response.json(session);
            if (url.pathname === '/api/billing/status') return Response.json(status);
            assert.equal(url.pathname, '/api/billing/portal');
            assert.equal(options.method, 'POST');
            assert.deepEqual(JSON.parse(options.body), { returnUrl: '/settings?tab=billing' });
            portalOpened = true;
            return Response.json({ url: portal.url }, { headers: { 'cache-control': portal.cache } });
        }
        assert.equal(url.origin, 'https://test.dodopayments.com');
        assert.equal(options.method, 'GET');
        assert.equal(options.headers.Authorization, `Bearer ${config.key}`);
        assert.equal(options.redirect, 'error');
        if (url.pathname === `/customers/${customer.id}`) return Response.json(nativeCustomer);
        if (url.pathname === `/subscriptions/${subscription.id}`) return Response.json(nativeSubscription);
        assert.equal(url.pathname, `/payments/${initial.id}`);
        return Response.json(nativePayment);
    };
    const launch = () => launchDodoTestPortal(app, db, state, fetcher, now);
    return { state, session, status, profile, nativeCustomer, nativeSubscription, nativePayment, portal, launch, calls, now,
        changeAfterPortal(next) { changeAfterLaunch = next; } };
}

test('portal acceptance uses one authenticated app POST and publishes only sanitized launch evidence', async () => {
    const { launch, portal, state, calls, now } = portalFixture();
    const { proof, privateSession } = await launch();
    assert.equal(proof.stage, 'portal');
    assert.equal(proof.portalLaunchVerified, true);
    assert.equal(proof.browserReview, 'pending');
    assert.match(proof.requiredBrowserChecks.join(' '), /payment-method management.*next billing date.*retention offers/);
    assert.deepEqual(privateSession, { url: portal.url, launchedAt: now.toISOString() });
    assert.doesNotMatch(JSON.stringify(proof), /private-synthetic-link|fixture@example|isolated-synthetic-session|business_fixture/);
    assert.equal(state.portal, undefined);
    assert.deepEqual(calls.filter(([method]) => method === 'POST'), [['POST', '/api/billing/portal']]);
    assert.deepEqual(calls.filter(([method]) => method === 'GET').map(([, path]) => path).sort(),
        ['/api/auth/get-session', '/api/billing/status', `/customers/${customer.id}`, `/payments/${initial.id}`, `/subscriptions/${subscription.id}`]);
});

test('a same-origin opaque portal link leaves browser identity and controls pending', async () => {
    const { launch, portal } = portalFixture();
    portal.url = 'https://test.customer.dodopayments.com/session/opaque-browser-fixture';
    const { proof, privateSession } = await launch();
    assert.equal(privateSession.url, portal.url);
    assert.equal(proof.browserReview, 'pending');
    assert.doesNotMatch(JSON.stringify(proof), /opaque-browser-fixture/);
});

test('portal acceptance rejects an unowned, unavailable, or unsettled fixture before opening a session', async t => {
    for (const [scenario, mutate, expected] of [
        ['missing signed fixture', fixture => { fixture.state.checks[0].automaticDelivery = false; }, /verified active recurring fixture/],
        ['different app session owner', fixture => { fixture.session.user.id = 'other-owner'; }, /app session does not belong/],
        ['unreviewed app capability', fixture => { fixture.status.capabilities.portal = false; }, /advertise the portal/],
        ['pending renewal retry', fixture => { fixture.status.renewalRecovery = { state: 'pending' }; }, /advertise the portal/],
        ['wrong native business', fixture => { fixture.nativeCustomer.business_id = 'other-business'; }, /native Dodo customer/],
        ['wrong native customer email', fixture => { fixture.nativeCustomer.email = 'other@example.invalid'; }, /native Dodo customer/],
        ['blocked native customer', fixture => { fixture.nativeCustomer.blocked_at = boundary; }, /native Dodo customer/],
        ['wrong native brand', fixture => { fixture.nativeSubscription.brand_id = 'other-brand'; }, /native subscription does not match/],
        ['different native paid boundary', fixture => { fixture.nativeSubscription.next_billing_date = boundary; }, /paid coverage and payment-method baseline/],
        ['payment for a different subscription', fixture => { fixture.nativePayment.subscription_ids = ['other-subscription']; }, /native payment does not prove/],
    ]) await t.test(scenario, async () => {
        const fixture = portalFixture();
        mutate(fixture);
        await assert.rejects(fixture.launch(), expected);
        assert.ok(fixture.calls.every(([method]) => method === 'GET'));
    });
});

test('portal acceptance rejects nonprivate responses, wrong hosted links and changes to the billing account', async t => {
    for (const [scenario, mutate, expected] of [
        ['live portal', fixture => { fixture.portal.url = fixture.portal.url.replace('test.customer', 'customer'); }, /HTTPS Dodo Test Mode portal link/],
        ['foreign origin', fixture => { fixture.portal.url = fixture.portal.url.replace('dodopayments.com', 'example.invalid'); }, /HTTPS Dodo Test Mode portal link/],
        ['non-HTTPS URI with same nominal origin', fixture => { fixture.portal.url = `blob:${fixture.portal.url}`; }, /HTTPS Dodo Test Mode portal link/],
        ['embedded URL credentials', fixture => { fixture.portal.url = fixture.portal.url.replace('https://', 'https://name:secret@'); }, /HTTPS Dodo Test Mode portal link/],
        ['foreign business', fixture => { fixture.portal.url = fixture.portal.url.replace(config.business, 'other_business'); }, /different test business or customer/],
        ['foreign customer', fixture => { fixture.portal.url += '&customer_id=other_customer'; }, /different test business or customer/],
        ['static sign-in link', fixture => { fixture.portal.url = fixture.portal.url.split('?')[0]; }, /dynamic portal session link/],
        ['cacheable response', fixture => { fixture.portal.cache = 'private, max-age=120'; }, /out of caches/],
        ['wallet changed after launch', fixture => { fixture.changeAfterPortal(profile => ({ ...profile, billingAccount: {} })); }, /preserve the wallet/],
    ]) await t.test(scenario, async () => {
        const fixture = portalFixture();
        mutate(fixture);
        await assert.rejects(fixture.launch(), expected);
        assert.deepEqual(fixture.calls.filter(([method]) => method === 'POST'), [['POST', '/api/billing/portal']]);
    });
});

function partialRefundFixture() {
    const paymentId = 'payment_original_deposit', lineItemId = 'line_original_deposit';
    const subject = 'fixture-wallet-owner', payment = ref('payment', paymentId);
    const first = 'a35db5ae-aa8f-4bf8-9949-efe8f1dec3dc', second = 'ca7f10cf-ec37-431f-8aed-05722585fd7d';
    const identity = { business_id: config.business, payment_id: paymentId, status: 'succeeded', is_partial: true, currency: 'USD' };
    const key = id => createHash('sha256').update(id).digest('hex');
    const details = new Map([['refund_first', { ...auth, ...identity, refund_id: 'refund_first', amount: 125,
        metadata: { callery_refund_operation: first, callery_refund_line_item: lineItemId } }],
    ['refund_second', { ...auth, ...identity, refund_id: 'refund_second', amount: 75,
        metadata: { callery_refund_operation: second, callery_refund_line_item: lineItemId } }]]);
    const makeReceipt = (id, refundId, grossMinor, alreadyRefundedMinor) => ({ id, payment, customer, refund: ref('refund', refundId), state: 'refunded',
        grossMinor, principalMicros: grossMinor * 10_000, partial: { capturedMinor: 500, lineItemId, alreadyRefundedMinor } });
    const prior = makeReceipt(first, 'refund_first', 125, 0), latest = makeReceipt(second, 'refund_second', 75, 125);
    const lot = { kind: 'prepaid', source: 'dodo', reference: paymentId, amountMicros: 5_000_000, spentMicros: 1_875_000,
        revokedMicros: 2_000_000, reversalReceipts: ['refund_first', 'refund_second'] };
    const state = { subject, checks: [{ stage: 'topup', paymentId }] };
    const profile = { localBilling: { customer }, billingAccount: { prepaidFundedMicros: 3_000_000, prepaidSpentMicros: 1_875_000,
        prepaidReservedMicros: 125_000, fundingLots: { fixture: lot }, walletRefundReceipts: { [key(second)]: latest } } };
    const paymentRow = { ...auth, ...noReversal, status: 'succeeded', currency: 'USD', payment_id: paymentId, tax: 0, total_amount: 500,
        metadata: { callery_purpose: 'wallet_topup', callery_operation_id: 'original_fixture_checkout' }, refund_status: 'partial',
        refunds: [...details.values()].reverse().map(({ refund_id, amount }) => ({ ...identity, refund_id, amount })) };
    const line = { items_id: lineItemId, amount: 500, tax: 0, refundable_amount: 300 };
    const listed = { items: [...paymentRow.refunds] };
    const deliveries = new Set(['refund_first', 'refund_second']);
    const db = { collection(name) {
        if (name === 'billing_wallet_archive') return { findOne: async query => {
            assert.equal(query.authSubject, subject);
            if (query.kind === 'funding') { assert.equal(query['data.reference'], paymentId); return { data: lot }; }
            assert.deepEqual(query, { authSubject: subject, kind: 'refund', key: key(first) });
            return { data: prior };
        } };
        assert.equal(name, 'billing_provider_event_inbox');
        return { findOne: async query => {
            assert.deepEqual(query, { 'event.provider': 'dodo', discoveryPartition: { $exists: false }, 'event.merchantAccount': config.business,
                'event.resource.id': query['event.resource.id'], 'event.providerEventType': 'refund.succeeded', 'event.environment': 'test', status: 'processed',
                'event.relatedPayment.id': paymentId });
            return deliveries.has(query['event.resource.id']) ? { _id: 'signed-delivery' } : null;
        } };
    } };
    const fetcher = testProvider(url => {
        if (url.pathname === `/payments/${paymentId}`) return paymentRow;
        if (url.pathname === `/payments/${paymentId}/line-items`) {
            assert.equal(url.searchParams.get('currency'), 'USD');
            return { currency: 'USD', partial_refund_allowed: true, items: [line] };
        }
        if (url.pathname === '/refunds') {
            assert.equal(url.searchParams.get('customer_id'), customer.id);
            assert.equal(url.searchParams.get('page_size'), '100');
            return listed;
        }
        const detail = details.get(url.pathname.replace('/refunds/', ''));
        assert.ok(detail);
        return detail;
    });
    return { db, profile, state, first, second, prior, latest, lot, paymentRow, listed, details, line, deliveries, fetcher };
}

test('operator acceptance verifies two native partial returns against a partly spent deposit and replays without writing', async () => {
    const { db, profile, state, first, second, fetcher } = partialRefundFixture();
    const before = structuredClone(profile);
    const verify = operation => verifyOperatorRefund(config, db, profile, state, operation, fetcher);
    const expected = { stage: 'verify-operator-refund', verified: true, outcome: 'partial_principal_returned', refundMinor: 75,
        totalRefundedMinor: 200, successfulRefunds: 2, spentMicros: 1_875_000, availableMicros: 1_000_000 };
    assert.deepEqual(await verify(second), expected);
    assert.deepEqual(await verify(second), expected);
    assert.deepEqual(await verify(first), { ...expected, refundMinor: 125 });
    assert.deepEqual(profile, before);
});

test('operator acceptance can read an exhausted original deposit after wallet history compaction', async () => {
    const { db, profile, state, second, lot, fetcher } = partialRefundFixture();
    profile.billingAccount.fundingLots = {};
    profile.billingAccount.prepaidSpentMicros = lot.spentMicros = 3_000_000;
    profile.billingAccount.prepaidReservedMicros = 0;
    assert.equal((await verifyOperatorRefund(config, db, profile, state, second, fetcher)).availableMicros, 0);
});

test('operator acceptance rejects apparent duplicate submissions, inferred principal and incomplete delivery', async t => {
    for (const [scenario, mutate, expected] of [
        ['duplicate submitted operation', fixture => {
            const row = { ...fixture.details.get('refund_second'), refund_id: 'refund_duplicate', status: 'failed' };
            fixture.details.set(row.refund_id, row);
            fixture.paymentRow.refunds.push(row);
            fixture.listed.items.push(row);
        }, /exactly one original Dodo refund/],
        ['duplicate submitted earlier operation', fixture => {
            const row = { ...fixture.details.get('refund_first'), refund_id: 'refund_duplicate', status: 'failed' };
            fixture.details.set(row.refund_id, row);
            fixture.paymentRow.refunds.push(row);
            fixture.listed.items.push(row);
        }, /distinct operator request/],
        ['refund hidden from payment', fixture => {
            fixture.listed.items.push({ ...fixture.listed.items[0], refund_id: 'refund_duplicate' });
        }, /disagree about the submitted returns/],
        ['wrong brand', fixture => { fixture.details.get('refund_first').brand_id = 'wrong_brand'; }, /payment, scope or status/],
        ['wrong wallet line', fixture => { fixture.details.get('refund_second').metadata.callery_refund_line_item = 'other_line'; }, /same original line/],
        ['wrong prior cumulative amount', fixture => { fixture.latest.partial.alreadyRefundedMinor = 126; }, /prior confirmed principal/],
        ['inconsistent provider refundable amount', fixture => { fixture.line.refundable_amount = 299; }, /cumulative confirmed returns/],
        ['taxed payment', fixture => { fixture.paymentRow.tax = 1; }, /tax-free USD 5/],
        ['missing automatic signed delivery', fixture => { fixture.deliveries.delete('refund_first'); }, /signed Dodo delivery/],
        ['second wallet debit', fixture => { fixture.profile.billingAccount.prepaidFundedMicros -= 750_000; }, /one wallet debit per confirmed return/],
    ]) await t.test(scenario, async () => {
        const fixture = partialRefundFixture();
        mutate(fixture);
        const { db, profile, state, second, fetcher } = fixture;
        await assert.rejects(verifyOperatorRefund(config, db, profile, state, second, fetcher), expected);
    });
});

test('genuine renewal requires one native boundary payment and a processed signed inbox event', async () => {
    const payment = ref('payment', 'real_renewal');
    const profile = { localBilling: local(payment), billingAccount: wallet };
    const nativePayment = recurringPayment(payment.id, subscription.id, boundary, end, 1000);
    const pending = { stage: 'renewal', source };
    let extra = false;
    const fetcher = testProvider(url => {
        if (url.pathname === '/payments') {
            assert.equal(url.searchParams.get('customer_id'), customer.id);
            assert.equal(url.searchParams.get('brand_id'), config.brand);
            assert.equal(url.searchParams.get('subscription_id'), subscription.id);
            return { items: [listRow(payment.id), ...(extra ? [listRow('duplicate_renewal')] : [])] };
        }
        if (url.pathname.startsWith('/payments/')) return { ...nativePayment, payment_id: url.pathname.split('/').at(-1) };
        return native(subscription, sourceOffer, end);
    });
    await assert.rejects(verifyRenewalBoundary(config, inbox(payment.id, false), profile, pending, fetcher), /signed Dodo delivery/);
    assert.equal((await verifyRenewalBoundary(config, inbox(payment.id), profile, pending, fetcher)).stage, 'verify-renewal');
    extra = true;
    await assert.rejects(verifyRenewalBoundary(config, inbox(payment.id), profile, pending, fetcher), /one completed payment/);
});

test('scheduled plan change is verified only against the frozen target and boundary', async () => {
    const payment = ref('payment', 'payment_scheduled');
    const profile = { localBilling: { ...local(payment, targetOffer), allowance: targetAllowance,
        terms: { catalogVersion: 'target-v2', planKey: 'pro', price: { amountMinor: 2000 } },
        planChange: { id: 'saved-change', state: 'applied', effectiveAt: new Date(boundary), appliedPayment: payment } }, billingAccount: wallet };
    const pending = { stage: 'schedule', source, operationId: 'saved-change', productId: targetOffer.id, offerVersion: 'target-v2', targetPriceMinor: 2000,
        targetAllowance, plan: 'pro' };
    const fetcher = testProvider(url => url.pathname === '/payments' ? { items: [listRow(payment.id)] }
        : url.pathname.startsWith('/payments/') ? recurringPayment(payment.id, subscription.id, boundary, end, 2000, 'plan_change')
            : native(subscription, targetOffer, end));
    assert.equal((await verifyRenewalBoundary(config, inbox(payment.id), profile, pending, fetcher)).stage, 'verify-schedule');
    await assert.rejects(verifyRenewalBoundary(config, inbox(payment.id), profile, { ...pending, operationId: 'different-change' }, fetcher), /saved plan change/);
    await assert.rejects(verifyRenewalBoundary(config, inbox(payment.id), profile, { ...pending, targetPriceMinor: 1900 }, fetcher));
});

test('replacement retains source, wallet and exactly one new payment', async () => {
    const payment = ref('payment', 'payment_replacement'), target = ref('subscription', 'subscription_replacement');
    const pending = { source, subject: 'fixture-owner', operationId: 'replacement-operation', plan: 'pro', offerVersion: 'target-v2',
        productId: targetOffer.id, targetPriceMinor: 2000, targetAllowance };
    const proof = { terms: { replacement: { sourceContractId: source.contractId, sourceSubscription: subscription, sourceOffer,
        sourceCoverage: { payment: initial, startsAt: source.paidFrom, endsAt: boundary } } } };
    const profile = { billingAccount: wallet, localBilling: { ...local(payment, targetOffer), initialPayment: payment,
        contractId: pending.operationId, subscription: target, allowance: targetAllowance,
        terms: { catalogVersion: 'target-v2', planKey: 'pro' } } };
    const amount = { ...recurringPayment(payment.id, target.id, boundary, end, 2000, 'new'),
        metadata: { callery_operation_id: pending.operationId, callery_purpose: 'subscription' } };
    const db = { collection(name) {
        assert.equal(name, 'billing_replaced_subscriptions');
        return { findOne: async query => {
            assert.equal(query.subject, pending.subject);
            assert.equal(query['source.subscription.id'], subscription.id);
            return { source: { paidThrough: { payment: initial, end: new Date(boundary) } } };
        } };
    } };
    const fetcher = testProvider(url => {
        if (url.pathname === '/payments') return { items: url.searchParams.get('subscription_id') === target.id ? [listRow(payment.id)] : [] };
        return url.pathname.endsWith(target.id) ? native(target, targetOffer, end) : native(subscription, sourceOffer, boundary, 'cancelled');
    });
    await verifyReplacement(config, db, profile, pending, proof, amount, fetcher);
    await assert.rejects(verifyReplacement(config, db, { ...profile, billingAccount: { ...wallet, prepaidFundedMicros: 0 } }, pending, proof, amount, fetcher),
        /preserved wallet/);
});

test('immediate upgrade requires the approved standalone card payment, no extra charge and unchanged renewal', async () => {
    const payment = ref('payment', 'payment_upgrade'), invoice = ref('invoice', 'invoice_upgrade');
    const pending = { source, operationId: 'immediate-operation', grossMinor: 550, approvedGrossMinor: 550, taxMinor: 50,
        plan: 'pro', offerVersion: 'target-v2', productId: targetOffer.id, targetPriceMinor: 2000, targetAllowance, baselinePaymentIds: [initial.id] };
    const row = { ...auth, invoice_id: invoice.id, customer: auth.customer, status: 'paid', frequency: { type: 'one_time' }, collection_method: 'manual',
        metadata: { callery_immediate_upgrade_id: pending.operationId }, currency: 'USD', total_amount: 550, tax: 50, amount_due: 0, amount_paid: 550,
        amount_refunded: 0, credits: 0, discount_ids: [], subscription_ids: [], payments: [{ payment_id: payment.id, amount: 550, status: 'succeeded' }] };
    const card = { ...auth, ...noReversal, payment_id: payment.id, invoice_id: invoice.id, status: 'succeeded', currency: 'USD', total_amount: 550,
        tax: 50, card_last_four: '1234', subscription_ids: [], service_periods: [] };
    assert.throws(() => assertNativeImmediateEvidence(config, { ...pending, invoiceId: invoice.id }, { ...row, amount_paid: 549 }, card), /approved gross/);
    const profile = { localBilling: { ...local(initial, targetOffer), allowance: targetAllowance, terms: { catalogVersion: 'target-v2', planKey: 'pro' },
        paidThrough: { start: new Date(source.paidFrom), end: new Date(source.paidThrough), payment: initial } }, billingAccount: wallet,
        billingImmediateUpgrade: { id: pending.operationId, phase: 'applied', terms: { gross: { amountMinor: 550 } }, taxMinor: 50,
            draft: { invoice }, sourcePayment: initial, payment } };
    let extra = false;
    const fetcher = testProvider(url => {
        if (url.pathname === `/billing/invoices/${invoice.id}`) return row;
        if (url.pathname === `/payments/${payment.id}`) return card;
        if (url.pathname === '/payments') return { items: [listRow(initial.id), listRow(payment.id), ...(extra ? [listRow('second-payment')] : [])] };
        return { ...native(subscription, targetOffer, source.paidThrough), recurring_pre_tax_amount: 2000 };
    });
    assert.equal((await verifyImmediateUpgrade(config, inbox(payment.id), profile, pending, fetcher)).stage, 'verify-immediate');
    extra = true;
    await assert.rejects(verifyImmediateUpgrade(config, inbox(payment.id), profile, pending, fetcher), /second successful payment/);
});

test('resume recovers one quote after interruption and refuses changed approval amounts', async () => {
    const record = { id: 'saved-quote', target: { catalogVersion: 'target-v2', offer: targetOffer }, quoteExpiresAt: new Date(end),
        sourceContractId: source.contractId, sourcePayment: initial, terms: { gross: { amountMinor: 550 } }, taxMinor: 50 };
    const state = { subject: 'fixture-owner', email: 'fixture@example.invalid', run: 'fixture-run',
        pending: { stage: 'immediate', source, offerVersion: 'target-v2', productId: targetOffer.id, intentAt: boundary, previousOperationId: 'older-quote' } };
    const db = { collection(name) {
        assert.equal(name, 'users');
        return { findOne: async query => {
            assert.equal(query.authSubject, state.subject);
            assert.equal(query.dodoSandboxFixtureRunId, state.run);
            return { billingImmediateUpgrade: record };
        } };
    } };
    assert.equal((await refreshPending(db, state)).operationId, record.id);
    assert.equal(state.pending.grossMinor, 550);
    assert.equal((await refreshPending(db, state)).operationId, record.id);
    record.terms.gross.amountMinor = 551;
    await assert.rejects(refreshPending(db, state), /saved immediate upgrade amount changed/);
});

function failedRenewalFixture() {
    const retrySource = { ...source, interval: 'month', usageAnchor: source.paidFrom };
    const subject = 'fixture-owner';
    const retained = { recordings: ['saved-recording'], exports: [{ id: 'saved-export', status: 'completed', expiresAt: '2026-12-01T00:00:00Z' }] };
    const pending = { stage: 'renewal', source: retrySource, subject, retained };
    const failure = { ...recurringPayment('payment_failed', subscription.id, boundary, end, 1000),
        status: 'failed', invoice_id: 'renewal-invoice', created_at: '2026-10-01T00:00:02Z', service_periods: [] };
    const invoice = { ...auth, invoice_id: failure.invoice_id, billing_mode: 'normal', collection_method: 'auto_charge', subscription_ids: [subscription.id],
        lines: [{ kind: 'subscription', subscription_id: subscription.id, product_id: sourceOffer.id, quantity: 1,
            tax_inclusive: false, unit_amount: 1000, period_start: boundary, period_end: end }],
        currency: 'USD', tax: 83, total_amount: 1083, credits: 0, discount_ids: [], amount_refunded: 0, amount_due: 1083, amount_paid: 0,
        status: 'past_due', payments: [{ payment_id: failure.payment_id, status: 'failed' }] };
    const profile = { billingAccount: wallet, localBilling: { ...local(initial),
        paidThrough: { start: new Date(retrySource.paidFrom), end: new Date(boundary), payment: initial } } };
    const now = new Date('2026-10-01T00:05:00Z');
    let signed = true, retainedExport = true;
    const db = { collection(name) {
        if (name === 'billing_provider_event_inbox') return { findOne: async query => {
            assert.equal(query['event.merchantAccount'], config.business);
            assert.equal(query['event.environment'], 'test');
            assert.deepEqual(query.discoveryPartition, { $exists: false });
            assert.equal(query.status, 'processed');
            return signed && { _id: 'fixture-signed-delivery' };
        } };
        assert.ok(['recordings', 'export_jobs'].includes(name));
        return { find(query) {
            assert.equal(query.authSubject, subject);
            return { limit: () => ({ toArray: async () => name === 'recordings' ? [{ _id: 'saved-recording' }]
                : retainedExport ? [{ _id: 'saved-export', status: 'completed', archiveExpiresAt: new Date(retained.exports[0].expiresAt) }] : [] }) };
        } };
    } };
    return { retrySource, pending, failure, invoice, profile, now, db, unsigned: () => { signed = false; }, revokeExport: () => { retainedExport = false; } };
}

test('failed recurring renewal checks the native unpaid invoice, signed decline, access and retained archive', async () => {
    const f = failedRenewalFixture();
    const fetcher = testProvider(url => url.pathname === `/billing/invoices/${f.invoice.invoice_id}` ? f.invoice
        : url.pathname.startsWith('/payments/') ? f.failure : native(subscription, sourceOffer, boundary, 'on_hold'));
    const observe = profile => verifyFailedRenewal(config, f.db, profile, f.pending, f.failure.payment_id, fetcher, f.now);
    const accepted = await observe(f.profile);
    assert.equal(accepted.failedPaymentId, f.failure.payment_id);
    assert.equal(accepted.amountMinor, 1083);
    assert.equal(accepted.retainedExports, 1);
    await assert.rejects(observe({ ...f.profile, localBilling: local(ref('payment', 'fabricated-paid')) }), /original paid coverage/);
    f.invoice.lines[0].period_end = '2026-11-02T00:00:00Z';
    await assert.rejects(observe(f.profile), /exact unpaid renewal period/);
    f.invoice.lines[0].period_end = end;
    f.revokeExport();
    await assert.rejects(observe(f.profile), /revoked a previously retained export/);
    f.unsigned();
    await assert.rejects(observe(f.profile), /signed Dodo delivery/);
});

function retryFixture(outcome = 'succeeded') {
    const f = failedRenewalFixture(), attempt = ref('payment', 'payment_retry');
    const failedRenewal = { failedPaymentId: f.failure.payment_id, invoiceId: f.invoice.invoice_id, amountMinor: 1083, taxMinor: 83, startsAt: boundary, endsAt: end };
    const confirmedAt = '2026-10-01T00:03:00Z';
    const operation = { id: 'retry-operation', state: 'submitting', confirmedAt: new Date(confirmedAt), expiresAt: new Date(f.now),
        quote: { invoice: ref('invoice', f.invoice.invoice_id), failedPayment: ref('payment', f.failure.payment_id), due: { currency: 'USD', amountMinor: 1083 }, sendsUsed: 0 },
        target: { customer, subscription, offer: sourceOffer, interval: 'month',
            principal: { currency: 'USD', amountMinor: 1000 }, startsAt: boundary, endsAt: end } };
    Object.assign(f.pending, { failedRenewal, retryQuote: { id: operation.id, sendsUsed: 0, expiresAt: f.now.toISOString() },
        retryApproval: { operationId: operation.id, grossMinor: 1083, sendsUsed: 0, attempts: [f.failure.payment_id], confirmedAt } });
    if (outcome === 'succeeded') {
        f.profile.localBilling = local(attempt);
        Object.assign(f.invoice, { status: 'paid', amount_due: 0, amount_paid: 1083 });
    }
    f.profile.localBilling.renewalRecovery = operation;
    f.invoice.payments.push({ payment_id: attempt.id, status: outcome });
    const card = { ...recurringPayment(attempt.id, subscription.id, boundary, end, 1000), status: outcome, invoice_id: f.invoice.invoice_id, created_at: confirmedAt };
    let sends = 1;
    const fetcher = testProvider(url => url.pathname === `/payments/${f.failure.payment_id}/retry` ? { can_retry: false, sends_used: sends, sends_allowed: 1 }
        : url.pathname === '/payments' ? { items: outcome === 'succeeded' ? [listRow(attempt.id)] : [] }
            : url.pathname.endsWith(attempt.id) ? card : f.invoice);
    return { ...f, attempt, noManualSend: () => { sends = 0; },
        verify: () => verifyRenewalRetry(config, f.db, f.profile, f.pending, { usageReady: outcome === 'succeeded' }, fetcher, f.now) };
}

test('uncertain manual renewal replay proves one native retry and rejects automatic recovery or a second attempt', async () => {
    const f = retryFixture();
    assert.equal(f.profile.localBilling.renewalRecovery.retryPayment, undefined, 'The fixture models an interrupted app response.');
    const result = await f.verify();
    assert.equal(result.outcome, 'paid');
    assert.equal(result.paymentId, f.attempt.id);
    f.invoice.payments.push({ payment_id: 'different-attempt', status: 'failed' });
    await assert.rejects(f.verify(), /exactly one new attempt/);
    f.invoice.payments.pop();
    f.noManualSend();
    await assert.rejects(f.verify(), /exactly one approved manual send/);
});

test('a declined manual retry leaves exact original service and exports intact', async () => {
    const f = retryFixture('failed');
    const result = await f.verify();
    assert.equal(result.outcome, 'declined');
    assert.equal(result.retainedExports, 1);
    assert.equal(result.retainedRecordings, 1);
    f.profile.billingRecovery = { purgingAt: f.now };
    await assert.rejects(f.verify(), /must not start archive deletion/);
});

test('retry confirmation is journaled before one POST and can only be read after an interrupted response', async () => {
    const pending = {}, approval = { operationId: 'saved-retry', grossMinor: 1083, attempts: ['initial-failure'], sendsUsed: 0 };
    let saves = 0, posts = 0;
    const journal = async () => { saves++; assert.deepEqual(pending.retryApproval, approval); };
    const submit = async id => {
        posts++;
        assert.equal(saves, 1);
        assert.equal(id, approval.operationId);
        throw new Error('The response was lost.');
    };
    await assert.rejects(submitRenewalRetryOnce(pending, approval, journal, submit), /response was lost/);
    assert.equal(await submitRenewalRetryOnce(pending, approval, journal, submit), false);
    await assert.rejects(submitRenewalRetryOnce(pending, { ...approval, grossMinor: 1084 }, journal, submit), /same saved approval/);
    assert.deepEqual({ saves, posts }, { saves: 1, posts: 1 });
});
