import test from 'node:test';
import assert from 'node:assert/strict';
import { MemoryBillingDatabase } from '@/test/billing-fixtures';
import { findPublishedOffer, offerPublicationInput, prepareOfferPublication, publishOfferCatalog, readOfferPublication } from './offer-catalog';

const scope = { provider: 'fixture', merchantAccount: 'account-a', environment: 'test' } as const;
const originalOfferId = 'offers://catalog/standard#2026.11';
const input = {
    offers: [{
        key: 'standard', name: 'Standard', description: '', features: [], interval: 'month',
        amountMinor: 1000, storageBytes: 2000, weightedSeconds: 3600,
        storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.125',
    }],
    bindings: [{ key: 'standard', productId: originalOfferId }],
};

test('publishes and binds immutable terms without a legacy catalog', async () => {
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

test('publication requires verified products and rejects ambiguous, invalid, and live input', async () => {
    const db = new MemoryBillingDatabase().asDb();
    const prepared = prepareOfferPublication(input, scope);
    await assert.rejects(publishOfferCatalog(db, prepared, null, 'reviewer', async () => { throw new Error('remote mismatch'); }), /remote mismatch/);
    assert.equal(await readOfferPublication(db, scope), null);
    assert.throws(() => prepareOfferPublication(input, { ...scope, environment: 'live' }), /reviewed live Dodo/);
    assert.throws(() => prepareOfferPublication({ ...input, bindings: [...input.bindings, ...input.bindings] }, scope), /own plan key/);
    for (const productId of [' padded ', 'offer\nchanged', '']) {
        assert.throws(() => prepareOfferPublication({ ...input, bindings: [{ key: 'standard', productId }] }, scope), /valid offers/);
    }
    assert.throws(() => prepareOfferPublication({ ...input, offers: [{ ...input.offers[0], storageCentsPerMilliGiB: '0' }] }, scope), /valid offers/);
});

test('live publication still verifies the scoped product and rejects changed terms under the same publication ID', async () => {
    const live = { provider: 'dodo', merchantAccount: 'merchant-live', environment: 'live' } as const;
    assert.throws(() => prepareOfferPublication(input, live), /reviewed live Dodo/);
    const draft = prepareOfferPublication(input, live, { allowLive: true });
    const db = new MemoryBillingDatabase().asDb();
    await publishOfferCatalog(db, draft, null, 'reviewer', async offer => {
        assert.equal(offer.offer.environment, 'live');
        assert.equal(offer.offer.merchantAccount, live.merchantAccount);
    });
    assert.equal((await readOfferPublication(db, live))?._id, draft._id);
    assert.equal(await readOfferPublication(db, { ...live, environment: 'test' }), null);
    await db.collection<{ _id: string }>('billing_offer_publications').updateOne({ _id: draft._id }, { $set: {
        offers: [{ ...draft.offers[0], allowance: { storageBytes: 1000, transcriptionSeconds: 3600 } }],
    } });
    await assert.rejects(readOfferPublication(db, live), /differs from its published terms/);
});

test('Dodo pricing pins independent native meters and a separate Lifetime usage product', async () => {
    const dodo = { ...scope, provider: 'dodo' };
    const metered = { ...input.offers[0], meterIds: { storage: 'standard-storage', transcription: 'standard-audio' } };
    const lifetime = { ...metered, key: 'lifetime', interval: 'lifetime', amountMinor: 25000, storageBytes: 0, weightedSeconds: 0,
        storageCentsPerMilliGiB: '0.03', meterIds: { storage: 'lifetime-storage', transcription: 'lifetime-audio' },
        lifetimeUsageProductId: 'lifetime-usage-product' };
    const source = { offers: [metered, lifetime], bindings: [...input.bindings, { key: 'lifetime', productId: 'license-product' }] };
    const draft = prepareOfferPublication(source, dodo);
    const publication = await publishOfferCatalog(new MemoryBillingDatabase().asDb(), draft, null, 'reviewer', async () => {});
    const [first, second] = publication.offers;
    const access = findPublishedOffer(publication, 'lifetime', first.catalogVersion);
    assert.equal(access.offer.id, 'license-product');
    assert.equal(access.lifetimeUsageOffer?.id, 'lifetime-usage-product');
    assert.deepEqual(access.usageMeters?.storage, { meterId: 'lifetime-storage', unitAmountDecimal: '0.03' });
    assert.equal(second.tariffs.transcription.minimumQuantity, 0);
    assert.deepEqual(prepareOfferPublication(offerPublicationInput(publication), dodo), draft);
    assert.throws(() => prepareOfferPublication({ ...source, offers: [metered, { ...lifetime, lifetimeUsageProductId: 'license-product' }] }, dodo), /own plan key/);
});
