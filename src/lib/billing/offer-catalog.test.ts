import test from 'node:test';
import assert from 'node:assert/strict';
import { testProductIds, MemoryBillingDatabase } from '@/test/billing-fixtures';
import { findPublishedOffer, managedLaunchOfferDraft, offerPublicationInput, prepareOfferPublication, publishOfferCatalog, readOfferPublication } from './offer-catalog';

const scope = { provider: 'dodo', merchantAccount: 'account-a', environment: 'test' } as const;
const originalOfferId = 'standard-product-2026-11';
const input = {
    offers: [{
        key: 'standard', name: 'Standard', description: '', features: [], interval: 'month',
        amountMinor: 1000, storageBytes: 2000, weightedSeconds: 3600,
        storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.125',
        postpaid: true,
    }],
    bindings: [{ key: 'standard', productId: originalOfferId }],
};

test('fresh catalogs require real product selections and reject unknown billing plans', () => {
    assert.throws(() => prepareOfferPublication(managedLaunchOfferDraft(), scope), /valid offers/);
    const unsupported = managedLaunchOfferDraft(testProductIds);
    const renamed = { ...unsupported, offers: unsupported.offers.map(row => row.key === 'pro' ? { ...row, key: 'other' } : row),
        bindings: unsupported.bindings.map(row => row.key === 'pro' ? { ...row, key: 'other' } : row) };
    assert.throws(() => prepareOfferPublication(renamed, scope), /Standard or Pro/);
});

test('the Admin starter proves all launch amounts, allowances and independent usage rates', () => {
    const draft = prepareOfferPublication(managedLaunchOfferDraft(testProductIds), scope);
    assert.deepEqual(draft.offers.map(offer => ({
        key: offer.planKey, amountMinor: offer.price.amountMinor, ...offer.allowance,
        storageRate: offer.tariffs.storage.unitAmountDecimal,
        transcriptionRate: offer.tariffs.transcription.unitAmountDecimal,
    })), [
        { key: 'lifetime', amountMinor: 20000, storageBytes: 0, transcriptionSeconds: 0, storageRate: '0.005', transcriptionRate: '0.875' },
        { key: 'pro', amountMinor: 2000, storageBytes: 50 * 1024 ** 3, transcriptionSeconds: 600 * 60, storageRate: '0.0075', transcriptionRate: '1' },
        { key: 'standard', amountMinor: 1000, storageBytes: 20 * 1024 ** 3, transcriptionSeconds: 300 * 60, storageRate: '0.01', transcriptionRate: '1.25' },
    ]);
    assert.equal(draft.offers[0].lifetimeUsageProductId, testProductIds.lifetimeUsage);
    assert.equal(new Set([...draft.bindings.map(binding => binding.productId), draft.offers[0].lifetimeUsageProductId]).size, 4);
});

test('publishes and binds immutable postpaid terms', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const draft = prepareOfferPublication(input, scope);
    const expected = draft.offers[0];
    const publication = await publishOfferCatalog(db, draft, null, 'reviewer', async offer => {
        assert.equal(offer.offer.id, originalOfferId);
        assert.deepEqual(offer.price, { amountMinor: 1000, currency: 'USD' });
    });
    assert.equal(publication._id, draft._id);
    assert.equal((await readOfferPublication(db, scope))?._id, draft._id);
    assert.equal(await readOfferPublication(db, { ...scope, merchantAccount: 'another-account' }), null);
    assert.equal(findPublishedOffer(publication, expected.planKey, expected.catalogVersion).tariffs.storage.unitAmountDecimal, '0.02');
    assert.throws(() => findPublishedOffer(publication, expected.planKey, 'stale'), /offer changed/);

    const rebinding = prepareOfferPublication({ ...input, bindings: [{ key: 'standard', productId: 'second-product' }] }, scope);
    assert.equal(rebinding.offers[0].catalogVersion, expected.catalogVersion);
    assert.notEqual(rebinding._id, draft._id);
    await assert.rejects(publishOfferCatalog(db, rebinding, null, 'reviewer', async () => {}), /catalog changed/);
    const updated = await publishOfferCatalog(db, rebinding, draft._id, 'reviewer', async () => {});
    assert.equal(findPublishedOffer(updated, expected.planKey, expected.catalogVersion).offer.id, 'second-product');
    assert.equal(findPublishedOffer(publication, expected.planKey, expected.catalogVersion).offer.id, originalOfferId);
});

test('publication requires verified products and rejects ambiguous or invalid input', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const prepared = prepareOfferPublication(input, scope);
    await assert.rejects(publishOfferCatalog(db, prepared, null, 'reviewer', async () => { throw new Error('remote mismatch'); }), /remote mismatch/);
    assert.equal(await readOfferPublication(db, scope), null);
    assert.throws(() => prepareOfferPublication({ ...input, bindings: [...input.bindings, ...input.bindings] }, scope), /own plan key/);
    for (const productId of [' padded ', 'offer\nchanged', '']) {
        assert.throws(() => prepareOfferPublication({ ...input, bindings: [{ key: 'standard', productId }] }, scope), /valid offers/);
    }
    assert.throws(() => prepareOfferPublication({ ...input, offers: [{ ...input.offers[0], storageCentsPerMilliGiB: '0' }] }, scope), /valid offers/);
});

