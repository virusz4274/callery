import assert from 'node:assert/strict';
import test from 'node:test';
import { LOCAL_LAUNCH_CHECKS } from '@/lib/billing/launch-acceptance';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase, planFixture, seedPublishedCatalogFixture } from '@/lib/stripe/test-support';
import { createConfiguredDodoAdapter, createDodoSettlementAdapter, createDodoWalletRefundAdapter, loadConfiguredDodoRuntime } from './dodo-config';
import { resolvePaymentAdapter, resolveSettlementAdapter } from './provider-resolver';

const testScope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const testSettings = {
    DODO_PAYMENTS_BUSINESS_ID: testScope.merchantAccount,
    DODO_PAYMENTS_BRAND_ID: 'test-brand',
    DODO_PAYMENTS_API_KEY: 'dodo_test_fixture',
    DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
    NEXT_PUBLIC_APP_URL: 'https://app.example.test',
};

test('redirects remain scoped and test billing cannot initialize from a live or mismatched configuration', async () => {
    const adapter = await resolvePaymentAdapter(testScope, { settings: testSettings });
    assert.deepEqual(adapter?.scope, testScope);
    await assert.rejects(resolvePaymentAdapter(testScope, { settings: { ...testSettings, NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' } }), /isolated app/);
    await assert.rejects(resolvePaymentAdapter({ ...testScope, merchantAccount: 'different-merchant' }, { settings: testSettings }), /matching merchant/);
    await assert.rejects(resolvePaymentAdapter(testScope, { settings: { ...testSettings, DODO_PAYMENTS_API_KEY: 'dodo_live_fixture' } }), /test key/);
    assert.equal(await resolvePaymentAdapter({ ...testScope, provider: 'unregistered' }), null);
});

test('immediate invoice acceptance is specific to the reviewed test merchant, brand, app and hosted origin', async () => {
    const evidence = {
        schemaVersion: 1, scope: testScope, appOrigin: testSettings.NEXT_PUBLIC_APP_URL, paymentBrandId: testSettings.DODO_PAYMENTS_BRAND_ID,
        hostedInvoiceOrigin: 'https://test.checkout.dodopayments.com',
        reviewedAt: '2025-01-01T00:00:00Z', evidenceReference: 'synthetic-invoice-checks',
        checks: { fixedUsdGross: true, manualCollectionOnly: true, hostedDeadlineAndVoid: true, scopedCashSettlement: true, noChargeSwitchSameRenewal: true },
    };
    function configured(value: unknown) {
        return { ...testSettings, DODO_PAYMENTS_TEST_IMMEDIATE_UPGRADES_ACCEPTANCE_JSON: JSON.stringify(value) };
    }
    for (const value of [null, { ...evidence, appOrigin: 'https://elsewhere.example.test' }, { ...evidence, paymentBrandId: 'different-brand' },
        { ...evidence, scope: { ...testScope, merchantAccount: 'other-merchant' } }, { ...evidence, scope: { ...testScope, environment: 'live' } },
        { ...evidence, hostedInvoiceOrigin: 'https://checkout.dodopayments.com' }, { ...evidence, hostedInvoiceOrigin: 'https://test.checkout.dodopayments.com@untrusted.example.test' },
        { ...evidence, hostedInvoiceOrigin: 'https://test.checkout.dodopayments.com/invoice' }, { ...evidence, reviewedAt: '2099-01-01T00:00:00Z' },
        { ...evidence, checks: { ...evidence.checks, fixedUsdGross: false } }, { ...evidence, evidenceReference: ' ' }]) {
        assert.equal((await resolvePaymentAdapter(testScope, { settings: configured(value) }))?.immediateUpgradeInvoices, undefined);
    }
    const accepted = configured(evidence);
    const runtime = await loadConfiguredDodoRuntime(new MemoryBillingDatabase().asDb(), accepted);
    assert.ok(runtime?.adapter.immediateUpgradeInvoices);
    assert.equal(runtime.planChangesEnabled, false);
    assert.ok(createDodoSettlementAdapter(accepted, testScope).immediateUpgradeInvoices);
    const liveSettings = { ...accepted, DODO_PAYMENTS_LIVE_ENABLED: 'true', DODO_PAYMENTS_API_KEY: 'dodo_live_fixture',
        NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' };
    assert.equal(createDodoSettlementAdapter(liveSettings).immediateUpgradeInvoices, undefined);
});

test('unpublished Dodo test mode keeps owned-account capabilities without reading a legacy catalog', async () => {
    for (const mappings of [undefined, ' ', '[]', 'not json', '[{"productId":"incomplete"}]']) {
        const memory = new MemoryBillingDatabase();
        const runtime = await loadConfiguredDodoRuntime(memory.asDb(), {
            ...testSettings, DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON: mappings,
            DODO_PAYMENTS_TEST_MANUAL_TOPUPS_ENABLED: 'true', DODO_PAYMENTS_TEST_WALLET_PRODUCT_ID: 'wallet-fixture',
            DODO_PAYMENTS_TEST_AUTOMATIC_TOPUPS_ENABLED: 'true', DODO_PAYMENTS_TEST_MANDATE_PRODUCT_ID: 'mandate-fixture',
            DODO_PAYMENTS_TEST_PORTAL_REVIEWED: 'true',
        });
        assert.equal(runtime?.collectionStatus, 'publication_required');
        assert.equal(runtime?.collectionEnabled, true);
        assert.equal(runtime?.legacyTestOffers, undefined);
        assert.equal(runtime?.manualWalletProduct, 'wallet-fixture');
        assert.equal(runtime?.automaticTopupProduct, 'mandate-fixture');
        assert.ok(runtime?.adapter.customerPortal && runtime.adapter.recurring && runtime.adapter.reversalHistory);
        assert.equal(memory.tables.has('billing_catalog_state'), false);
    }
});

test('Dodo test compatibility requires an active exact mapped offer and its historical catalog snapshot', async () => {
    const memory = new MemoryBillingDatabase();
    const plan = planFixture();
    seedPublishedCatalogFixture(memory, [plan], 'fixture', 'stripe-test-fixture');
    const binding = { planKey: plan.key, catalogVersion: plan.billingCatalogVersion, productId: 'mapped-fixture', amountMinor: 1000 };
    const load = (mapping: object) => loadConfiguredDodoRuntime(memory.asDb(), {
        ...testSettings, DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON: JSON.stringify([mapping]),
    });
    const mapped = await load(binding);
    assert.equal(mapped?.collectionStatus, 'ready');
    assert.equal(mapped?.legacyTestOffers?.[0].terms.offer.id, binding.productId);
    assert.equal(mapped?.legacyTestOffers?.[0].view.isPurchasable, true);
    assert.equal((await load({ ...binding, catalogVersion: 'old' }))?.collectionStatus, 'publication_required');
    assert.equal((await load({ ...binding, amountMinor: 999 }))?.collectionStatus, 'publication_required');
    const pointer = memory.collection('billing_catalog_state').values[0];
    pointer.pausedPlanKeys = [plan.key];
    assert.equal((await load(binding))?.collectionStatus, 'publication_required');
    delete pointer.pausedPlanKeys;
    memory.collection('billing_catalog_versions').values = [];
    const missing = await load(binding);
    assert.equal(missing?.collectionStatus, 'publication_required');
    assert.equal(missing?.legacyTestOffers?.[0].view.isPurchasable, false);
});

test('the native Dodo publication takes precedence without loading compatibility data', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const publication = await publishOfferCatalog(db, prepareOfferPublication({ offers: [{
        key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000, storageBytes: 2000,
        weightedSeconds: 1000, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1',
    }], bindings: [{ key: 'standard', productId: 'native-fixture' }] }, testScope), null, 'fixture-admin', async () => {});
    const runtime = await loadConfiguredDodoRuntime(db, { ...testSettings, DODO_PAYMENTS_TEST_OFFER_BINDINGS_JSON: JSON.stringify([{
        planKey: 'standard', catalogVersion: 'test-snapshot', productId: 'mapped-fixture', amountMinor: 1000,
    }]) });
    assert.equal(runtime?.collectionStatus, 'ready');
    assert.equal(runtime?.publication?._id, publication._id);
    assert.equal(runtime?.legacyTestOffers, undefined);
    assert.equal(memory.tables.has('billing_catalog_state'), false);
});

test('live resolver requires matching current acceptance and every independent launch check', async () => {
    const scope = { provider: 'dodo', merchantAccount: 'live-fixture', environment: 'live' } as const;
    const publication = { publicationId: 'publication', bindings: [{ offerVersion: 'offer', productId: 'product' }] };
    const configured = { merchantAccount: scope.merchantAccount, brandId: 'brand-fixture', appOrigin: 'https://app.getcallery.com',
        apiKey: 'dodo_live_fixture', webhookSecret: testSettings.DODO_PAYMENTS_WEBHOOK_KEY };
    const evidence = {
        schemaVersion: 1, engine: 'local_prepaid', scope, ...publication,
        appOrigin: configured.appOrigin, paymentBrandId: configured.brandId,
        reviewedAt: '2020-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z',
        checks: Object.fromEntries(LOCAL_LAUNCH_CHECKS.map(check => [check, true])),
    };
    await assert.rejects(resolvePaymentAdapter(scope), /launch configuration/);
    await assert.rejects(resolvePaymentAdapter(scope, { liveDodo: { enabled: true, publication, configured,
        evidence: { ...evidence, checks: { initialPayments: true } } } }), /verified acceptance/);
    await assert.rejects(resolvePaymentAdapter(scope, { liveDodo: { enabled: true, publication, configured,
        evidence: { ...evidence, paymentBrandId: 'unreviewed-brand' } } }), /verified acceptance/);
    await assert.rejects(resolvePaymentAdapter(scope, { liveDodo: { enabled: true, publication, configured,
        evidence: { ...evidence, validUntil: '2021-01-01T00:00:00Z' } } }), /verified acceptance/);
    await assert.rejects(resolvePaymentAdapter(scope, { liveDodo: { enabled: true,
        publication: { ...publication, bindings: [{ offerVersion: 'offer', productId: 'replacement-product' }] }, configured, evidence } }), /verified acceptance/);
    assert.deepEqual((await resolvePaymentAdapter(scope, { liveDodo: { enabled: true, publication, configured, evidence } }))?.scope, scope);
});

test('production readiness separates scoped Dodo settlement from accepted collection without Stripe credentials', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const scope = { provider: 'dodo', merchantAccount: 'live-fixture', environment: 'live' } as const;
    const settings = { DODO_PAYMENTS_LIVE_ENABLED: 'true', NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com',
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'live-brand', DODO_PAYMENTS_API_KEY: 'dodo_live_fixture',
        DODO_PAYMENTS_WEBHOOK_KEY: testSettings.DODO_PAYMENTS_WEBHOOK_KEY };
    const settlement = await resolveSettlementAdapter(scope, settings);
    assert.deepEqual(settlement.scope, scope);
    assert.ok(settlement.recurring && settlement.reversalHistory);
    await assert.rejects(resolveSettlementAdapter({ ...scope, merchantAccount: 'different-merchant' }, settings), /matching merchant/);
    await assert.rejects(resolveSettlementAdapter({ ...scope, provider: 'unregistered' }, settings), /unavailable/);
    assert.throws(() => createDodoSettlementAdapter(settings, testScope), /test key/);
    assert.throws(() => createDodoSettlementAdapter({ ...settings, DODO_PAYMENTS_LIVE_ENABLED: 'false' }), /matching app/);
    assert.throws(() => createDodoSettlementAdapter({ ...settings, NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com:8443' }), /matching app/);
    assert.equal((await loadConfiguredDodoRuntime(db, settings))?.collectionStatus, 'paused');
    const confirmed = { ...settings, DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'true' };
    assert.equal((await loadConfiguredDodoRuntime(db, confirmed))?.collectionStatus, 'publication_required');
    const input = { offers: [{ key: 'standard', name: 'Standard', description: '', features: [],
        interval: 'month', amountMinor: 1000, storageBytes: 1000, weightedSeconds: 1000,
        storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1' }],
    bindings: [{ key: 'standard', productId: 'live-product' }] };
    const published = await publishOfferCatalog(db, prepareOfferPublication(input, scope, { allowLive: true }), null, 'fixture-admin', async () => {});
    assert.equal((await loadConfiguredDodoRuntime(db, confirmed))?.collectionStatus, 'acceptance_required');
    const evidence = {
        schemaVersion: 1, engine: 'local_prepaid', scope, publicationId: published._id, bindings: published.bindings,
        appOrigin: settings.NEXT_PUBLIC_APP_URL, paymentBrandId: settings.DODO_PAYMENTS_BRAND_ID,
        reviewedAt: '2020-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z', evidenceReference: 'approval-fixture-1',
        features: { manualWalletProductId: 'wallet-product', automaticTopupProductId: null, customerPortal: false, scheduledPlanChanges: false },
        checks: Object.fromEntries(LOCAL_LAUNCH_CHECKS.map(check => [check, true])),
    };
    const readySettings = { ...confirmed, DODO_PAYMENTS_LIVE_MANUAL_TOPUPS_ENABLED: 'true', DODO_PAYMENTS_LIVE_WALLET_PRODUCT_ID: 'wallet-product',
        DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify(evidence) };
    const ready = await loadConfiguredDodoRuntime(db, readySettings);
    assert.ok(ready);
    assert.deepEqual(ready?.scope, scope);
    assert.equal(ready?.collectionStatus, 'ready');
    assert.equal(ready?.manualWalletProduct, 'wallet-product');
    assert.equal(ready?.acceptance?.evidenceReference, evidence.evidenceReference);
    const stale = { ...readySettings, DODO_PAYMENTS_LIVE_WALLET_PRODUCT_ID: 'different-wallet-product' };
    assert.equal((await loadConfiguredDodoRuntime(db, stale))?.collectionStatus, 'acceptance_required');
    assert.ok((await createConfiguredDodoAdapter(db, { settings: stale, scope })).reversalHistory);
    await assert.rejects(createConfiguredDodoAdapter(db, { settings: stale, scope, requireCollection: true }), /paused/);
    await assert.rejects(ready.adapter.startCheckout({
        operationId: 'live-fixture', purpose: 'wallet_topup', price: { currency: 'USD', amountMinor: 500 },
        offer: externalReference(scope, 'offer', 'unapproved-wallet-product'), customer: { email: 'customer@example.test' },
        returnUrl: settings.NEXT_PUBLIC_APP_URL, cancelUrl: settings.NEXT_PUBLIC_APP_URL,
    }), /outside the accepted launch publication/);

    const replacement = { ...input, offers: [{ ...input.offers[0], amountMinor: 1500 }] };
    await publishOfferCatalog(db, prepareOfferPublication(replacement, scope, { allowLive: true }), published._id, 'fixture-admin', async () => {});
    assert.equal((await loadConfiguredDodoRuntime(db, readySettings))?.collectionStatus, 'acceptance_required');
});

test('creating an operator refund uses current scope approval independently of live checkout and publication', async () => {
    const scope = { provider: 'dodo', environment: 'live', merchantAccount: 'live-fixture' } as const;
    const settings = { ...testSettings, DODO_PAYMENTS_LIVE_ENABLED: 'true', DODO_PAYMENTS_LIVE_COLLECTION_ENABLED: 'false',
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_API_KEY: 'dodo_live_fixture', NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' };
    const evidence = { schemaVersion: 1, engine: 'local_prepaid', scope, publicationId: 'historical-products',
        bindings: [{ offerVersion: 'old', productId: 'old-product' }], paymentBrandId: settings.DODO_PAYMENTS_BRAND_ID, appOrigin: settings.NEXT_PUBLIC_APP_URL,
        reviewedAt: '2020-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z', evidenceReference: 'refund-fixture',
        features: { manualWalletProductId: 'old-wallet-product', automaticTopupProductId: null, customerPortal: false,
            scheduledPlanChanges: false, operatorWalletRefunds: true },
        checks: Object.fromEntries(LOCAL_LAUNCH_CHECKS.map(check => [check, true])),
    };
    const approved = { ...settings, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify(evidence) };
    assert.throws(() => createDodoWalletRefundAdapter(settings, scope), /current operator acceptance/);
    assert.throws(() => createDodoWalletRefundAdapter({ ...approved, DODO_PAYMENTS_BRAND_ID: 'other-brand' }, scope), /current operator acceptance/);
    assert.throws(() => createDodoWalletRefundAdapter({ ...approved, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify({ ...evidence, features: undefined }) }, scope), /current operator acceptance/);
    assert.throws(() => createDodoWalletRefundAdapter(approved, testScope), /isolated app/);
    const adapter = createDodoWalletRefundAdapter(approved, scope);
    assert.equal(typeof adapter.refunds?.createFull, 'function');
    assert.equal(createDodoSettlementAdapter(approved, scope).refunds?.createFull, undefined);
    await assert.rejects(adapter.startCheckout({ operationId: 'live', purpose: 'lifetime',
        offer: externalReference(scope, 'offer', 'old-product'), customer: { email: 'fixture@example.test' }, price: { currency: 'USD', amountMinor: 10_000 },
        returnUrl: settings.NEXT_PUBLIC_APP_URL, cancelUrl: settings.NEXT_PUBLIC_APP_URL,
    }), /collection is paused/);
});
