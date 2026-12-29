import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import test from 'node:test';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type ProviderScope } from '@/lib/billing/providers/contract';
import { contractFixture, MemoryBillingDatabase, userFixture } from '@/test/billing-fixtures';
import { assertConfiguredDodoScope, loadConfiguredDodoRuntime } from './dodo-config';
import { getDodoCatalogScope } from './dodo-settings';
import { dodoPaymentConnection } from './dodo-payment-provider';
import { createDodoSettlementAdapter, resolveSettlementAdapter } from './provider-resolver';

const appOrigin = 'https://app.getcallery.com';
const testScope = { provider: 'dodo', merchantAccount: 'fixture-business', environment: 'test' } as const;
const liveScope = { ...testScope, environment: 'live' } as const;
const signingKey = (mode: string) => Buffer.from(`synthetic ${mode} signing secret`);
const settingsFor = ({ environment, merchantAccount }: ProviderScope) => ({
    DODO_PAYMENTS_MODE: environment,
    DODO_PAYMENTS_BUSINESS_ID: merchantAccount,
    DODO_PAYMENTS_BRAND_ID: 'fixture-brand',
    DODO_PAYMENTS_API_KEY: `dodo_${environment}_fixture`,
    DODO_PAYMENTS_WEBHOOK_KEY: `whsec_${signingKey(environment).toString('base64')}`,
    DODO_PAYMENTS_COLLECTION_ENABLED: 'true',
    NEXT_PUBLIC_APP_URL: appOrigin,
});
const offer = { key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000,
    storageBytes: 2000, weightedSeconds: 1000, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true };
const input = { offers: [offer], bindings: [{ key: 'standard', productId: 'monthly-fixture' }] };

async function publish(db: ReturnType<MemoryBillingDatabase['asDb']>, scope: ProviderScope, expectedId: string | null = null, draft = input) {
    return publishOfferCatalog(db, prepareOfferPublication(draft, scope), expectedId, 'fixture-admin', async () => {});
}