test('live publication verifies the scoped product, including on republish, and rejects changed saved terms', async () => {
    const live = { provider: 'dodo', merchantAccount: 'merchant-live', environment: 'live' } as const;
    const draft = prepareOfferPublication(input, live);
    const db = new MemoryBillingDatabase().asDb();
    await publishOfferCatalog(db, draft, null, 'reviewer', async offer => {
        assert.equal(offer.offer.environment, 'live');
        assert.equal(offer.offer.merchantAccount, live.merchantAccount);
    });
    assert.equal((await readOfferPublication(db, live))?._id, draft._id);
    assert.equal(await readOfferPublication(db, { ...live, environment: 'test' }), null);
    await assert.rejects(publishOfferCatalog(db, draft, draft._id, 'reviewer', async () => {
        throw new Error('Dodo product no longer matches');
    }), /Dodo product no longer matches/);
    await db.collection<{ _id: string }>('billing_offer_publications').updateOne({ _id: draft._id }, { $set: {
        offers: [{ ...draft.offers[0], allowance: { storageBytes: 1000, transcriptionSeconds: 3600 } }],
    } });
    await assert.rejects(readOfferPublication(db, live), /differs from its published terms/);
});

test('Dodo pricing pins independent usage tariffs and a separate Lifetime authorization product', async () => {
    const monthly = input.offers[0];
    const lifetime = { ...monthly, key: 'lifetime', name: 'Lifetime', interval: 'lifetime', amountMinor: 25000, storageBytes: 0, weightedSeconds: 0,
        storageCentsPerMilliGiB: '0.03',
        lifetimeUsageProductId: 'lifetime-usage-product' };
    const source = { offers: [monthly, lifetime], bindings: [...input.bindings, { key: 'lifetime', productId: 'license-product' }] };
    const draft = prepareOfferPublication(source, scope);
    const publication = await publishOfferCatalog(new MemoryBillingDatabase().asDb(), draft, null, 'reviewer', async () => {});
    const [first, second] = publication.offers;
    const access = findPublishedOffer(publication, 'lifetime', first.catalogVersion);
    assert.equal(access.offer.id, 'license-product');
    assert.equal(access.lifetimeUsageOffer?.id, 'lifetime-usage-product');
    assert.equal(access.tariffs.storage.unitAmountDecimal, '0.03');
    assert.equal(second.tariffs.storage.unitAmountDecimal, '0.02');
    assert.equal(second.tariffs.transcription.minimumQuantity, 0);
    assert.deepEqual(prepareOfferPublication(offerPublicationInput(publication), scope), draft);
    assert.throws(() => prepareOfferPublication({ ...source, offers: [monthly, { ...lifetime, lifetimeUsageProductId: 'license-product' }] }, scope), /own plan key/);
});

test('storage packs version their terms independently and preserve existing catalog identity', async () => {
    const small = { key: 'archive-100', name: '100 GiB', storageBytes: 100 * 1024 ** 3, amountMinor: 400 };
    const large = { key: 'archive-500', name: '500 GiB', storageBytes: 500 * 1024 ** 3, amountMinor: 1200 };
    const withoutPacks = prepareOfferPublication(input, scope);
    assert.deepEqual(prepareOfferPublication({ ...input, storageAddons: [] }, scope), withoutPacks);
    const draft = prepareOfferPublication({ ...input, storageAddons: [large, small] }, scope);
    assert.notEqual(draft._id, withoutPacks._id);
    assert.deepEqual(draft.bindings, withoutPacks.bindings);
    assert.deepEqual(draft, prepareOfferPublication({ ...input, storageAddons: [small, large] }, scope));
    assert.deepEqual(offerPublicationInput(draft).storageAddons, [small, large]);
    const reviewed = prepareOfferPublication({ ...input, storageAddons: [small, { ...large, amountMinor: 1600 }] }, scope);
    assert.equal(reviewed.storageAddons?.[0].version, draft.storageAddons?.[0].version);
    assert.notEqual(reviewed.storageAddons?.[1].version, draft.storageAddons?.[1].version);
    assert.throws(() => prepareOfferPublication({ ...input, storageAddons: [small, small] }, scope), /own key/);
    assert.throws(() => prepareOfferPublication({ ...input, storageAddons: [{ ...small, storageBytes: 0 }] }, scope), /valid offers/);

    const db = new MemoryBillingDatabase().asDb();
    await publishOfferCatalog(db, draft, null, 'reviewer', async () => {});
    await db.collection<{ _id: string }>('billing_offer_publications').updateOne({ _id: draft._id }, {
        $set: { storageAddons: reviewed.storageAddons },
    });
    await assert.rejects(readOfferPublication(db, scope), /differs from its published terms/);
});
