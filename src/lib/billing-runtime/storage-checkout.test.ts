import assert from 'node:assert/strict';
import test from 'node:test';
import { managedLaunchOfferDraft, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { nextPostpaidCollection } from '@/lib/billing/postpaid-collection';
import { externalReference } from '@/lib/billing/providers/contract';
import { reconcileProviderPurchase } from '@/lib/billing/purchases';
import { storageAddonForRenewal } from '@/lib/billing/storage-addon';
import { testProductIds, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { listCustomerPaymentHistory } from './customer-history';
import { startDodoPlanCheckout } from './customer-routing';
import { loadConfiguredDodoRuntime } from './dodo-config';
import { applyPurchasedBilling } from './fulfillment';
import { setFounderMode } from './founder-sales';
import { visiblePlans } from './offer-views';

// Synthetic fixtures. Test the real checkout and settlement adapters without a provider account.
const scope = { provider: 'dodo', environment: 'test', merchantAccount: 'test-merchant' } as const;
const origin = 'https://app.example.test';
const settings = {
    DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'test-brand',
    DODO_PAYMENTS_API_KEY: 'dodo_test_fixture', DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
    NEXT_PUBLIC_APP_URL: origin, DODO_PAYMENTS_MODE: 'test', DODO_PAYMENTS_COLLECTION_ENABLED: 'true',
};
async function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const user = userFixture();
    await memory.collection('users').insertOne({ ...user });
    Object.assign(memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    const draft = managedLaunchOfferDraft(testProductIds);
    const publication = await publishOfferCatalog(db, prepareOfferPublication(draft, scope), null, 'admin', async () => {});
    await setFounderMode(db, scope, null, 'public', 'admin');
    const pack = publication.storageAddons!.find(tier => tier.key === 'storage-500')!;
    const plan = (key: string) => publication.offers.find(row => row.planKey === key)!;
    const start = (key: string, version?: string) => startDodoPlanCheckout(user.authSubject, key, plan(key).catalogVersion,
        { success: origin, cancel: origin }, db, () => loadConfiguredDodoRuntime(db, settings), version);
    return { memory, db, user, draft, publication, pack, plan, start };
}

test('public prices omit pack identifiers and names, and an empty publication never invents packs', async () => {
    const { db, publication } = await fixture();
    const expected = [[50, 300], [100, 600], [250, 1500], [500, 2900], [1024, 5800]]
        .map(([gib, amountMinor]) => ({ storageBytes: gib * 1024 ** 3, amountMinor }));
    for (const ready of [true, false]) {
        const plans = await visiblePlans(db, publication, ready);
        assert.deepEqual(plans.filter(plan => plan.storagePacks).map(plan => plan.key), ['standard', 'pro']);
        for (const plan of plans) {
            assert.deepEqual(plan.storagePacks, plan.key === 'lifetime' ? undefined : expected);
            assert.equal(plan.storageAddons, undefined);
            assert.equal(plan.isPurchasable, ready);
        }
    }
    const empty = await visiblePlans(db, { ...publication, storageAddons: [] }, true);
    assert.equal(empty.some(plan => plan.storagePacks), false);
});

test('launch offers show the per-audio-minute rates after managed weighting', async () => {
    const { db, publication } = await fixture();
    const plans = await visiblePlans(db, publication, true);
    assert.deepEqual(plans.map(plan => [plan.key, Object.fromEntries(plan.usagePricing!.providers.map(
        provider => [provider.id, provider.usdPerMinute]))]), [
        ['standard', { soniox: '0.05', elevenlabs: '0.1', gemini: '0.1' }],
        ['pro', { soniox: '0.04', elevenlabs: '0.08', gemini: '0.08' }],
        ['lifetime', { soniox: '0.035', elevenlabs: '0.07', gemini: '0.07' }],
    ]);
});

test('only eligible buyers see initial storage, and the leased checkout rejects stale packs and Founder', async t => {
    const network = t.mock.method(globalThis, 'fetch', async () => { throw new Error('Unexpected request'); });
    const { user, db, publication, start, pack, memory } = await fixture();
    const plans = await visiblePlans(db, publication, true, user);
    assert.equal(plans.some(plan => plan.storagePacks), false);
    assert.deepEqual(plans.filter(plan => plan.storageAddons?.length).map(plan => plan.key), ['standard', 'pro']);
    for (const buyer of [undefined, { ...user, disabled: true }]) {
        assert.equal((await visiblePlans(db, publication, true, buyer)).some(plan => plan.storageAddons), false);
    }
    assert.equal((await visiblePlans(db, publication, false, user)).some(plan => plan.storageAddons), false);
    await assert.rejects(start('lifetime', pack.version), /pack is unavailable/);
    await assert.rejects(start('pro', '0'.repeat(64)), /pack is unavailable/);
    assert.equal(memory.collection('billing_provider_purchases').values.length, 0);
    assert.equal(network.mock.callCount(), 0);
});

test('Standard and Pro submit the exact initial Dodo amount for every launch pack or no pack', async t => {
    const prices = { standard: [1000, 1300, 1600, 2500, 3900, 6800], pro: [2000, 2300, 2600, 3500, 4900, 7800] };
    const submissions: number[] = [];
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        for (const key of ['standard', 'pro'] as const) {
            if (path === '/products/' + testProductIds[key]) return Response.json({
                business_id: scope.merchantAccount, brand_id: settings.DODO_PAYMENTS_BRAND_ID,
                product_id: testProductIds[key], is_recurring: true, credit_entitlements: [],
                price: { type: 'recurring_price', currency: 'USD', price: prices[key][0], payment_frequency_count: 1,
                    payment_frequency_interval: 'Month', subscription_period_count: 20, subscription_period_interval: 'Year' },
            });
        }
        if (path !== '/checkouts' || init?.method !== 'POST') throw new Error('Unexpected request');
        submissions.push(JSON.parse(String(init.body)).subscription_data.on_demand.product_price);
        return Response.json({ session_id: 'session_fixture', checkout_url: 'https://test.checkout.dodopayments.com/session/session_fixture' });
    });
    for (const key of ['standard', 'pro'] as const) {
        for (const gib of [0, 50, 100, 250, 500, 1024]) {
            const { db, user, publication, start } = await fixture();
            const plan = (await visiblePlans(db, publication, true, user)).find(row => row.key === key)!;
            const tiers = plan.storageAddons!;
            assert.deepEqual(tiers.map(tier => tier.storageBytes / 1024 ** 3), [50, 100, 250, 500, 1024]);
            const pack = tiers.find(tier => tier.storageBytes === gib * 1024 ** 3);
            assert.equal((await start(key, pack?.version)).status, 'checkout_ready');
        }
        assert.deepEqual(submissions.splice(0), prices[key]);
    }
});