test('Dodo requires explicit mode, matching credentials and valid origin for either environment', async () => {
    const settings = settingsFor(testScope);
    const db = new MemoryBillingDatabase().asDb();
    assert.equal(await loadConfiguredDodoRuntime(db, { ...settings, DODO_PAYMENTS_MODE: undefined }), null);
    assert.equal(await loadConfiguredDodoRuntime(db, { ...settings, DODO_PAYMENTS_MODE: 'off' }), null);
    assert.deepEqual(getDodoCatalogScope(settings), testScope);
    assert.deepEqual(getDodoCatalogScope({ ...settings, NEXT_PUBLIC_APP_URL: 'https://staging.example.test' }), testScope);
    assert.deepEqual(getDodoCatalogScope(settingsFor(liveScope)), liveScope);
    for (const invalid of [
        { DODO_PAYMENTS_MODE: '' }, { DODO_PAYMENTS_MODE: 'Test' }, { DODO_PAYMENTS_API_KEY: 'dodo_live_fixture' },
        { DODO_PAYMENTS_BRAND_ID: 'not a valid id' }, { DODO_PAYMENTS_BUSINESS_ID: '' }, { DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_!invalid' },
        { NEXT_PUBLIC_APP_URL: 'https://getcallery.com' }, { NEXT_PUBLIC_APP_URL: 'https://getcallery.com.' },
        { NEXT_PUBLIC_APP_URL: 'http://app.getcallery.com' }, { NEXT_PUBLIC_APP_URL: 'https://user:pass@app.getcallery.com' },
    ]) {
        const overridden = { ...settings, ...invalid };
        assert.equal(getDodoCatalogScope(overridden), null);
        await assert.rejects(loadConfiguredDodoRuntime(db, overridden), /requires a matching mode/);
    }
    assert.equal(getDodoCatalogScope({ ...settingsFor(liveScope), NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com:8443' }), null);
    assert.equal(getDodoCatalogScope({ ...settingsFor(liveScope), NEXT_PUBLIC_APP_URL: 'https://staging.example.test' }), null);
    await assert.rejects(resolveSettlementAdapter(testScope, settingsFor(liveScope)), /matching mode/);
    await assert.rejects(resolveSettlementAdapter({ ...testScope, merchantAccount: 'other' }, settings), /matching mode/);
    await assert.rejects(resolveSettlementAdapter({ ...testScope, provider: 'unregistered' }, settings), /unavailable/);
});

test('each mode requires its verified publication, preserves settlement during pause and independently opts in to portal', async () => {
    const db = new MemoryBillingDatabase().asDb();
    for (const scope of [testScope, liveScope]) {
        const settings = { ...settingsFor(scope), DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: 'true' };
        const customer = externalReference(scope, 'customer', 'fixture-customer');
        const unpublished = await loadConfiguredDodoRuntime(db, settings);
        assert.equal(unpublished?.collectionStatus, 'publication_required');
        assert.equal(unpublished?.adapter.customerPortal, undefined);
        assert.equal(dodoPaymentConnection(unpublished, customer).collectionEnabled, false);
        const publication = await publish(db, scope);
        const paused = await loadConfiguredDodoRuntime(db, { ...settings, DODO_PAYMENTS_COLLECTION_ENABLED: 'TRUE' });
        assert.equal(paused?.collectionStatus, 'paused');
        assert.equal(paused?.publication?._id, publication._id);
        assert.equal(dodoPaymentConnection(paused, customer).collectionEnabled, false);
        assert.ok(paused?.adapter.postpaid && paused.adapter.reversalHistory);
        assert.equal(paused.adapter.customerPortal, undefined);
        const portalOff = await loadConfiguredDodoRuntime(db, { ...settings, DODO_PAYMENTS_CUSTOMER_PORTAL_ENABLED: undefined });
        assert.equal(portalOff?.collectionStatus, 'ready');
        assert.equal(portalOff?.adapter.customerPortal, undefined);
        const ready = await loadConfiguredDodoRuntime(db, settings);
        assert.equal(ready?.collectionStatus, 'ready');
        assert.equal(ready?.publication?._id, publication._id);
        assert.equal(dodoPaymentConnection(ready, customer).collectionEnabled, true);
        assert.ok(ready?.adapter.customerPortal);
        assertConfiguredDodoScope(ready, scope);
        assert.throws(() => assertConfiguredDodoScope(ready, scope === testScope ? liveScope : testScope), /does not match/);
        for (const [product, amountMinor] of [['unpublished-product', 1000], ['monthly-fixture', 999]] as const) {
            await assert.rejects(ready.adapter.postpaid!.startCheckout({ operationId: 'fixture-operation', interval: 'month', mandateOnly: false,
                offer: externalReference(scope, 'offer', product), customer: { email: 'fixture@example.test' }, price: { currency: 'USD', amountMinor },
                returnUrl: appOrigin, cancelUrl: appOrigin }), /outside the verified publication/);
        }
    }
});

test('Test and Live webhook signing keys stay isolated at the same configured app origin', async () => {
    const signed = (mode: 'test' | 'live') => {
        const now = new Date();
        const timestamp = Math.floor(now.valueOf() / 1000);
        const body = Buffer.from(JSON.stringify({ business_id: testScope.merchantAccount, type: 'payment.succeeded',
            timestamp: now.toISOString(), data: { payment_id: 'fixture-payment', brand_id: 'fixture-brand' } }));
        const signature = createHmac('sha256', signingKey(mode)).update(`fixture-event.${timestamp}.`).update(body).digest('base64');
        return { body, headers: new Headers({ 'webhook-id': 'fixture-event', 'webhook-timestamp': String(timestamp), 'webhook-signature': `v1,${signature}` }) };
    };
    const testAdapter = createDodoSettlementAdapter(settingsFor(testScope));
    const liveAdapter = createDodoSettlementAdapter(settingsFor(liveScope));
    assert.equal((await testAdapter.verifyWebhook(signed('test'))).environment, 'test');
    assert.equal((await liveAdapter.verifyWebhook(signed('live'))).environment, 'live');
    await assert.rejects(testAdapter.verifyWebhook(signed('live')), { code: 'invalid_webhook' });
    await assert.rejects(liveAdapter.verifyWebhook(signed('test')), { code: 'invalid_webhook' });
});

test('a saved delisted Lifetime mandate is verified for its existing customer and cannot reopen sales', async t => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb(), scope = liveScope;
    const settings = settingsFor(scope);
    await publish(db, scope);
    const customer = externalReference(scope, 'customer', 'founder-customer');
    const mandate = externalReference(scope, 'offer', 'delisted-mandate');
    const founderProduct = externalReference(scope, 'offer', 'delisted-founder');
    await db.collection('users').insertOne(userFixture({ localBilling: contractFixture({ source: 'lifetime', customer,
        offer: founderProduct, lifetimeUsageOffer: mandate }) }));
    const request = { operationId: 'founder-mandate', interval: 'month' as const, mandateOnly: true,
        offer: mandate, customer, price: { currency: 'USD', amountMinor: 0 }, returnUrl: appOrigin, cancelUrl: appOrigin };
    const fetch = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => init?.method === 'GET'
        ? Response.json({ product_id: mandate.id, business_id: scope.merchantAccount, brand_id: settings.DODO_PAYMENTS_BRAND_ID,
            is_recurring: true, credit_entitlements: [], price: { type: 'recurring_price', currency: 'USD', price: 0,
                payment_frequency_count: 1, payment_frequency_interval: 'Month', subscription_period_count: 12, subscription_period_interval: 'Month' } })
        : Response.json({ session_id: 'fixture-checkout', checkout_url: 'https://checkout.dodopayments.com/session/fixture-checkout' }));
    const active = await loadConfiguredDodoRuntime(db, settings);
    const postpaid = active!.adapter.postpaid!;
    await assert.rejects(postpaid.startCheckout({ ...request, customer: externalReference(scope, 'customer', 'different-customer') }), /outside the verified publication/);
    await assert.rejects(active!.adapter.startCheckout({ ...request, purpose: 'lifetime', interval: undefined, offer: founderProduct,
        price: { currency: 'USD', amountMinor: 20000 } }), /outside the verified publication/);
    assert.equal(fetch.mock.callCount(), 0);
    assert.equal((await postpaid.startCheckout(request)).checkout.id, 'fixture-checkout');
    assert.deepEqual(fetch.mock.calls.map(call => call.arguments[1]?.method), ['GET', 'POST']);
    const newCustomer = { email: 'gift-recipient@example.test' };
    const gift = { ...request, customer: newCustomer, operationId: 'gift-setup', founderSetupId: 'saved-setup-binding' };
    await assert.rejects(postpaid.startCheckout(gift), /outside the verified publication/);
    await db.collection('users').insertOne({
        email: newCustomer.email,
        localBilling: { source: 'lifetime', feeWaiver: { amountMinor: 20_000 }, lifetimeUsageOffer: mandate,
            terms: { postpaid: true }, lifetimeUsageCheckout: { operationId: gift.operationId, founderSetupId: gift.founderSetupId } },
    });
    await assert.rejects(postpaid.startCheckout({ ...gift, operationId: 'another' }), /outside the verified publication/);
    await assert.rejects(postpaid.startCheckout({ ...gift, customer: { email: 'different@example.test' } }), /outside the verified publication/);
    assert.equal((await postpaid.startCheckout(gift)).checkout.id, 'fixture-checkout');
    const sent = JSON.parse(String(fetch.mock.calls.at(-1)?.arguments[1]?.body));
    assert.equal(sent.metadata.callery_founder_setup_id, gift.founderSetupId);
    assert.equal(sent.subscription_data.on_demand.mandate_only, true);
    assert.equal(sent.feature_flags.always_create_new_customer, true);
});

test('a published change during provider verification blocks submission without a remote write', async t => {
    const db = new MemoryBillingDatabase().asDb(), settings = settingsFor(testScope);
    const original = await publish(db, testScope);
    const runtime = await loadConfiguredDodoRuntime(db, settings);
    const fetch = t.mock.method(globalThis, 'fetch', async (_url: RequestInfo | URL, init?: RequestInit) => {
        assert.equal(init?.method, 'GET');
        await publish(db, testScope, original._id, { ...input, offers: [{ ...offer, amountMinor: 2000 }] });
        return Response.json({ product_id: 'monthly-fixture', business_id: testScope.merchantAccount,
            brand_id: settings.DODO_PAYMENTS_BRAND_ID, is_recurring: true, credit_entitlements: [],
            price: { type: 'recurring_price', currency: 'USD', price: 1000, payment_frequency_count: 1, payment_frequency_interval: 'Month',
                subscription_period_count: 12, subscription_period_interval: 'Month' } });
    });
    const adapter = (await loadConfiguredDodoRuntime(db, settings))!.adapter;
    assert.equal(runtime?.publication?._id, original._id);
    await assert.rejects(adapter.postpaid!.startCheckout({ operationId: 'fixture-operation', interval: 'month', mandateOnly: false,
        offer: externalReference(testScope, 'offer', 'monthly-fixture'), customer: { email: 'fixture@example.test' },
        price: { currency: 'USD', amountMinor: 1000 }, returnUrl: appOrigin, cancelUrl: appOrigin }), { code: 'preflight_failed' });
    assert.equal(fetch.mock.callCount(), 1);
});
