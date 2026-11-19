import assert from 'node:assert/strict';
import test from 'node:test';
import { findPublishedOffer, prepareOfferPublication, publishOfferCatalog } from '@/lib/billing/offer-catalog';
import { externalReference, type PaymentProviderAdapter } from '@/lib/billing/providers/contract';
import { startProviderPurchase } from '@/lib/billing/purchases';
import { MemoryBillingDatabase, userFixture } from '@/lib/stripe/test-support';
import { readMigrationCheckoutStatus } from './migration-checkout-status';
import { readStripeMigrationBaseline } from './stripe-migration-reader';
import type { ConfiguredDodoRuntime } from './dodo-config';

const scope = { provider: 'dodo', merchantAccount: 'business_fixture', environment: 'test' } as const;
const now = new Date('2026-11-18T00:00:00Z'), deadline = new Date('2026-11-18T00:30:00Z');
const offerInput = { offers: [{
    key: 'standard', name: 'Approved offer', description: '', features: [], interval: 'month', amountMinor: 1000, storageBytes: 1073741824,
    weightedSeconds: 3600, storageCentsPerMilliGiB: '0.02', transcriptionCentsPerWeightedBlock: '0.25',
}], bindings: [{ key: 'standard', productId: 'product_fixture' }] };

async function fixture() {
    const memory = new MemoryBillingDatabase(), db = memory.asDb();
    const draft = prepareOfferPublication(offerInput, scope);
    const publication = await publishOfferCatalog(db, draft, null, 'operator', async () => {});
    const offer = findPublishedOffer(publication, 'standard', draft.offers[0].catalogVersion);
    const user = userFixture({ planKey: 'legacy-subscriber', stripeCustomerId: 'cus_fixture', stripeSubscriptionId: 'sub_fixture',
        stripeSubscriptionStatus: 'canceled', billingProviderSelection: 'dodo', billingEntitlement: { source: 'subscription', grantedAt: now },
        billingMigration: { version: 1, state: 'authorized', authorizationId: 'authorization', reviewId: 'review',
            sourceScope: { provider: 'stripe', merchantAccount: 'stripe_fixture', environment: 'test' },
            sourceCheckpointId: 'pending', sourceClearanceFingerprint: 'clearance', proposedCutoverAt: now, authorizedAt: now,
            checkoutUntil: deadline, destinationOffer: offer } });
    await memory.collection('users').insertOne(user as never);
    const snapshot = await readStripeMigrationBaseline(db, user.authSubject, { authorizationId: 'authorization' });
    assert.ok('checkpointId' in snapshot);
    const stored = memory.user();
    stored.billingMigration!.sourceCheckpointId = snapshot.checkpointId;
    const unused = async () => { throw new Error('Unexpected payment provider operation'); };
    const adapter: PaymentProviderAdapter = { scope, retrieveCheckout: unused, retrievePayment: unused, verifyWebhook: unused,
        startCheckout: async () => ({
            checkout: externalReference(scope, 'checkout', 'known-checkout'), redirectUrl: 'https://checkout.example.test/session',
        }) };
    const runtime: ConfiguredDodoRuntime = {
        scope, adapter, publication, collectionEnabled: true, collectionStatus: 'ready', planChangesEnabled: false, portalEnabled: false,
    };
    return { memory, db, stored, offer, runtime };
}

test('migration readiness shows the authorized commercial offer and pauses if its version is detached', async () => {
    const { db, stored, runtime, offer } = await fixture();
    const ready = await readMigrationCheckoutStatus(db, stored, runtime, now);
    assert.equal(ready?.migration.state, 'ready');
    assert.equal(ready?.migration.offer.catalogVersion, offer.catalogVersion);
    assert.equal(ready?.migration.offer.price, 10);
    assert.doesNotMatch(JSON.stringify(ready), /business_fixture|product_fixture|authorization|clearance/);
    assert.equal((await readMigrationCheckoutStatus(db, stored, { ...runtime, publication: null }, now))?.migration.state, 'paused');
    assert.equal((await readMigrationCheckoutStatus(db, stored, runtime, deadline))?.migration.state, 'expired');
});

test('a saved owned checkout can be recovered while new collection is paused, and a changed source hides its link', async () => {
    const { db, memory, stored, offer, runtime } = await fixture();
    Object.assign(memory.collection('billing_provider_purchases'), { createIndexes: async () => [] });
    const operationId = '00000000-0000-4000-8000-000000000001';
    await startProviderPurchase({ subject: stored.authSubject, offerVersion: offer.catalogVersion,
        terms: { ...offer, migration: { authorizationId: 'authorization', reviewId: 'review', initiatedAt: now.toISOString() } },
        request: { operationId, purpose: 'subscription', offer: offer.offer, interval: 'month', price: offer.price,
            customer: { email: stored.email }, returnUrl: 'https://example.test/settings', cancelUrl: 'https://example.test/settings' } },
    { db, adapter: runtime.adapter, now: () => now });
    const pending = await readMigrationCheckoutStatus(db, stored, { ...runtime, collectionEnabled: false }, deadline);
    assert.equal(pending?.migration.state, 'pending');
    assert.equal(pending?.purchase?.operationId, operationId);
    assert.equal(pending?.migration.canResume, true);
    stored.stripeSubscriptionStatus = 'active';
    assert.equal((await readMigrationCheckoutStatus(db, stored, runtime, now))?.migration.canResume, false);
});