test('published initial pack requires a matching Dodo payment and never inflates the base or renews twice', async t => {
    const { user, db, publication, draft, start, pack, memory } = await fixture();
    const productId = draft.bindings.find(row => row.key === 'standard')!.productId;
    const binding = { business_id: scope.merchantAccount, brand_id: settings.DODO_PAYMENTS_BRAND_ID };
    const identity = { subscription_id: 'auth_fixture', customer: { customer_id: 'customer_fixture' } };
    const submitted: { product_cart: unknown; metadata: Record<string, string>; subscription_data: { on_demand: unknown } }[] = [];
    const payment = {
        ...identity, ...binding, payment_id: 'pay_fixture', currency: 'USD', total_amount: 1060, tax: 60, status: 'succeeded',
        checkout_session_id: 'session_fixture', metadata: {} as Record<string, string>, charge_type: 'new', refunds: [], disputes: [],
        subscription_ids: [identity.subscription_id], includes_usage: false, is_update_payment_method: false, is_multi_subscription: false,
        product_cart: [{ product_id: productId, quantity: 1 }], service_periods: [], created_at: new Date().toISOString(),
    };
    t.mock.method(globalThis, 'fetch', async (url: RequestInfo | URL, init?: RequestInit) => {
        const path = new URL(String(url)).pathname;
        if (path === '/products/' + productId) return Response.json({
            ...binding, product_id: productId, is_recurring: true, credit_entitlements: [],
            price: { type: 'recurring_price', currency: 'USD', price: 1000, payment_frequency_count: 1, payment_frequency_interval: 'Month',
                subscription_period_count: 20, subscription_period_interval: 'Year' },
        });
        if (path === '/checkouts' && init?.method === 'POST') {
            submitted.push(JSON.parse(String(init.body)));
            return Response.json({ session_id: 'session_fixture', checkout_url: 'https://test.checkout.dodopayments.com/session/session_fixture' });
        }
        if (path === '/checkouts/session_fixture') return Response.json({
            id: 'session_fixture', payment_status: 'succeeded', payment_id: payment.payment_id,
        });
        if (path === '/payments/pay_fixture') return Response.json(payment);
        if (path === '/payments') return Response.json({ items: [payment] });
        if (path === '/subscriptions/auth_fixture') return Response.json({
            ...identity, ...binding, product_id: productId, on_demand: true, status: 'active', has_payment_method: true,
            cancel_at_next_billing_date: false, next_billing_date: '2099-01-01T00:00:00Z', metadata: submitted[0].metadata,
            billing_mode: 'normal', quantity: 1, currency: 'USD', tax_inclusive: false, addons: [], meters: [],
            credit_entitlement_cart: [], meter_credit_entitlement_cart: [],
        });
        throw new Error('Unexpected request');
    });
    const { adapter } = (await loadConfiguredDodoRuntime(db, settings))!;
    await assert.rejects(adapter.postpaid!.startCheckout({
        operationId: 'forged', interval: 'month', mandateOnly: false, customer: { email: user.email },
        offer: externalReference(scope, 'offer', productId), price: { currency: 'USD', amountMinor: 1000 },
        initialStorageAddon: { version: pack.version, amountMinor: 1 }, returnUrl: origin, cancelUrl: origin,
    }), /outside the verified publication/);
    const opened = await start('standard', pack.version);
    assert.equal(opened.status, 'checkout_ready');
    assert.equal(submitted.length, 1);
    assert.deepEqual(submitted[0].product_cart, [{ product_id: productId, quantity: 1 }]);
    assert.deepEqual(submitted[0].subscription_data.on_demand, {
        mandate_only: false, product_price: 3900, product_currency: 'USD', product_description: 'Monthly plan $10.00 + 500 GiB storage $29.00',
    });
    assert.equal(submitted[0].metadata.callery_storage_addon_version, pack.version);
    assert.equal(memory.user().localBilling, undefined);
    const settle = () => reconcileProviderPurchase(user.authSubject, opened.operationId, {
        db, adapter, fulfill: proof => applyPurchasedBilling(proof, db, adapter),
    });
    payment.metadata = { ...submitted[0].metadata, callery_storage_addon_version: '1'.repeat(64) };
    await assert.rejects(settle(), /match this checkout/);
    payment.metadata = submitted[0].metadata;
    await assert.rejects(settle(), /does not cover/);
    payment.total_amount = 3961;
    await assert.rejects(settle(), /does not cover/);
    assert.equal(memory.user().localBilling, undefined);
    // A verified purchase honors the saved version even after publication removes the pack.
    await publishOfferCatalog(db, prepareOfferPublication({ ...draft, storageAddons: [] }, scope), publication._id, 'admin', async () => {});
    payment.total_amount = 3960;
    assert.equal((await settle())?.status, 'paid');
    assert.equal((await settle())?.status, 'paid');
    const confirmed = memory.user();
    assert.equal(confirmed.storageAllocation, 520 * 1024 ** 3);
    assert.equal(confirmed.transcriptionAllocation, 300 * 60);
    assert.equal(confirmed.billingSettings.usage.storage, false);
    assert.deepEqual(confirmed.localBilling?.paidThrough?.storageAddon, pack);
    assert.equal(confirmed.localBilling?.terms.price.amountMinor, 1000);
    const usage = confirmed.billingAccount!.postpaidUsage!;
    assert.equal(usage.baseMinor, 1000);
    const renewal = nextPostpaidCollection(usage, usage.cycle.end, false, storageAddonForRenewal(confirmed.localBilling!, usage.cycle));
    assert.ok(renewal?.kind === 'renewal');
    assert.equal(renewal.amountMinor, 3900);
    const renewalWithUsage = nextPostpaidCollection({ ...usage, outstandingMicros: 9_000_000 }, usage.cycle.end, false,
        storageAddonForRenewal(confirmed.localBilling!, usage.cycle));
    assert.ok(renewalWithUsage?.kind === 'renewal');
    assert.equal(renewalWithUsage.amountMinor, 4800);
    const history = await listCustomerPaymentHistory(adapter, usage.customer, 12, 0);
    assert.equal(history.invoices.length, 1);
    assert.equal(history.invoices[0].amount, 39.60);
    assert.equal(history.invoices[0].reference, 'Subscription and storage pack');
    assert.equal(history.invoices[0].status, 'Paid');
    assert.ok(!JSON.stringify(history).includes(pack.version));
});
