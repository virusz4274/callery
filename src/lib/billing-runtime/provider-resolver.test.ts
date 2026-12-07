import assert from 'node:assert/strict';
import test from 'node:test';
import { POSTPAID_LAUNCH_CHECKS } from '@/lib/billing/launch-acceptance';
import { prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference } from '@/lib/billing/providers/contract';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { createConfiguredDodoAdapter, createDodoSettlementAdapter, loadConfiguredDodoRuntime } from './dodo-config';
import { initializeReviewedDodoAdapter, initializeTestDodoAdapter, resolveSettlementAdapter } from './provider-resolver';

const testScope = { provider: 'dodo', merchantAccount: 'test-merchant', environment: 'test' } as const;
const testSettings = {
    DODO_PAYMENTS_BUSINESS_ID: testScope.merchantAccount,
    DODO_PAYMENTS_BRAND_ID: 'test-brand',
    DODO_PAYMENTS_API_KEY: 'dodo_test_fixture',
    DODO_PAYMENTS_WEBHOOK_KEY: 'whsec_' + Buffer.from('workflow-fixture').toString('base64'),
    NEXT_PUBLIC_APP_URL: 'https://app.example.test',
};

test('test billing cannot initialize from a live or mismatched configuration', async () => {
    const adapter = initializeTestDodoAdapter(testScope, testSettings);
    assert.deepEqual(adapter?.scope, testScope);
    assert.throws(() => initializeTestDodoAdapter(testScope, { ...testSettings, NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com' }), /isolated app/);
    assert.throws(() => initializeTestDodoAdapter({ ...testScope, merchantAccount: 'different-merchant' }, testSettings), /matching merchant/);
    assert.throws(() => initializeTestDodoAdapter(testScope, { ...testSettings, DODO_PAYMENTS_API_KEY: 'dodo_live_fixture' }), /test key/);
    await assert.rejects(resolveSettlementAdapter({ ...testScope, provider: 'unregistered' }, testSettings), /unavailable/);
});

test('unpublished Dodo test mode keeps owned-account capabilities without an offer publication', async () => {
    const memory = new MemoryBillingDatabase();
    const runtime = await loadConfiguredDodoRuntime(memory.asDb(), {
        ...testSettings,
        DODO_PAYMENTS_TEST_PORTAL_REVIEWED: 'true',
    });
    assert.equal(runtime?.collectionStatus, 'publication_required');
    assert.equal(runtime?.collectionEnabled, false);
    assert.ok(runtime?.adapter.customerPortal && runtime.adapter.postpaid && runtime.adapter.reversalHistory);
    await assert.rejects(createConfiguredDodoAdapter(memory.asDb(), { settings: testSettings, requireCollection: true }), /paused/);
});

test('the standalone Dodo publication enables checkout', async () => {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const publication = await publishOfferCatalog(db, prepareOfferPublication({ offers: [{
        key: 'standard', name: 'Standard', description: '', features: [], interval: 'month', amountMinor: 1000, storageBytes: 2000,
        weightedSeconds: 1000, storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true,
    }], bindings: [{ key: 'standard', productId: 'monthly-fixture' }] }, testScope), null, 'fixture-admin', async () => {});
    const runtime = await loadConfiguredDodoRuntime(db, testSettings);
    assert.equal(runtime?.collectionStatus, 'ready');
    assert.equal(runtime?.publication?._id, publication._id);
});

test('live resolver requires matching current acceptance and every independent launch check', async () => {
    const scope = { provider: 'dodo', merchantAccount: 'live-fixture', environment: 'live' } as const;
    const publication = { publicationId: 'publication', bindings: [{ offerVersion: 'offer', productId: 'product' }],
        features: { customerPortal: false } };
    const configured = { merchantAccount: scope.merchantAccount, brandId: 'brand-fixture', appOrigin: 'https://app.getcallery.com',
        apiKey: 'dodo_live_fixture', webhookSecret: testSettings.DODO_PAYMENTS_WEBHOOK_KEY };
    const evidence = {
        schemaVersion: 1, engine: 'dodo_postpaid', scope, ...publication,
        appOrigin: configured.appOrigin, paymentBrandId: configured.brandId,
        reviewedAt: '2020-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z',
        evidenceReference: 'synthetic-launch-checks', checks: Object.fromEntries(POSTPAID_LAUNCH_CHECKS.map(check => [check, true])),
    };
    assert.throws(() => initializeReviewedDodoAdapter(scope), /launch configuration/);
    assert.throws(() => initializeReviewedDodoAdapter(scope, { enabled: true, publication, configured,
        evidence: { ...evidence, checks: { initialPayments: true } } }), /verified acceptance/);
    assert.throws(() => initializeReviewedDodoAdapter(scope, { enabled: true, publication, configured,
        evidence: { ...evidence, paymentBrandId: 'unreviewed-brand' } }), /verified acceptance/);
    assert.throws(() => initializeReviewedDodoAdapter(scope, { enabled: true, publication, configured,
        evidence: { ...evidence, validUntil: '2021-01-01T00:00:00Z' } }), /verified acceptance/);
    assert.throws(() => initializeReviewedDodoAdapter(scope, { enabled: true, publication, configured,
        evidence: { ...evidence, features: { customerPortal: true } } }), /verified acceptance/);
    assert.throws(() => initializeReviewedDodoAdapter(scope, { enabled: true,
        publication: { ...publication, bindings: [{ offerVersion: 'offer', productId: 'replacement-product' }] }, configured, evidence }), /verified acceptance/);
    assert.deepEqual(initializeReviewedDodoAdapter(scope, { enabled: true, publication, configured, evidence }).adapter.scope, scope);
});

test('production readiness separates scoped Dodo settlement from accepted collection', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const scope = { provider: 'dodo', merchantAccount: 'live-fixture', environment: 'live' } as const;
    const settings = { DODO_PAYMENTS_LIVE_ENABLED: 'true', NEXT_PUBLIC_APP_URL: 'https://app.getcallery.com',
        DODO_PAYMENTS_BUSINESS_ID: scope.merchantAccount, DODO_PAYMENTS_BRAND_ID: 'live-brand', DODO_PAYMENTS_API_KEY: 'dodo_live_fixture',
        DODO_PAYMENTS_WEBHOOK_KEY: testSettings.DODO_PAYMENTS_WEBHOOK_KEY };
    const settlement = await resolveSettlementAdapter(scope, settings);
    assert.deepEqual(settlement.scope, scope);
    assert.ok(settlement.postpaid && settlement.reversalHistory);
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
        storageCentsPerMilliGiB: '1', transcriptionCentsPerWeightedBlock: '1', postpaid: true }],
    bindings: [{ key: 'standard', productId: 'live-product' }] };
    const published = await publishOfferCatalog(db, prepareOfferPublication(input, scope, { allowLive: true }), null, 'fixture-admin', async () => {});
    assert.equal((await loadConfiguredDodoRuntime(db, confirmed))?.collectionStatus, 'acceptance_required');
    const evidence = {
        schemaVersion: 1, engine: 'dodo_postpaid', scope, publicationId: published._id, bindings: published.bindings,
        appOrigin: settings.NEXT_PUBLIC_APP_URL, paymentBrandId: settings.DODO_PAYMENTS_BRAND_ID,
        reviewedAt: '2020-01-01T00:00:00Z', validUntil: '2099-01-01T00:00:00Z', evidenceReference: 'approval-fixture-1',
        features: { customerPortal: false },
        checks: Object.fromEntries(POSTPAID_LAUNCH_CHECKS.map(check => [check, true])),
    };
    const readySettings = { ...confirmed, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify(evidence) };
    const ready = await loadConfiguredDodoRuntime(db, readySettings);
    assert.ok(ready);
    assert.deepEqual(ready?.scope, scope);
    assert.equal(ready?.collectionStatus, 'ready');
    assert.equal(ready?.acceptance?.evidenceReference, evidence.evidenceReference);
    const stale = { ...readySettings, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify({ ...evidence, validUntil: '2021-01-01T00:00:00Z' }) };
    assert.equal((await loadConfiguredDodoRuntime(db, stale))?.collectionStatus, 'acceptance_required');
    assert.ok((await createConfiguredDodoAdapter(db, { settings: stale, scope })).reversalHistory);
    await assert.rejects(createConfiguredDodoAdapter(db, { settings: stale, scope, requireCollection: true }), /paused/);
    await assert.rejects(ready.adapter.startCheckout({
        operationId: 'live-fixture', purpose: 'lifetime', price: { currency: 'USD', amountMinor: 500 },
        offer: externalReference(scope, 'offer', 'unapproved-lifetime-product'), customer: { email: 'customer@example.test' },
        returnUrl: settings.NEXT_PUBLIC_APP_URL, cancelUrl: settings.NEXT_PUBLIC_APP_URL,
    }), /outside the accepted launch publication/);
    await assert.rejects(ready.adapter.postpaid!.startCheckout({
        operationId: 'unapproved-postpaid', interval: 'month', mandateOnly: false, price: { currency: 'USD', amountMinor: 1000 },
        offer: externalReference(scope, 'offer', 'outside-publication'), customer: { email: 'customer@example.test' },
        returnUrl: settings.NEXT_PUBLIC_APP_URL, cancelUrl: settings.NEXT_PUBLIC_APP_URL,
    }), /outside the accepted launch publication/);

    const replacement = { ...input, offers: [{ ...input.offers[0], amountMinor: 1500 }] };
    const replacementPublication = await publishOfferCatalog(db, prepareOfferPublication(replacement, scope, { allowLive: true }), published._id, 'fixture-admin', async () => {});
    assert.equal((await loadConfiguredDodoRuntime(db, readySettings))?.collectionStatus, 'acceptance_required');

    const packDraft = prepareOfferPublication({
        ...replacement, storageAddons: [{ key: 'archive', name: 'Archive', storageBytes: 1024 ** 3, amountMinor: 400 }],
    }, scope, { allowLive: true });
    await publishOfferCatalog(db, packDraft, replacementPublication._id, 'fixture-admin', async () => {});
    const packReview = { ...evidence, publicationId: packDraft._id, bindings: packDraft.bindings };
    assert.equal((await loadConfiguredDodoRuntime(db, {
        ...confirmed, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify(packReview),
    }))?.collectionStatus, 'acceptance_required');
    assert.equal((await loadConfiguredDodoRuntime(db, {
        ...confirmed, DODO_PAYMENTS_LIVE_ACCEPTANCE_JSON: JSON.stringify({
            ...packReview, features: { ...packReview.features, storageAddonRenewals: true },
        }),
    }))?.collectionStatus, 'ready');
});
